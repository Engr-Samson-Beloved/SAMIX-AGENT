import { randomUUID } from 'node:crypto';
import type { AgentMode, Task, TaskStep, ToolError } from '@samix/shared';
import type { ToolRegistry } from '../tools/registry.js';
import type { Referents } from './context.js';

/**
 * Planner contract (spec §27, §28).
 *
 * The orchestrator depends on THIS interface, never on a concrete planner. That
 * is the seam that lets Phase 3 drop in an Anthropic-backed planner — and later
 * an OpenAI or local one (spec §6) — without touching the agent loop, the
 * executor, the permission engine or the UI.
 *
 * A planner may return one of three things, and modelling all three explicitly
 * is what keeps the agent from being a chatbot that pretends to act:
 *
 *   - `steps`   — a concrete plan of tool invocations.
 *   - `reply`   — a direct answer needing no tools ("what's the date?").
 *   - `clarify` — a question back to the user. Spec §21/§94: never guess when an
 *                 external action is about to happen; stop and ask.
 */

/**
 * One completed exchange, oldest-first, for multi-turn context.
 *
 * Deliberately not the whole `Task`. Feeding back full step results would grow
 * the request without bound and bury the current instruction under tool output
 * the model has already reasoned about once. What a follow-up actually needs is
 * what was asked, what was answered, and which tools were involved — enough to
 * resolve "do that then", "close it" and "the other one".
 */
export interface ConversationTurn {
  readonly instruction: string;
  /** The sentence the user was given. */
  readonly reply: string;
  readonly tools: readonly string[];
}

export interface PlanRequest {
  readonly task: Task;
  readonly mode: AgentMode;
  /** Tools available in the current mode, already filtered. */
  readonly availableTools: readonly string[];
  /**
   * Earlier exchanges in this session, oldest-first. Empty on the first
   * instruction. A planner may ignore it; the rule-based one does.
   */
  readonly history: readonly ConversationTurn[];
  /**
   * What "it", "that" and "this window" currently point at (spec §80). Facts the
   * agent observed during execution, not things it was told — so they can be
   * stated to the model as current rather than remembered.
   */
  readonly referents: Referents;
  readonly signal: AbortSignal;
}

export interface RecoveryRequest extends PlanRequest {
  readonly failedStep: TaskStep;
  readonly error: ToolError;
  /** How many recovery attempts have already been made for this step. */
  readonly attempt: number;
}

export interface ContinueRequest extends PlanRequest {
  /**
   * Every step executed so far this task, in order, each carrying its real
   * result. This is what makes continuation different from the initial
   * `plan()` call: a step whose arguments could not have been known in
   * advance — a desktop element's `ref` and `tree` hash, an id returned by a
   * search — is now a fact the planner can read rather than a value it would
   * otherwise have to invent (forbidden by the planner's own rule 4).
   */
  readonly completedSteps: readonly TaskStep[];
}

export type PlanResult =
  | { kind: 'steps'; steps: PlannedStep[] }
  | { kind: 'reply'; message: string }
  | { kind: 'clarify'; question: string; options?: string[] }
  /**
   * An offer, not an action: the message is said to the user and the call is
   * stored. If they agree next turn, the orchestrator runs `step` verbatim
   * rather than re-planning it (spec §80).
   */
  | { kind: 'propose'; message: string; step: PlannedStep }
  /** Recovery only: no way forward, fail the task with this explanation. */
  | { kind: 'give-up'; reason: string };

export interface PlannedStep {
  readonly description: string;
  readonly tool: string;
  readonly input: unknown;
}

/**
 * Ensure every launched app is focused and verified before a later UI action
 * can run. The focus tool records the concrete handle for the next planner
 * turn, which can then take a fresh accessibility snapshot.
 *
 * This boundary applies the guarantee to model, deterministic, continuation
 * and recovery plans alike.
 */
export function ensureLaunchedAppsFocused(
  planned: readonly PlannedStep[],
  availableTools: readonly string[],
  instruction?: string,
): PlannedStep[] {
  const withRequestedLaunch = [...planned];
  const openIntent =
    /^(?:please\s+)?(?:can|could|would\s+you\s+)?(?:please\s+)?(?:open|launch|start)\b/i.test(
      instruction?.trim() ?? '',
    );
  if (openIntent && availableTools.includes('app.launch')) {
    const requestedApp = planned
      .filter((step) => step.tool === 'window.list' || step.tool === 'window.focus')
      .map((step) => stringField(step.input, 'app'))
      .find((name): name is string => name !== undefined);
    if (
      requestedApp &&
      !planned.some(
        (step) =>
          step.tool === 'app.launch' &&
          stringField(step.input, 'name')?.toLowerCase() === requestedApp.toLowerCase(),
      )
    ) {
      withRequestedLaunch.unshift({
        tool: 'app.launch',
        input: { name: requestedApp },
        description: `Open ${requestedApp} before inspecting its window`,
      });
    }
  }

  if (!availableTools.includes('window.focus')) return withRequestedLaunch;

  const result: PlannedStep[] = [];
  for (let index = 0; index < withRequestedLaunch.length; index++) {
    const step = withRequestedLaunch[index]!;
    result.push(step);
    if (step.tool !== 'app.launch') continue;

    const name = stringField(step.input, 'name');
    if (!name) continue;
    const next = withRequestedLaunch[index + 1];
    const nextFocusApp = next?.tool === 'window.focus' ? stringField(next.input, 'app') : undefined;
    if (nextFocusApp?.toLowerCase() === name.toLowerCase()) continue;

    result.push({
      tool: 'window.focus',
      input: { app: name },
      description: `Bring ${name} to the front and verify its window`,
    });
  }
  return result;
}

function stringField(value: unknown, key: string): string | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === 'string' && field.trim() !== '' ? field.trim() : undefined;
}

/**
 * Input to the REPORT stage of the loop (spec §77): the finished task, with
 * every step's result attached, so the answer can be written from what was
 * actually observed rather than from what was intended.
 */
export interface SummaryRequest {
  readonly task: Task;
  readonly mode: AgentMode;
  readonly signal: AbortSignal;
}

export interface Planner {
  /** Identifies the planner in logs and the status snapshot. */
  readonly name: string;
  plan(request: PlanRequest): Promise<PlanResult>;
  /**
   * Decide what to do about a failed step (spec §30). Optional: a planner that
   * cannot reason about recovery simply omits it and the orchestrator fails the
   * task, which is the safe default.
   */
  recover?(request: RecoveryRequest): Promise<PlanResult>;
  /**
   * Whether successful steps may have revealed information needed for another
   * planning turn. Returning false lets a planner finish a self-contained
   * request without paying for a redundant provider call.
   */
  shouldContinue?(request: ContinueRequest): boolean;
  /**
   * Decide what to do once every step from the current plan has succeeded,
   * now that their real results are visible.
   *
   * `plan()` is a single blind turn: the model commits to concrete tool
   * arguments before anything has run, so it can never correctly call a tool
   * whose input depends on a prior result it has not seen yet (an element
   * `ref`, a `tree` hash, an id from a search). A capable planner recognises
   * this and rightly stops after the steps it *could* justify — this is the
   * orchestrator's hook to show it what happened and ask whether more is
   * needed, turning "one blind batch" into a real observe-then-act loop.
   *
   * Optional: a planner with no basis for this (the deterministic one) omits
   * it, and the orchestrator treats the task as finished after one round —
   * exactly today's behaviour, unchanged.
   */
  continue?(request: ContinueRequest): Promise<PlanResult>;
  /**
   * Turn verified tool results into the sentence the user hears (spec §77's
   * REPORT stage). Optional: without it the orchestrator falls back to its own
   * mechanical summary, which states what ran but cannot answer a question.
   *
   * The orchestrator only calls this when **every step verified** — see
   * `Agent.report()`. Honesty about unverified work stays a property of the
   * code, not a request made of a language model.
   *
   * Returning `undefined` means "no better answer than the mechanical one".
   */
  summarise?(request: SummaryRequest): Promise<string | undefined>;
}

/** Materialise planner output into task steps. */
export function toTaskSteps(planned: readonly PlannedStep[], startIndex = 0): TaskStep[] {
  return planned.map((step, i) => ({
    id: `step_${randomUUID().slice(0, 8)}`,
    index: startIndex + i,
    description: step.description,
    tool: step.tool,
    input: step.input,
    status: 'pending' as const,
    attempts: 0,
  }));
}

/**
 * Phase 1 planner — deterministic, no LLM.
 *
 * Why this exists rather than stubbing the orchestrator: the agent loop, the
 * permission engine, verification, the audit trail and the event stream are all
 * real in Phase 1 and need to be exercised end to end on real input. A rule-based
 * planner drives all of that with zero network, zero cost and perfect
 * repeatability, which also makes it the right planner for integration tests
 * even after Phase 3 lands.
 *
 * What it deliberately does NOT do is pretend to understand language. Anything it
 * cannot match with confidence produces an honest `reply` saying so, rather than
 * guessing at a tool. Spec §93: never hallucinate capability.
 */
export class RuleBasedPlanner implements Planner {
  readonly name = 'rule-based (Phase 1)';

  constructor(private readonly registry: ToolRegistry) {}

  /** Return a confident local plan, or undefined when the LLM should reason. */
  async tryPlan(request: PlanRequest): Promise<PlanResult | undefined> {
    const result = await this.plan(request);
    return result.kind === 'reply' && result.message.startsWith("I don't yet understand that.")
      ? undefined
      : result;
  }

  plan(request: PlanRequest): Promise<PlanResult> {
    const text = request.task.instruction.toLowerCase().trim();
    const timed =
      /^every (weekday|day) at (1[0-2]|[1-9]):([0-5]\d)\s*(am|pm),\s*(open [\p{L}\p{N}][\p{L}\p{N} ._-]{0,70})$/iu.exec(
        request.task.instruction.trim(),
      );
    if (timed && request.availableTools.includes('scheduler.create')) {
      const [, frequency, hour, minute, period, instruction] = timed;
      const hour24 = (Number(hour) % 12) + (period!.toLowerCase() === 'pm' ? 12 : 0);
      const time = `${String(hour24).padStart(2, '0')}:${minute}`;
      const schedule =
        frequency!.toLowerCase() === 'weekday'
          ? { kind: 'weekly', daysOfWeek: [1, 2, 3, 4, 5], time }
          : { kind: 'daily', time };
      return Promise.resolve({
        kind: 'steps',
        steps: [
          {
            tool: 'scheduler.create',
            description: request.task.instruction,
            input: { name: instruction, instruction, schedule },
          },
        ],
      });
    }
    const commandText = request.task.instruction
      .trim()
      .replace(/^(?:please[,\s]+|(?:can|could|would)\s+you(?:\s+please)?\s+)/iu, '')
      .replace(/[.!?]+$/u, '')
      .replace(/\s+(?:for me|please)$/iu, '')
      .trim();
    const desktopCaptureIntent =
      /\b(?:screenshot|screen\s+shot|screen\s+capture|capture\s+(?:my\s+|the\s+|current\s+)?screen)\b/i.test(
        commandText,
      ) && !/\b(?:browser|web\s*page|website|page)\b/i.test(commandText);
    if (desktopCaptureIntent && !request.availableTools.includes('screen.capture')) {
      return Promise.resolve({
        kind: 'reply',
        message:
          'I cannot capture your desktop yet. A keyboard shortcut does not give SAMIX an image to inspect or verify, and desktop screen capture is not available.',
      });
    }
    const command =
      /^(open|launch|start|close|quit|exit)\s+([\p{L}\p{N}][\p{L}\p{N} ._-]{0,70})$/iu.exec(
        commandText,
      );
    if (command && !/\b(and|then|after|before|at|if|unless|in \d+)\b/i.test(command[2]!)) {
      const tool = /^(close|quit|exit)$/i.test(command[1]!) ? 'app.close' : 'app.launch';
      if (request.availableTools.includes(tool)) {
        const name = command[2]!.trim();
        return Promise.resolve({
          kind: 'steps',
          steps: [
            { tool, input: { name }, description: `${command[1]} ${name}` },
            ...(tool === 'app.launch' && request.availableTools.includes('window.focus')
              ? [
                  {
                    tool: 'window.focus',
                    input: { app: name },
                    description: `Bring ${name} to the front and verify its window`,
                  },
                ]
              : []),
          ],
        });
      }
    }

    // Rule 1 — questions about the agent itself.
    if (
      this.registry.has('agent.getStatus') &&
      /\b(status|mode|what can you do|capabilit|which tools|your state)\b/.test(text)
    ) {
      return Promise.resolve({
        kind: 'steps',
        steps: [
          {
            description: 'Read the agent’s current mode, available tools and subsystem readiness',
            tool: 'agent.getStatus',
            input: {},
          },
        ],
      });
    }

    // Rule 2 — questions about the machine.
    if (
      this.registry.has('system.getInfo') &&
      /\b(system|computer|machine|windows version|os|cpu|memory|ram|hostname|username|this pc)\b/.test(
        text,
      )
    ) {
      const sections = selectSections(text);
      return Promise.resolve({
        kind: 'steps',
        steps: [
          {
            description: `Read system information${sections ? ` (${sections.join(', ')})` : ''}`,
            tool: 'system.getInfo',
            input: sections ? { sections } : {},
          },
        ],
      });
    }

    // Rule 2b — report the actual foreground app without spending a model call.
    if (
      request.availableTools.includes('screen.getActiveWindow') &&
      /\b(?:current|active|foreground|focused|open)\s+window\b|\b(?:which|what)\s+(?:window|app|application)(?:\s+is)?\s+(?:currently\s+)?(?:active|open|in front|focused)\b|\bwhat(?:'s| is)\s+(?:currently\s+)?(?:in front|open)\b/.test(
        text,
      )
    ) {
      return Promise.resolve({
        kind: 'steps',
        steps: [
          {
            description: 'Read the window currently in front on your desktop',
            tool: 'screen.getActiveWindow',
            input: {},
          },
        ],
      });
    }

    // Open Calculator first, then ask for the missing expression. A vague
    // request to "make some calculations" is not enough information to press
    // controls or invent numbers on the user's behalf.
    if (
      /^(?:please\s+)?(?:open|launch|start)\s+(?:the\s+)?calculator\s+(?:and|then)\s+(?:make|do|perform)\s+(?:some\s+)?(?:simple\s+)?math(?:ematical)?\s+calculations?\s*[.!?]*$/i.test(
        commandText,
      ) &&
      request.availableTools.includes('app.launch')
    ) {
      return Promise.resolve({
        kind: 'steps',
        steps: [
          { tool: 'app.launch', input: { name: 'Calculator' }, description: 'Open Calculator' },
          ...(request.availableTools.includes('window.focus')
            ? [
                {
                  tool: 'window.focus',
                  input: { app: 'Calculator' },
                  description: 'Bring Calculator to the front and verify its window',
                },
              ]
            : []),
        ],
      });
    }

    // Rule 3 — greeting, so the very first launch feels alive.
    if (/^(hi|hello|hey|good (morning|afternoon|evening))\b/.test(text)) {
      return Promise.resolve({
        kind: 'reply',
        message: 'Hello. Ask me about this computer or about my current status.',
      });
    }

    // No confident match. Say so plainly and list what is genuinely available,
    // instead of inventing a plan.
    return Promise.resolve({
      kind: 'reply',
      message:
        "I don't yet understand that. Try “Open Calculator” or “What system am I on?” " +
        'For broader requests, add an AI provider key or test the saved connection in Settings → AI planning.',
    });
  }

  summarise(request: SummaryRequest): Promise<string | undefined> {
    if (
      /^(?:please\s+)?(?:open|launch|start)\s+(?:the\s+)?calculator\s+(?:and|then)\s+(?:make|do|perform)\s+(?:some\s+)?(?:simple\s+)?math(?:ematical)?\s+calculations?\s*[.!?]*$/i.test(
        request.task.instruction.trim(),
      ) &&
      request.task.steps.some((step) => step.tool === 'app.launch' && step.status === 'succeeded')
    ) {
      return Promise.resolve('Calculator is open. Which expression should I calculate?');
    }
    return Promise.resolve(undefined);
  }

  /**
   * No recovery reasoning in Phase 1. Returning `give-up` is the honest answer —
   * a rule-based planner has no basis for deciding whether a retry would help,
   * and retrying blindly is how agents get stuck in loops (spec §30).
   */
  recover(request: RecoveryRequest): Promise<PlanResult> {
    return Promise.resolve({
      kind: 'give-up',
      reason: `The step "${request.failedStep.description}" failed (${request.error.code}) and this planner cannot re-plan. LLM-driven recovery arrives in Phase 3.`,
    });
  }
}

function selectSections(text: string): Array<'os' | 'hardware' | 'runtime' | 'user'> | undefined {
  const sections: Array<'os' | 'hardware' | 'runtime' | 'user'> = [];
  if (/\b(windows version|os|operating system|platform)\b/.test(text)) sections.push('os');
  if (/\b(cpu|memory|ram|processor|hardware)\b/.test(text)) sections.push('hardware');
  if (/\b(node|runtime|uptime|pid)\b/.test(text)) sections.push('runtime');
  if (/\b(user|username|home|hostname|account)\b/.test(text)) sections.push('user');
  return sections.length > 0 ? sections : undefined;
}
