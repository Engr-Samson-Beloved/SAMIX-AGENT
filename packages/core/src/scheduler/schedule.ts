import type { Schedule } from '@samix/shared';

/**
 * Recurrence math for scheduled jobs (spec §56, §57) — Phase 12.
 *
 * Pure and total: given a schedule and "now", the next run time or `null`
 * (a one-off whose time has already passed). Everything operates in the
 * machine's local time, deliberately — "every weekday at 8am" said to a
 * desktop agent means 8am where the desktop is.
 */

function atTimeOnDay(year: number, month: number, day: number, time: string): Date {
  const [hours, minutes] = time.split(':').map(Number) as [number, number];
  return new Date(year, month, day, hours, minutes, 0, 0);
}

export function computeNextRun(schedule: Schedule, after: Date): Date | null {
  switch (schedule.kind) {
    case 'once': {
      const [year, month, day] = schedule.date.split('-').map(Number) as [number, number, number];
      const at = atTimeOnDay(year, month - 1, day, schedule.time);
      return at.getTime() > after.getTime() ? at : null;
    }

    case 'daily': {
      const today = atTimeOnDay(after.getFullYear(), after.getMonth(), after.getDate(), schedule.time);
      if (today.getTime() > after.getTime()) return today;
      const tomorrow = new Date(today);
      tomorrow.setDate(tomorrow.getDate() + 1);
      return tomorrow;
    }

    case 'weekly': {
      // A full week plus today, so a single-day-of-week schedule whose time
      // already passed today correctly lands on the same weekday next week
      // rather than finding nothing.
      for (let offset = 0; offset <= 7; offset++) {
        const day = new Date(after.getFullYear(), after.getMonth(), after.getDate() + offset);
        if (!schedule.daysOfWeek.includes(day.getDay())) continue;
        const candidate = atTimeOnDay(day.getFullYear(), day.getMonth(), day.getDate(), schedule.time);
        if (candidate.getTime() > after.getTime()) return candidate;
      }
      /* c8 ignore next */
      return null; // Unreachable: daysOfWeek has at least one entry (schema-enforced).
    }
  }
}

/** Human-readable summary for `/status`-style listings and confirmation prompts. */
export function describeSchedule(schedule: Schedule): string {
  const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  switch (schedule.kind) {
    case 'once':
      return `once on ${schedule.date} at ${schedule.time}`;
    case 'daily':
      return `every day at ${schedule.time}`;
    case 'weekly': {
      const days = [...schedule.daysOfWeek].sort((a, b) => a - b).map((d) => DAY_NAMES[d]);
      return `every ${days.join(', ')} at ${schedule.time}`;
    }
  }
}
