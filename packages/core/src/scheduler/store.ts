import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ScheduledJobSchema, type JobOutcome, type Schedule, type ScheduledJob } from '@samix/shared';
import type { Logger } from '../observability/logger.js';
import { computeNextRun } from './schedule.js';

/**
 * Persistence for scheduled jobs (spec §57) — Phase 12.
 *
 * A small JSON array, not the SQLite store Phase 9 will eventually add — the
 * data here is a handful of job definitions, not task history, and does not
 * need a database to be durable. Same resilience posture as `ConfigStore`
 * (spec §84): a missing or corrupt file degrades to an empty list rather than
 * refusing to start, and writes are atomic (temp file + rename) so a crash
 * mid-write can never leave a half-written schedule file.
 */

export interface CreateJobInput {
  readonly name: string;
  readonly instruction: string;
  readonly schedule: Schedule;
  readonly enabled?: boolean;
}

export interface UpdateJobInput {
  readonly name?: string;
  readonly instruction?: string;
  readonly schedule?: Schedule;
  readonly enabled?: boolean;
}

export class SchedulerStore {
  private jobs: ScheduledJob[];

  constructor(
    private readonly file: string,
    private readonly logger: Logger,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.jobs = this.readFromDisk();
  }

  list(): ScheduledJob[] {
    return structuredClone(this.jobs);
  }

  get(id: string): ScheduledJob | undefined {
    const job = this.jobs.find((j) => j.id === id);
    return job ? structuredClone(job) : undefined;
  }

  create(input: CreateJobInput): ScheduledJob {
    const nowIso = this.now().toISOString();
    const enabled = input.enabled ?? true;
    const job: ScheduledJob = {
      id: `job_${randomUUID().slice(0, 8)}`,
      name: input.name,
      instruction: input.instruction,
      schedule: input.schedule,
      enabled,
      createdAt: nowIso,
      updatedAt: nowIso,
      nextRunAt: enabled ? this.nextIso(input.schedule) : null,
    };
    this.jobs.push(job);
    this.persist();
    return structuredClone(job);
  }

  update(id: string, patch: UpdateJobInput): ScheduledJob | undefined {
    const index = this.jobs.findIndex((j) => j.id === id);
    if (index === -1) return undefined;
    const current = this.jobs[index]!;
    const schedule = patch.schedule ?? current.schedule;
    const enabled = patch.enabled ?? current.enabled;

    const updated: ScheduledJob = {
      ...current,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.instruction !== undefined ? { instruction: patch.instruction } : {}),
      schedule,
      enabled,
      updatedAt: this.now().toISOString(),
      nextRunAt: enabled ? this.nextIso(schedule) : null,
    };
    this.jobs[index] = updated;
    this.persist();
    return structuredClone(updated);
  }

  delete(id: string): boolean {
    const before = this.jobs.length;
    this.jobs = this.jobs.filter((j) => j.id !== id);
    if (this.jobs.length === before) return false;
    this.persist();
    return true;
  }

  /** Enabled jobs whose `nextRunAt` has arrived, at or before `at`. */
  due(at: Date = this.now()): ScheduledJob[] {
    return this.jobs
      .filter((j) => j.enabled && j.nextRunAt !== null && new Date(j.nextRunAt).getTime() <= at.getTime())
      .map((j) => structuredClone(j));
  }

  /** Record what happened when a job ran, and advance it past `at`. */
  recordRun(id: string, outcome: JobOutcome, summary: string, at: Date = this.now()): void {
    const index = this.jobs.findIndex((j) => j.id === id);
    if (index === -1) return;
    const current = this.jobs[index]!;
    const next = current.enabled ? computeNextRun(current.schedule, at) : null;

    this.jobs[index] = {
      ...current,
      lastRunAt: at.toISOString(),
      lastOutcome: outcome,
      lastSummary: summary,
      updatedAt: at.toISOString(),
      nextRunAt: next ? next.toISOString() : null,
    };
    this.persist();
  }

  private nextIso(schedule: Schedule): string | null {
    const next = computeNextRun(schedule, this.now());
    return next ? next.toISOString() : null;
  }

  // -------------------------------------------------------------------------
  // Disk
  // -------------------------------------------------------------------------

  private readFromDisk(): ScheduledJob[] {
    if (!fs.existsSync(this.file)) return [];

    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (error) {
      this.quarantine(`unparseable JSON: ${String(error)}`);
      return [];
    }
    if (!Array.isArray(raw)) {
      this.quarantine('not a JSON array');
      return [];
    }

    const jobs: ScheduledJob[] = [];
    for (const entry of raw) {
      const parsed = ScheduledJobSchema.safeParse(entry);
      if (parsed.success) jobs.push(parsed.data);
      else {
        this.logger.warn('dropped an invalid scheduled job on load', {
          issues: parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
        });
      }
    }
    return jobs;
  }

  private persist(): void {
    const tmp = path.join(path.dirname(this.file), `.schedules.${process.pid}.tmp`);
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(tmp, `${JSON.stringify(this.jobs, null, 2)}\n`, { encoding: 'utf8' });
      fs.renameSync(tmp, this.file);
    } catch (error) {
      this.logger.error('failed to persist scheduled jobs', { path: this.file, error: String(error) });
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // Best-effort cleanup; the original failure is already reported.
      }
    }
  }

  private quarantine(reason: string): void {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const target = path.join(path.dirname(this.file), `schedules.corrupt-${stamp}.json`);
    try {
      fs.renameSync(this.file, target);
      this.logger.error('scheduled jobs file was unreadable and has been set aside', { reason, movedTo: target });
    } catch (error) {
      this.logger.error('scheduled jobs file was unreadable and could not be set aside', {
        reason,
        error: String(error),
      });
    }
  }
}
