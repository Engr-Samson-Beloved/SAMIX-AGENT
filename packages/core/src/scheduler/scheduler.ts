import type { ScheduledJob } from '@samix/shared';
import type { EventBus } from '../events/event-bus.js';
import { nullLogger, type Logger } from '../observability/logger.js';
import type { SchedulerStore } from './store.js';

/**
 * Scheduler engine (spec §56, §57) — Phase 12.
 *
 * Deliberately in-process rather than Windows Task Scheduler: the agent is
 * already a long-lived process built around an event loop (system tray,
 * spec §35), and a scheduled job is functionally identical to a typed
 * instruction — same planner, same permission engine, same verification —
 * so the natural mechanism is "call `Agent.submit()` when due", reusing that
 * whole pipeline rather than standing up a second one. `schtasks.exe`
 * remains reachable as an *implementation* choice for a future packaged
 * build (spec explicitly names it); it is not needed for this to work while
 * the core is running.
 *
 * One task at a time, same as everywhere else: if the agent is already busy
 * when a job comes due, that occurrence is skipped (not queued) and picked
 * up again next tick if it is still due — spec's "one machine, one desktop"
 * reasoning for `Agent.submit` applies here without change.
 */

export interface SchedulerDeps {
  readonly store: SchedulerStore;
  readonly agent: { submit(instruction: string, source: 'schedule'): { taskId: string } };
  readonly bus: EventBus;
  readonly logger?: Logger;
  readonly now?: () => Date;
  /** How often to check for due jobs. Default 30s. */
  readonly tickMs?: number;
  /**
   * Longest a single job is waited on before the scheduler gives up and
   * moves on, so one stuck run can never wedge every job behind it. Should
   * exceed `automation.taskTimeoutMs` comfortably — the task's own deadline
   * is what actually bounds a run; this is a second, independent backstop.
   */
  readonly maxWaitMs?: number;
}

export class Scheduler {
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly now: () => Date;
  private readonly tickMs: number;
  private readonly maxWaitMs: number;
  private readonly log: Logger;
  private ticking = false;
  private stopped = false;

  constructor(private readonly deps: SchedulerDeps) {
    this.now = deps.now ?? ((): Date => new Date());
    this.tickMs = deps.tickMs ?? 30_000;
    this.maxWaitMs = deps.maxWaitMs ?? 20 * 60_000;
    this.log = (deps.logger ?? nullLogger()).child('scheduler');
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => void this.tick(), this.tickMs);
    this.timer.unref?.();
    // Also check immediately, so a job due while the agent was closed runs
    // once on the next launch rather than waiting a full tick interval.
    void this.tick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Exposed for tests; production code relies on the interval from `start()`. */
  async tick(): Promise<void> {
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    try {
      const due = this.deps.store.due(this.now());
      for (const job of due) {
        if (this.stopped) break;
        await this.runOne(job);
      }
    } finally {
      this.ticking = false;
    }
  }

  private async runOne(job: ScheduledJob): Promise<void> {
    let taskId: string;
    try {
      ({ taskId } = this.deps.agent.submit(job.instruction, 'schedule'));
    } catch (cause) {
      // Almost always "a task is already running" (Agent.submit's own
      // guard). Left due for the next tick rather than queued — see the
      // module doc for why that matches the rest of the agent's model.
      this.log.warn('skipped a due job because a task was already running', {
        job: job.id,
        name: job.name,
        error: String(cause),
      });
      return;
    }

    this.log.info('started a scheduled job', { job: job.id, name: job.name, taskId });
    const outcome = await this.awaitTaskOutcome(taskId);
    this.deps.store.recordRun(job.id, outcome.outcome, outcome.summary, this.now());
    this.log.info('scheduled job finished', {
      job: job.id,
      name: job.name,
      outcome: outcome.outcome,
    });
  }

  private awaitTaskOutcome(
    taskId: string,
  ): Promise<{ outcome: 'completed' | 'failed' | 'cancelled'; summary: string }> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result: {
        outcome: 'completed' | 'failed' | 'cancelled';
        summary: string;
      }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        offCompleted();
        offFailed();
        offCancelled();
        resolve(result);
      };

      const timer = setTimeout(() => {
        this.log.warn('gave up waiting for a scheduled task to finish', {
          taskId,
          afterMs: this.maxWaitMs,
        });
        finish({ outcome: 'failed', summary: 'The task did not report a result in time.' });
      }, this.maxWaitMs);

      // Do not unref this backstop. The returned promise depends on it to
      // settle, and an unref'ed timer may let Node finish an otherwise-idle
      // process with the scheduled run still pending. The polling interval is
      // unref'ed because it is background work; this timeout is foreground
      // completion work for a task that has already been submitted.

      const offCompleted = this.deps.bus.on('task.completed', (event) => {
        if (event.taskId === taskId) finish({ outcome: 'completed', summary: event.summary });
      });
      const offFailed = this.deps.bus.on('task.failed', (event) => {
        if (event.taskId === taskId) finish({ outcome: 'failed', summary: event.summary });
      });
      const offCancelled = this.deps.bus.on('task.cancelled', (event) => {
        if (event.taskId === taskId) finish({ outcome: 'cancelled', summary: event.reason });
      });
    });
  }
}
