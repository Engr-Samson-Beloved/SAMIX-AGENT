import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  TaskSchema,
  type AgentMode,
  type Task,
  type TaskStatus,
  type TaskStep,
} from '@samix/shared';

/**
 * Task lifecycle and durable history (spec §28, §48, §67).
 *
 * The task file is a small atomic JSON snapshot. On startup, a previously
 * active task is moved to history as interrupted and is never replayed. The
 * database path stays reserved for a future migration when task volumes need
 * SQLite queries rather than this bounded recent-history view.
 *
 * All mutations stamp `updatedAt` and persist before returning, so a task event
 * cannot describe state that the crash-recovery snapshot has not recorded.
 */

const TASK_FILE_VERSION = 1;
const RESTART_SUMMARY = 'SAMIX restarted before this task finished. No actions were replayed.';

export interface TaskManagerOptions {
  /** Completed tasks retained for the history pane. */
  readonly historyLimit?: number;
  /** Omit in isolated unit tests that deliberately need memory-only state. */
  readonly file?: string;
  /** Reports persistence failures without making the UI/core IPC channel fail. */
  readonly onPersistenceError?: (detail: string) => void;
  readonly onPersistenceRecovered?: () => void;
  readonly now?: () => Date;
}

interface TaskFile {
  schemaVersion: number;
  history: unknown[];
  current?: unknown;
}

export class TaskManager {
  private current: Task | undefined;
  private readonly history: Task[] = [];
  private readonly historyLimit: number;
  private readonly file: string | undefined;
  private readonly onPersistenceError: ((detail: string) => void) | undefined;
  private readonly onPersistenceRecovered: (() => void) | undefined;
  private readonly now: () => Date;
  private persistenceWritable = true;
  private persistenceFailure: string | undefined;

  constructor(options: TaskManagerOptions = {}) {
    this.historyLimit = options.historyLimit ?? 50;
    this.file = options.file;
    this.onPersistenceError = options.onPersistenceError;
    this.onPersistenceRecovered = options.onPersistenceRecovered;
    this.now = options.now ?? (() => new Date());

    if (this.file) this.load();
  }

  /** Whether durable state is configured and the most recent write succeeded. */
  get persistent(): boolean {
    return (
      this.file !== undefined && this.persistenceWritable && this.persistenceFailure === undefined
    );
  }

  get persistenceConfigured(): boolean {
    return this.file !== undefined;
  }

  get persistenceDetail(): string | undefined {
    if (!this.file) return 'Task history is memory only.';
    return this.persistenceFailure;
  }

  get activeTask(): Task | undefined {
    return this.current ? structuredClone(this.current) : undefined;
  }

  get hasActiveTask(): boolean {
    return this.current !== undefined && !isTerminalStatus(this.current.status);
  }

  create(
    instruction: string,
    source: Task['source'],
    mode: AgentMode,
    resumedFromTaskId?: string,
  ): Task {
    const timestamp = this.now().toISOString();
    const task: Task = {
      id: `task_${randomUUID().slice(0, 8)}`,
      instruction,
      source,
      ...(resumedFromTaskId ? { resumedFromTaskId } : {}),
      status: 'pending',
      mode,
      steps: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.current = task;
    this.persist();
    if (this.file && !this.persistent) {
      this.current = undefined;
      throw new Error(this.persistenceFailure ?? 'SAMIX could not save task history.');
    }
    return structuredClone(task);
  }

  setStatus(status: TaskStatus, patch: Partial<Pick<Task, 'summary' | 'error'>> = {}): Task {
    const task = this.requireCurrent();
    task.status = status;
    task.updatedAt = this.now().toISOString();
    if (patch.summary !== undefined) task.summary = patch.summary;
    if (patch.error !== undefined) task.error = patch.error;
    if (isTerminalStatus(status)) {
      task.finishedAt = task.updatedAt;
      this.archive(task);
    }
    this.persist();
    return structuredClone(task);
  }

  setSteps(steps: TaskStep[]): Task {
    const task = this.requireCurrent();
    task.steps = steps;
    task.updatedAt = this.now().toISOString();
    this.persist();
    return structuredClone(task);
  }

  appendSteps(steps: TaskStep[]): Task {
    const task = this.requireCurrent();
    task.steps = [...task.steps, ...steps];
    task.updatedAt = this.now().toISOString();
    this.persist();
    return structuredClone(task);
  }

  updateStep(stepId: string, patch: Partial<TaskStep>): Task {
    const task = this.requireCurrent();
    const index = task.steps.findIndex((step) => step.id === stepId);
    if (index === -1) throw new Error(`No step "${stepId}" in task ${task.id}`);
    task.steps[index] = { ...task.steps[index]!, ...patch };
    task.updatedAt = this.now().toISOString();
    this.persist();
    return structuredClone(task);
  }

  /** The next step awaiting execution, or undefined when the plan is done. */
  nextPendingStep(): TaskStep | undefined {
    const step = this.current?.steps.find((candidate) => candidate.status === 'pending');
    return step ? structuredClone(step) : undefined;
  }

  /**
   * Did every step reach an acceptable end state?
   *
   * `succeeded_unverified` counts as *not* fully successful. Development rule
   * 25 forbids claiming success without verification, so the distinction
   * survives all the way to the summary the user reads.
   */
  outcome(): { allSucceeded: boolean; unverified: number; failed: number } {
    const steps = this.current?.steps ?? [];
    return {
      allSucceeded: steps.every((step) => step.status === 'succeeded'),
      unverified: steps.filter((step) => step.status === 'succeeded_unverified').length,
      failed: steps.filter((step) => step.status === 'failed').length,
    };
  }

  recent(limit: number): Task[] {
    return this.history.slice(0, limit).map((task) => structuredClone(task));
  }

  find(taskId: string): Task | undefined {
    if (this.current?.id === taskId) return structuredClone(this.current);
    const found = this.history.find((task) => task.id === taskId);
    return found ? structuredClone(found) : undefined;
  }

  /** Delete archived task records while leaving any active task untouched. */
  clearHistory(): number {
    const previous = this.history.splice(0);
    const cleared = previous.length;
    this.persist();
    if (this.file && !this.persistent) {
      this.history.push(...previous);
      throw new Error(this.persistenceFailure ?? 'SAMIX could not clear saved task history.');
    }
    return cleared;
  }

  /** Detach the current task without archiving, when returning to idle. */
  clearCurrent(): void {
    this.current = undefined;
    this.persist();
  }

  private requireCurrent(): Task {
    if (!this.current) throw new Error('No active task');
    return this.current;
  }

  private archive(task: Task): void {
    // A crash after setting terminal status but before clearCurrent can reload
    // the same task in both slots. Replace by ID so history never duplicates it.
    const existingIndex = this.history.findIndex((existing) => existing.id === task.id);
    if (existingIndex !== -1) this.history.splice(existingIndex, 1);
    this.history.unshift(withoutSavedDesktopDetails(task));
    if (this.history.length > this.historyLimit) this.history.length = this.historyLimit;
  }

  private load(): void {
    const file = this.file!;
    if (!fs.existsSync(file)) return;

    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      if (!this.quarantine(`Task history JSON could not be read: ${String(error)}`)) return;
      return;
    }

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      if (!this.quarantine('Task history has an unsupported or invalid file shape.')) return;
      return;
    }
    const record = raw as Record<string, unknown>;
    const version = record['schemaVersion'];
    if (!Number.isInteger(version)) {
      if (!this.quarantine('Task history has an unsupported or invalid file shape.')) return;
      return;
    }
    if ((version as number) < TASK_FILE_VERSION) {
      if (!this.quarantine(`Task history version ${version as number} is not supported.`)) return;
      return;
    }
    if ((version as number) > TASK_FILE_VERSION) {
      this.persistenceWritable = false;
      this.failPersistence(
        `Task history was written by a newer SAMIX version (${version as number}); it was left untouched.`,
      );
      return;
    }
    if (!isTaskFile(raw)) {
      if (!this.quarantine('Task history has an unsupported or invalid file shape.')) return;
      return;
    }

    const history = raw.history.map((candidate) => TaskSchema.safeParse(candidate));
    const invalidHistoryIndex = history.findIndex((task) => !task.success);
    if (invalidHistoryIndex !== -1) {
      this.quarantine(`Task history record ${invalidHistoryIndex + 1} is invalid.`);
      return;
    }

    const current = raw.current === undefined ? undefined : TaskSchema.safeParse(raw.current);
    if (current && !current.success) {
      this.quarantine('The saved current task is invalid.');
      return;
    }

    for (const parsed of [...history].reverse()) {
      if (parsed.success) this.archive(parsed.data);
    }
    if (current?.success) {
      if (isTerminalStatus(current.data.status)) this.archive(current.data);
      else this.archive(interrupt(current.data, this.now()));
    }
    this.persist();
  }

  private persist(): void {
    if (!this.file || !this.persistenceWritable) return;
    const directory = path.dirname(this.file);
    const temp = path.join(directory, `.tasks.${process.pid}.${randomUUID()}.tmp`);
    const state: TaskFile = {
      schemaVersion: TASK_FILE_VERSION,
      history: this.history.map(withoutSavedDesktopDetails),
      ...(this.current ? { current: withoutSavedDesktopDetails(this.current) } : {}),
    };

    try {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });
      fs.renameSync(temp, this.file);
      fs.chmodSync(this.file, 0o600);
      const recovered = this.persistenceFailure !== undefined;
      this.persistenceFailure = undefined;
      if (recovered) {
        try {
          this.onPersistenceRecovered?.();
        } catch {
          // Recovery reporting is diagnostic only.
        }
      }
    } catch (error) {
      this.failPersistence(`Could not persist task history at ${this.file}: ${String(error)}`);
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        // The first persistence error is the useful diagnostic.
      }
    }
  }

  private quarantine(reason: string): boolean {
    const file = this.file!;
    const stamp = this.now().toISOString().replace(/[:.]/g, '-');
    const target = path.join(path.dirname(file), `tasks.corrupt-${stamp}.json`);
    try {
      fs.renameSync(file, target);
      this.failPersistence(`${reason} The original file was preserved at ${target}.`);
      this.persistenceFailure = undefined;
      return true;
    } catch (error) {
      this.persistenceWritable = false;
      this.failPersistence(`${reason} Could not preserve the original file: ${String(error)}`);
      return false;
    }
  }

  private failPersistence(detail: string): void {
    this.persistenceFailure = detail;
    try {
      this.onPersistenceError?.(detail);
    } catch {
      // A diagnostics listener must not take down task state management.
    }
  }
}

/**
 * Saved task history is an audit of which UI tools ran, not a transcript of
 * the user's screen or the values SAMIX typed into it. Keep full details in
 * memory while a task is running so the planner can continue safely; strip
 * them from both the durable copy and archived in-memory history.
 */
function withoutSavedDesktopDetails(task: Task): Task {
  const copy = structuredClone(task);
  for (const step of copy.steps) {
    if (!isDesktopUiTool(step.tool)) continue;

    step.description = `${step.tool} (details omitted from saved history)`;
    step.input = { redacted: true };
    if (step.result) {
      const result = step.result;
      step.result = {
        success: result.success,
        ...(result.data === undefined ? {} : { data: { redacted: true } }),
        ...(result.error ? { error: withoutErrorDetails(result.error) } : {}),
        ...(result.verification
          ? { verification: withoutVerificationDetails(result.verification) }
          : {}),
        ...(result.metadata ? { metadata: result.metadata } : {}),
      };
    }
    if (step.error) step.error = withoutErrorDetails(step.error);
    if (step.verification) step.verification = withoutVerificationDetails(step.verification);
  }
  return copy;
}

function isDesktopUiTool(tool: string): boolean {
  return tool.startsWith('desktop.') || tool.startsWith('window.') || tool.startsWith('screen.');
}

function withoutErrorDetails(
  error: NonNullable<TaskStep['error']>,
): NonNullable<TaskStep['error']> {
  return {
    code: error.code,
    recoverable: error.recoverable,
    message: 'Desktop action error details omitted from saved history.',
  };
}

function withoutVerificationDetails(
  verification: NonNullable<TaskStep['verification']>,
): NonNullable<TaskStep['verification']> {
  return {
    status: verification.status,
    checkedAt: verification.checkedAt,
    detail: 'Desktop verification details omitted from saved history.',
  };
}

function isTaskFile(value: unknown): value is TaskFile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    Number.isInteger(record['schemaVersion']) &&
    Array.isArray(record['history']) &&
    (record['current'] === undefined ||
      (record['current'] !== null &&
        typeof record['current'] === 'object' &&
        !Array.isArray(record['current'])))
  );
}

function interrupt(task: Task, now: Date): Task {
  const timestamp = now.toISOString();
  const steps = task.steps.map((step) => {
    if (!['pending', 'awaiting_confirmation', 'running', 'verifying'].includes(step.status)) {
      return step;
    }
    return {
      ...step,
      status: 'cancelled' as const,
      interruptedFromStatus: step.status,
      finishedAt: timestamp,
      error: {
        code: 'USER_CANCELLED' as const,
        message: 'SAMIX restarted while this step was in progress; the action was not replayed.',
        recoverable: true,
      },
    };
  });
  return {
    ...task,
    status: 'interrupted',
    steps,
    summary: RESTART_SUMMARY,
    error: {
      code: 'USER_CANCELLED',
      message:
        'SAMIX restarted while this task was in progress. Review it before starting a new task.',
      recoverable: true,
    },
    updatedAt: timestamp,
    finishedAt: timestamp,
  };
}

export function isTerminalStatus(status: TaskStatus): boolean {
  return (
    status === 'completed' ||
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'interrupted'
  );
}
