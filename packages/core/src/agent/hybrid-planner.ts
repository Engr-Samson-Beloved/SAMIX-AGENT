import type { Logger } from '../observability/logger.js';
import { classifyInstruction } from '../ai/model-router.js';
import type {
  ContinueRequest,
  PlanRequest,
  PlanResult,
  Planner,
  RecoveryRequest,
  SummaryRequest,
} from './planner.js';

const RESULT_LOOKUP_TOOLS = new Set([
  'app.list',
  'process.list',
  'window.list',
  'screen.getActiveWindow',
  'desktop.snapshot',
  'desktop.findElement',
  'filesystem.listDirectory',
  'filesystem.search',
  'browser.search',
  'project.detect',
]);

const ACTION_INTENT = /^(open|launch|start|close|quit|exit)\b/i;

/**
 * Chooses between the LLM planner and the deterministic one, per turn.
 *
 * ## The problem it solves
 *
 * The API key lives in the secret store, and reading it is asynchronous, but the
 * composition root is synchronous — so the runtime cannot know at construction
 * time whether an LLM is available. Two bad options were available and rejected:
 *
 *  - Make `createRuntime` async. That ripples through `main.ts`, the smoke test
 *    and every test, to answer a question that can change later anyway.
 *  - Always build the LLM planner. Then a first run with no key configured
 *    answers every instruction with "the AI provider rejected the API key",
 *    which reads as broken rather than as unconfigured.
 *
 * Deciding per turn is also simply more correct: the user can paste a key into
 * Settings and have the very next instruction use the selected provider, with no
 * restart. Equally, if the key is removed the agent degrades to rule-based
 * behaviour instead of failing.
 *
 * ## Fallback is never silent
 *
 * Every fallback is logged, and `RuleBasedPlanner` already tells the user
 * plainly what it can and cannot do. An agent that quietly got stupider would be
 * worse than one that says so (spec §93).
 */
export class HybridPlanner implements Planner {
  constructor(
    private readonly deps: {
      readonly llm: Planner;
      readonly fallback: Planner;
      /** Resolves true when an API key is configured. Consulted every turn. */
      readonly hasCredentials: () => Promise<boolean>;
      /** Confident local rules can still serve simple requests when a provider is down. */
      readonly tryDeterministic?: (request: PlanRequest) => Promise<PlanResult | undefined>;
      readonly logger: Logger;
    },
  ) {}

  private readonly deterministicTasks = new Set<string>();

  get name(): string {
    return `${this.deps.llm.name}, falling back to ${this.deps.fallback.name}`;
  }

  async plan(request: PlanRequest): Promise<PlanResult> {
    // Keep clear local operations useful when the hosted model is rate limited,
    // out of quota, or offline. Complex instructions still go to the selected
    // model and retain its precise failure message.
    // The agent only runs one task at a time. Clearing stale markers here also
    // covers tasks cancelled before their reporting stage.
    this.deterministicTasks.clear();
    const local = await this.deps.tryDeterministic?.(request);
    if (local) {
      if (local.kind === 'steps' || local.kind === 'propose') {
        this.deterministicTasks.add(request.task.id);
      }
      this.deps.logger.info('using deterministic planning for a recognized request');
      return local;
    }
    const active = await this.active();
    if ('credentialError' in active) return { kind: 'reply', message: active.credentialError };
    return active.planner.plan(request);
  }

  async recover(request: RecoveryRequest): Promise<PlanResult> {
    if (this.deterministicTasks.has(request.task.id)) {
      return (
        (await this.deps.fallback.recover?.(request)) ?? {
          kind: 'give-up',
          reason: 'No recovery strategy is available.',
        }
      );
    }
    const active = await this.active();
    if ('credentialError' in active) return { kind: 'give-up', reason: active.credentialError };
    if (!active.planner.recover) {
      return { kind: 'give-up', reason: 'No recovery strategy is available.' };
    }
    return active.planner.recover(request);
  }

  shouldContinue(request: ContinueRequest): boolean {
    if (this.deterministicTasks.has(request.task.id)) return false;

    const verdict = classifyInstruction(request.task.instruction, request.history.length);
    if (!verdict.simple) return true;

    // A simple search/list request can report the results it just gathered.
    // An open/close request may have used a lookup as an intermediate step, so
    // it still needs a model turn to choose the concrete follow-up action.
    return (
      ACTION_INTENT.test(request.task.instruction.trim()) &&
      request.completedSteps.some((step) => RESULT_LOOKUP_TOOLS.has(step.tool))
    );
  }

  async continue(request: ContinueRequest): Promise<PlanResult> {
    if (this.deterministicTasks.has(request.task.id)) {
      return this.deps.fallback.continue?.(request) ?? { kind: 'reply', message: '' };
    }
    const active = await this.active();
    if ('credentialError' in active) return { kind: 'reply', message: active.credentialError };
    if (!active.planner.continue) {
      // The deterministic planner has no basis for this, and "reply" is what
      // tells the orchestrator to stop asking and move straight to reporting
      // what already succeeded — never a failure, since nothing here failed.
      return { kind: 'reply', message: '' };
    }
    return active.planner.continue(request);
  }

  async summarise(request: SummaryRequest): Promise<string | undefined> {
    if (this.deterministicTasks.delete(request.task.id)) {
      return this.deps.fallback.summarise?.(request);
    }
    const active = await this.active();
    if ('credentialError' in active) return undefined;
    // `undefined` means "nothing better than the mechanical summary", which is
    // exactly right for the deterministic planner — it has no way to read tool
    // results back into prose.
    return active.planner.summarise?.(request);
  }

  private async active(): Promise<{ planner: Planner } | { credentialError: string }> {
    try {
      if (await this.deps.hasCredentials()) return { planner: this.deps.llm };
    } catch (cause) {
      this.deps.logger.warn('could not read LLM credentials', { error: String(cause) });
      return {
        credentialError:
          'SAMIX could not read the saved AI provider credential. Check Settings → AI planning and test the connection; simple local commands still work.',
      };
    }

    this.deps.logger.info('no LLM credentials configured; using the deterministic planner');
    return { planner: this.deps.fallback };
  }
}
