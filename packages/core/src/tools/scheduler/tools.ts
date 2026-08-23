import { z } from 'zod';
import {
  ScheduleSchema,
  err,
  ok,
  verification,
  type AgentTool,
  type ScheduledJob,
  type ToolResult,
} from '@samix/shared';
import { describeSchedule } from '../../scheduler/schedule.js';
import type { SchedulerStore } from '../../scheduler/store.js';

/**
 * `scheduler.create`, `scheduler.list`, `scheduler.delete` (spec §57) —
 * Phase 12.
 *
 * A schedule's `instruction` is plain natural language, planned fresh each
 * time it runs — there is no separate stored-plan format (see
 * `scheduler/schedule.ts`'s module doc). These tools only manage the
 * schedule row; `Scheduler` (the engine) is what actually submits it when
 * due.
 */

// ---------------------------------------------------------------------------
// scheduler.create
// ---------------------------------------------------------------------------

const CreateInput = z
  .object({
    name: z.string().min(1).describe('A short label for this schedule, e.g. "Morning dev setup".'),
    instruction: z
      .string()
      .min(1)
      .describe('What to do when it runs, in plain language — exactly as you would type it yourself.'),
    schedule: ScheduleSchema,
    enabled: z.boolean().optional().describe('Defaults to true.'),
  })
  .strict();
type CreateInput = z.infer<typeof CreateInput>;

export function createSchedulerCreateTool(store: SchedulerStore): AgentTool<CreateInput, ScheduledJob> {
  return {
    name: 'scheduler.create',
    description:
      'Create a recurring or one-off schedule that runs an instruction automatically, unattended — ' +
      '"every weekday at 8am, open my work apps". The instruction is planned fresh each time it runs, ' +
      'exactly as if it had been typed then. A step that would need your confirmation is declined ' +
      'rather than run, since nobody is there to answer — so schedule instructions that do not need ' +
      'approval to complete.',
    permission: 'write',
    // Deleting the schedule undoes it completely — nothing about the
    // machine changes just by a job existing.
    reversibility: 'reversible',
    inputSchema: CreateInput,
    verification: 'explicit',
    timeoutMs: 10_000,

    describeEffect(input): string {
      return `Create the schedule "${input.name}": run "${input.instruction}" ${describeSchedule(input.schedule)}.`;
    },

    async execute(input): Promise<ToolResult<ScheduledJob>> {
      const job = store.create({
        name: input.name,
        instruction: input.instruction,
        schedule: input.schedule,
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
      });

      if (job.enabled && job.nextRunAt === null) {
        // A 'once' schedule whose time has already passed: created, but it
        // will never fire. Undo it rather than leave a dead entry the user
        // has to notice and clean up themselves.
        store.delete(job.id);
        return err(
          'INVALID_INPUT',
          `${describeSchedule(input.schedule)} is already in the past, so this would never run.`,
          { recoverable: true },
        );
      }

      return ok(job);
    },

    async verify(_input, result) {
      if (!result.success || !result.data) {
        return verification('not-applicable', 'Nothing was scheduled.');
      }
      const found = store.get(result.data.id);
      return found
        ? verification('verified', `"${found.name}" is scheduled to next run ${found.nextRunAt ?? 'never'}.`)
        : verification('failed', 'The schedule was created but could not be found immediately afterwards.');
    },
  };
}

// ---------------------------------------------------------------------------
// scheduler.list
// ---------------------------------------------------------------------------

const ListInput = z.object({}).strict();
type ListInput = z.infer<typeof ListInput>;

export function createSchedulerListTool(store: SchedulerStore): AgentTool<ListInput, { jobs: ScheduledJob[] }> {
  return {
    name: 'scheduler.list',
    description:
      'List every schedule, enabled or not, with when it will next run and what happened the last ' +
      'time it ran. Use this to answer "what do I have scheduled?" or before deleting one.',
    permission: 'read',
    reversibility: 'reversible',
    inputSchema: ListInput,
    verification: 'intrinsic',
    timeoutMs: 5_000,

    async execute(): Promise<ToolResult<{ jobs: ScheduledJob[] }>> {
      return ok({ jobs: store.list() });
    },
  };
}

// ---------------------------------------------------------------------------
// scheduler.delete
// ---------------------------------------------------------------------------

const DeleteInput = z
  .object({ id: z.string().min(1).describe('The schedule\'s id, from scheduler.list.') })
  .strict();
type DeleteInput = z.infer<typeof DeleteInput>;

export function createSchedulerDeleteTool(store: SchedulerStore): AgentTool<DeleteInput, { id: string }> {
  return {
    name: 'scheduler.delete',
    description: 'Permanently remove a schedule so it stops running. Use scheduler.list first to find its id.',
    permission: 'write',
    reversibility: 'reversible',
    inputSchema: DeleteInput,
    verification: 'explicit',
    timeoutMs: 5_000,

    describeEffect(input): string {
      const job = store.get(input.id);
      return job
        ? `Delete the schedule "${job.name}" (${describeSchedule(job.schedule)}).`
        : `Delete schedule ${input.id}.`;
    },

    async execute(input): Promise<ToolResult<{ id: string }>> {
      const deleted = store.delete(input.id);
      if (!deleted) {
        return err('FILE_NOT_FOUND', `No schedule with id "${input.id}" exists.`, { recoverable: true });
      }
      return ok({ id: input.id });
    },

    async verify(input, result) {
      if (!result.success) return verification('not-applicable', 'Nothing was deleted.');
      const stillThere = store.get(input.id) !== undefined;
      return stillThere
        ? verification('failed', 'The schedule still exists.')
        : verification('verified', 'The schedule no longer exists.');
    },
  };
}
