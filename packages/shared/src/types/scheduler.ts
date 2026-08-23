import { z } from 'zod';

/**
 * Scheduler types (spec §56, §57) — Phase 12.
 *
 * A schedule is a small, structured recurrence — never a cron string. An LLM
 * (or a person) reliably says "every weekday at 8am"; asking either to
 * produce `0 8 * * 1-5` is an unnecessary place to be wrong. The structured
 * shape also makes `computeNextRun` a total function over three cases instead
 * of a cron parser.
 *
 * A scheduled job's `instruction` is plain natural language, planned fresh
 * each time it runs through the exact same loop a typed instruction goes
 * through — there is no separate "workflow" format. "Every morning, prepare
 * my development environment" (spec §56) is just an instruction with a
 * schedule attached to it.
 */

const TimeOfDay = z
  .string()
  .regex(/^([01]\d|2[0-3]):([0-5]\d)$/, 'must be 24-hour HH:MM, e.g. "08:00"');

const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD, e.g. "2026-08-25"');

export const ScheduleSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('daily'), time: TimeOfDay }),
  z.object({
    kind: z.literal('weekly'),
    time: TimeOfDay,
    /** 0 = Sunday .. 6 = Saturday, local time. At least one day. */
    daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  }),
  z.object({ kind: z.literal('once'), date: IsoDate, time: TimeOfDay }),
]);
export type Schedule = z.infer<typeof ScheduleSchema>;

export const JOB_OUTCOMES = ['completed', 'failed', 'cancelled'] as const;
export const JobOutcomeSchema = z.enum(JOB_OUTCOMES);
export type JobOutcome = (typeof JOB_OUTCOMES)[number];

export const ScheduledJobSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  instruction: z.string().min(1),
  schedule: ScheduleSchema,
  enabled: z.boolean(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  /** `null` once a one-off ('once') job has already fired — nothing left to schedule. */
  nextRunAt: z.string().datetime().nullable(),
  lastRunAt: z.string().datetime().optional(),
  lastOutcome: JobOutcomeSchema.optional(),
  /** The task's own summary or cancellation reason — what actually happened. */
  lastSummary: z.string().optional(),
});
export type ScheduledJob = z.infer<typeof ScheduledJobSchema>;
