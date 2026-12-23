import fs from 'node:fs';
import path from 'node:path';
import { APP_NAME, type AppConfig, type LlmTestResult, type LogLevel } from '@samix/shared';
import type { ResultOf } from '@samix/shared';
import { Agent } from './agent/agent.js';
import { AgentContext } from './agent/context.js';
import { StepExecutor } from './agent/executor.js';
import { HybridPlanner } from './agent/hybrid-planner.js';
import { LlmPlanner } from './agent/llm-planner.js';
import { RuleBasedPlanner, type Planner } from './agent/planner.js';
import { TaskManager } from './agent/task-manager.js';
import {
  createConfiguredProvider,
  LlmError,
  ModelRouter,
  providerHasCredentials,
  toFunctionDeclarations,
  type LlmProvider,
} from './ai/index.js';
import { ConfigStore } from './config/config-store.js';
import { createAppPaths, type AppPaths } from './config/paths.js';
import { EventBus } from './events/event-bus.js';
import { AuditTrail } from './observability/audit.js';
import { LoggerService, nullLogger, type Logger } from './observability/logger.js';
import { CommandPolicy } from './security/command-policy.js';
import { PermissionEngine } from './security/permissions.js';
import { PathPolicy } from './security/path-policy.js';
import { DevEnvSecretStore, type SecretStore } from './security/secrets.js';
import { createToolRegistry } from './tools/index.js';
import { Scheduler } from './scheduler/scheduler.js';
import { SchedulerStore } from './scheduler/store.js';
import { DesktopSidecar } from './tools/desktop/sidecar.js';
import { createResilientWindowAutomation } from './tools/desktop/window-automation.js';
import { windowsAutomation } from './tools/windows/tools.js';
import type { ToolRegistry } from './tools/registry.js';
import { VoiceService } from './voice/voice-service.js';

/**
 * Composition root.
 *
 * Every dependency is constructed exactly once, here, and injected downwards.
 * Nothing in this package reaches for a module-level singleton, which is what
 * makes the whole runtime constructible inside a test with a temp directory and
 * no global state to reset between cases.
 *
 * Bootstrap order matters and is not arbitrary:
 *
 *   paths → temporary logger → config → real logger → everything else
 *
 * The logger's own settings (level, rotation) live in config, but reading config
 * can itself produce warnings worth recording. So config is loaded against a
 * null logger, then the real logger is constructed from the loaded settings and
 * the config store is re-pointed at it.
 */

export const RUNTIME_VERSION = '0.1.0';

export interface RuntimeOptions {
  /** Override the data directory. Tests and the sandbox use this. */
  readonly dataDir?: string;
  /** Mirror logs to stderr. Never stdout — that is the IPC channel. */
  readonly logToStderr?: boolean;
  /** The native host owns durable credentials and synchronises them over IPC. */
  readonly nativeCredentialStore?: boolean;
  /** Substitute planner. Phase 3 injects the Anthropic-backed one here. */
  readonly planner?: (registry: ToolRegistry) => Planner;
  /** Replace the configured provider in focused runtime tests. */
  readonly llmProvider?: LlmProvider;
}

export interface Runtime {
  readonly agent: Agent;
  readonly bus: EventBus;
  readonly config: ConfigStore;
  readonly registry: ToolRegistry;
  readonly permissions: PermissionEngine;
  readonly pathPolicy: PathPolicy;
  readonly secrets: SecretStore;
  readonly credentialsPersistent: boolean;
  readonly logger: LoggerService;
  readonly log: Logger;
  readonly paths: AppPaths;
  readonly tasks: TaskManager;
  readonly voice: VoiceService;
  /** Start scheduled work after native credentials have been synchronised. */
  activate(): Promise<void>;
  /** Make a minimal request to the selected provider and return an actionable result. */
  testLlm(): Promise<LlmTestResult>;
  /** Clear task records, local logs, cached browser artifacts and session context. */
  clearLocalActivity(): Promise<ResultOf<'privacy.activity.clear'>>;
  shutdown(): void;
}

export function createRuntime(options: RuntimeOptions = {}): Runtime {
  const paths = createAppPaths(options.dataDir);

  // --- config (loaded before the real logger exists) ------------------------
  const config = ConfigStore.load(paths, nullLogger());
  const initial: AppConfig = config.get();

  // --- observability -------------------------------------------------------
  const logger = new LoggerService({
    logFile: paths.logFile,
    level: initial.logging.level as LogLevel,
    maxFileBytes: initial.logging.maxFileBytes,
    maxFiles: initial.logging.maxFiles,
    stderr: options.logToStderr ?? process.env['SAMIX_LOG_STDERR'] === '1',
  });
  const log = logger.scoped('runtime');
  // Root logger handed to subsystems; each derives its own child scope.
  const rootLog = logger.scoped('samix');
  const audit = new AuditTrail(paths.auditFile, initial.logging.auditEnabled);

  log.info(`${APP_NAME} core starting`, {
    version: RUNTIME_VERSION,
    dataDir: paths.root,
    mode: initial.automation.mode,
    node: process.version,
  });

  // --- event bus -----------------------------------------------------------
  const bus = new EventBus();
  bus.setErrorHandler((error, event) => {
    log.error('event handler threw', { eventType: event.type, error: String(error) });
  });

  // Bridge logs onto the bus so the UI can stream them live. Done here rather
  // than inside the logger to keep the logger free of bus knowledge.
  logger.addSink((entry) => {
    bus.emit({ type: 'log', entry, at: entry.timestamp });
  });

  const voice = new VoiceService({
    command: process.platform === 'darwin' ? process.env['SAMIX_MAC_VOICE_PROVIDER'] : undefined,
    microphoneDisabled: () => {
      const current = config.get().voice;
      return !current.enabled || current.microphoneDisabled;
    },
    bus,
    logger: rootLog.child('voice'),
  });

  // --- security ------------------------------------------------------------
  const permissions = new PermissionEngine();
  const pathPolicy = new PathPolicy(initial.security);
  const commandPolicy = new CommandPolicy(initial.developer.terminal);
  const schedulerStore = new SchedulerStore(paths.schedulesFile, rootLog.child('scheduler-store'));
  const secrets = new DevEnvSecretStore();
  const credentialsPersistent = options.nativeCredentialStore ?? secrets.isPersistent();

  // --- tools ---------------------------------------------------------------
  // The status tool needs the agent, and the agent needs the registry. Broken
  // with an explicit late-binding holder rather than a mutable field on either
  // object — the indirection is the point, so it should be visible.
  const agentRef: { current: Agent | undefined } = { current: undefined };
  // Conversational context is constructed before the tools because the window
  // tools read from it: "close this window" falls back to the last application
  // the agent acted on (spec §80).
  const context = new AgentContext();

  // Desktop control sidecar (Phase 7). Constructed here, spawned on first use —
  // nothing starts a process that can drive the user's mouse just because the
  // agent booted. Windows can use the PowerShell fallback; macOS reports native
  // Accessibility failures directly rather than trying a Windows-only path.
  const desktop = new DesktopSidecar({
    config: () => config.get().automation.desktop,
    logger: rootLog,
    ownPids: () => [process.pid, process.ppid].filter((pid) => typeof pid === 'number' && pid > 0),
  });
  const windows = createResilientWindowAutomation({
    sidecar: desktop,
    fallback: windowsAutomation,
    logger: rootLog,
    fallbackOnFailure: process.platform !== 'darwin',
    onPathChange: (status) => {
      agentRef.current?.setSubsystem({
        name: 'windows',
        status: status.available ? 'ready' : 'unavailable',
        // `status.detail` already names the path it is on, so prefixing it again
        // produced "PowerShell — PowerShell — …" in /status.
        detail:
          status.path === 'sidecar'
            ? `${process.platform === 'darwin' ? 'macOS Accessibility' : 'UI Automation sidecar'} — ${status.detail}`
            : status.detail,
      });
    },
  });

  const { registry, browser } = createToolRegistry({
    pathPolicy,
    windows,
    desktop,
    commandPolicy,
    schedulerStore,
    cacheDir: paths.cacheDir,
    referents: () => {
      const { app } = context.referents;
      return app === undefined ? {} : { app };
    },
    statusProvider: () => {
      const current = config.get();
      const mode = current.automation.mode;
      return {
        mode,
        state: agentRef.current?.state ?? 'idle',
        toolCount: registry.size,
        availableTools: registry.availableIn(mode).map((t) => t.name),
        autoApprovedCeiling: permissions.autoApprovedCeiling(mode, current.automation),
        uptimeSeconds: Math.round(process.uptime()),
        subsystems: agentRef.current?.status().subsystems ?? [],
      };
    },
  });

  // --- agent ---------------------------------------------------------------
  const tasks = new TaskManager({
    file: paths.taskHistoryFile,
    onPersistenceError: (detail) => {
      log.error('task history persistence failed', { detail });
      agentRef.current?.setSubsystem({ name: 'task history', status: 'error', detail });
    },
    onPersistenceRecovered: () => {
      agentRef.current?.setSubsystem({
        name: 'task history',
        status: 'ready',
        detail: paths.taskHistoryFile,
      });
    },
  });

  // --- planning ------------------------------------------------------------
  // Every registered tool's schema is projected into the provider's dialect
  // once, here, at startup. A tool whose schema Gemini would reject poisons the
  // entire `tools` array — every request fails, not just the one using it — so
  // this is checked when the process starts rather than the first time a user
  // asks for something.
  const fallbackPlanner = new RuleBasedPlanner(registry);
  const router = new ModelRouter(() => config.get().llm);
  // Provider selection and key rotation take effect on the next turn.
  const resolveSecret = (key: Parameters<SecretStore['get']>[0]): Promise<string | undefined> =>
    secrets.get(key);
  const provider =
    options.llmProvider ?? createConfiguredProvider(() => config.get().llm, resolveSecret);
  const llmPlanner = new LlmPlanner({
    provider,
    router,
    registry,
    config: () => config.get(),
    logger: rootLog,
    authorizeDataTransfer: (request) =>
      agentRef.current?.requestProviderDataConsent(request) ?? Promise.resolve(false),
  });
  const planner = options.planner
    ? options.planner(registry)
    : new HybridPlanner({
        llm: llmPlanner,
        fallback: fallbackPlanner,
        hasCredentials: () => providerHasCredentials(config.get().llm.provider, resolveSecret),
        tryDeterministic: (request) => fallbackPlanner.tryPlan(request),
        logger: rootLog,
      });

  try {
    const { warnings } = toFunctionDeclarations(registry.toLlmSchemas('developer'));
    for (const warning of warnings)
      log.warn('tool schema degraded for the LLM', { detail: warning });
  } catch (cause) {
    // A tool name that cannot be encoded is a programming error, and one that
    // would break tool calling for every tool. Fail loudly at boot.
    log.error('a registered tool cannot be described to the LLM', { error: String(cause) });
    throw cause;
  }

  // The executor needs the agent's confirmation gate, and the agent needs the
  // executor. Same late-binding technique: the gate is only ever called during
  // a task, long after both objects exist.
  const executor = new StepExecutor({
    registry,
    permissions,
    bus,
    audit,
    logger: rootLog,
    requestConfirmation: (request) => {
      const agent = agentRef.current;
      if (!agent) return Promise.reject(new Error('Agent is not initialised.'));
      return agent.confirmationGate(request);
    },
  });

  const agent = new Agent({
    bus,
    config,
    registry,
    permissions,
    executor,
    planner,
    tasks,
    context,
    logger: rootLog,
    version: RUNTIME_VERSION,
    // Phase 7 §5: an emergency stop releases whatever the sidecar's own
    // synthetic input state is holding, regardless of which desktop tool
    // pressed it. `DesktopSidecar.emergencyStop()` is a no-op if the sidecar
    // was never started, so this is safe to wire unconditionally.
    releaseInputControl: () => desktop.emergencyStop(),
  });
  agentRef.current = agent;

  // --- scheduler (Phase 12) -------------------------------------------------
  // Constructed after the agent, since it drives it: a due job is submitted
  // through `agent.submit()` exactly like a typed instruction, reusing the
  // whole plan/permission/verify pipeline rather than a second one.
  const scheduler = new Scheduler({
    store: schedulerStore,
    agent: { submit: (instruction, source) => agent.submit(instruction, source) },
    bus,
    logger: rootLog,
  });
  // --- react to configuration changes at runtime ---------------------------
  config.onChange((next) => {
    logger.setLevel(next.logging.level as LogLevel);
    audit.setEnabled(next.logging.auditEnabled);
    pathPolicy.update(next.security);
    commandPolicy.update(next.developer.terminal);
    bus.emit({ type: 'config.changed', at: new Date().toISOString() });
  });

  // --- declare Phase 1 subsystem readiness honestly ------------------------
  // `not-implemented` is a distinct state from `unavailable` on purpose: the UI
  // shows "arrives in Phase N", not a red error for something never built.
  agent.setSubsystem({ name: 'configuration', status: 'ready', detail: paths.configFile });
  agent.setSubsystem({ name: 'logging', status: 'ready', detail: paths.logFile });
  agent.setSubsystem({
    name: 'audit',
    status: initial.logging.auditEnabled ? 'ready' : 'unavailable',
  });
  agent.setSubsystem({ name: 'tools', status: 'ready', detail: `${registry.size} registered` });
  agent.setSubsystem({
    name: 'task history',
    status: tasks.persistent ? 'ready' : 'error',
    detail: tasks.persistenceDetail ?? paths.taskHistoryFile,
  });
  agent.setSubsystem({
    name: 'permissions',
    status: 'ready',
    detail: `mode: ${initial.automation.mode}`,
  });
  agent.setSubsystem({ name: 'planner', status: 'ready', detail: planner.name });
  agent.setSubsystem({
    name: 'secrets',
    status: credentialsPersistent ? 'ready' : 'unavailable',
    detail: credentialsPersistent
      ? 'OS credential store'
      : 'in-memory, seeded from the environment — the OS credential store is still pending',
  });
  agent.setSubsystem({
    name: 'voice',
    status: voice.available ? 'ready' : 'not-implemented',
    detail: voice.available
      ? 'local macOS push-to-talk; speech must be supported on-device'
      : 'local macOS push-to-talk helper is not available in this build',
  });
  agent.setSubsystem({
    name: 'filesystem',
    status: 'ready',
    detail: `${initial.security.trustedFolders.length} trusted folders; writes are refused elsewhere`,
  });
  const nativeAppControlSupported = process.platform === 'win32' || process.platform === 'darwin';
  agent.setSubsystem({
    name: 'applications',
    status: nativeAppControlSupported ? 'ready' : 'unavailable',
    detail: nativeAppControlSupported
      ? 'launch, close and list installed applications'
      : 'application control is implemented for Windows and macOS only',
  });
  agent.setSubsystem({
    name: 'browser',
    status: process.platform === 'win32' ? 'ready' : 'unavailable',
    detail:
      'Playwright over the DevTools protocol: opens, reads, scrolls, clicks and captures real pages',
  });
  agent.setSubsystem({
    name: 'developer',
    status: 'ready',
    detail: `terminal.execute + git.* — DEVELOPER mode only; allowed commands: ${initial.developer.terminal.allowedCommands.join(', ') || 'none'}`,
  });
  agent.setSubsystem({
    name: 'scheduler',
    status: 'ready',
    detail: `${schedulerStore.list().length} schedule(s); a step needing confirmation is declined, not paused, when it runs unattended`,
  });
  // Reported honestly as "not yet known": the sidecar is not started until a
  // window tool is used, so claiming either path here would be a guess. The
  // `onPathChange` hook above corrects this the moment a real call is served.
  agent.setSubsystem({
    name: 'windows',
    status: process.platform === 'win32' ? 'ready' : 'unavailable',
    detail:
      process.platform === 'win32'
        ? 'list, focus and close desktop windows; the UI Automation sidecar starts on first use'
        : process.platform === 'darwin'
          ? 'macOS Accessibility window helper starts on first use; permission is checked before reading windows'
          : 'window management is implemented for Windows and macOS only',
  });

  // Whether an API key exists is an async question, and blocking startup on the
  // secret store would make the window slow to appear for a fact the UI can
  // absorb a moment later. Report the honest interim state, then correct it.
  const nativeCredentialStore = options.nativeCredentialStore === true;
  agent.setSubsystem({
    name: 'llm',
    status: 'unavailable',
    detail: nativeCredentialStore
      ? 'waiting for saved credentials from the macOS Keychain…'
      : 'checking credentials…',
  });
  const refreshInitialLlmStatus = async (): Promise<void> => {
    const selected = config.get().llm;
    try {
      const configured = await providerHasCredentials(selected.provider, resolveSecret);
      const current = config.get().llm;
      // A provider/model switch may happen while the credential store responds.
      // Never publish a result for the old selection over the current status.
      if (
        current.provider !== selected.provider ||
        current.plannerModel !== selected.plannerModel ||
        current.fastModel !== selected.fastModel
      ) {
        return;
      }
      agent.setSubsystem({
        name: 'llm',
        status: configured ? 'ready' : 'unavailable',
        detail: configured
          ? `${selected.provider}: ${selected.plannerModel} / ${selected.fastModel}`
          : 'no API key configured — planning falls back to deterministic rules',
      });
    } catch (cause) {
      agent.setSubsystem({ name: 'llm', status: 'error', detail: String(cause) });
    }
  };
  const testLlm = async (): Promise<LlmTestResult> => {
    const selected = config.get().llm;
    const startedAt = Date.now();
    const base = { provider: selected.provider, model: selected.plannerModel } as const;

    try {
      if (!(await providerHasCredentials(selected.provider, resolveSecret))) {
        const result: LlmTestResult = {
          ...base,
          ok: false,
          durationMs: Date.now() - startedAt,
          message: `No API key is saved for ${selected.provider}. Add one in Settings → AI planning.`,
        };
        agent.setSubsystem({ name: 'llm', status: 'unavailable', detail: result.message });
        return result;
      }

      const probeTool = {
        // Dotted SAMIX names are encoded to provider-safe underscores at the
        // wire boundary. Raw underscores are reserved because they would make
        // decoding a model's tool call ambiguous.
        name: 'samix.connectionCheck',
        description: 'Return this call to confirm SAMIX tool calling works. Do not execute it.',
        parameters: {
          type: 'object',
          properties: { result: { type: 'string', enum: ['ok'] } },
          required: ['result'],
        },
      };
      const models = [...new Set([selected.plannerModel, selected.fastModel])];
      for (const model of models) {
        const response = await provider.generate({
          model,
          system:
            'You are checking whether SAMIX can use this model for computer tasks. Call the supplied tool with result set to ok. Do not answer in prose.',
          messages: [{ role: 'user', text: 'Call samix.connectionCheck now with result "ok".' }],
          tools: [probeTool],
          maxOutputTokens: 64,
          temperature: 0,
          signal: AbortSignal.timeout(15_000),
        });
        if (!response.toolCalls.some((call) => call.name === probeTool.name)) {
          const result: LlmTestResult = {
            provider: selected.provider,
            model,
            ok: false,
            durationMs: Date.now() - startedAt,
            message: `${model} responded, but did not return SAMIX's test tool call. Check that the selected model supports tool calling.`,
          };
          agent.setSubsystem({ name: 'llm', status: 'error', detail: result.message });
          return result;
        }
      }

      const result: LlmTestResult = {
        ...base,
        ok: true,
        durationMs: Date.now() - startedAt,
        message:
          models.length === 1
            ? 'The selected model reached the provider and returned a SAMIX tool call.'
            : `The planner and fast models (${models.join(', ')}) reached the provider and returned SAMIX tool calls.`,
      };
      agent.setSubsystem({ name: 'llm', status: 'ready', detail: result.message });
      return result;
    } catch (cause) {
      if (!(cause instanceof LlmError)) {
        log.error('LLM connection test failed before a provider result was available', {
          provider: selected.provider,
          model: selected.plannerModel,
          cause,
        });
      }
      const result: LlmTestResult = {
        ...base,
        ok: false,
        durationMs: Date.now() - startedAt,
        message:
          cause instanceof LlmError
            ? cause.userMessage()
            : 'The AI provider connection test failed. Check the provider, model, and network settings.',
      };
      agent.setSubsystem({ name: 'llm', status: 'error', detail: result.message });
      return result;
    }
  };

  const clearLocalActivity = async (): Promise<ResultOf<'privacy.activity.clear'>> => {
    if (tasks.hasActiveTask) {
      throw new Error('Wait for the current task to finish before clearing local activity.');
    }

    const failures = new Set<ResultOf<'privacy.activity.clear'>['failures'][number]>();
    let taskRecordsRemoved = 0;
    let diagnosticLogFilesCleared = 0;
    let auditLogCleared = false;
    let cachedArtifactsCleared = false;
    let sessionContextCleared = false;

    try {
      await voice.cancel();
    } catch {
      failures.add('session-context');
    }

    try {
      taskRecordsRemoved = tasks.clearHistory();
      for (const name of fs.readdirSync(paths.root)) {
        if (
          /^tasks\.corrupt-[\w.-]+\.json$/u.test(name) ||
          /^\.tasks\.\d+\.[\da-f-]+\.tmp$/u.test(name)
        ) {
          fs.rmSync(path.join(paths.root, name), { force: true });
        }
      }
    } catch {
      failures.add('task-history');
    }

    try {
      diagnosticLogFilesCleared = await logger.clearHistory();
    } catch {
      failures.add('diagnostic-logs');
    }

    try {
      await audit.clear();
      auditLogCleared = true;
    } catch {
      failures.add('audit-log');
    }

    try {
      await browser.clearCachedProfile();
      fs.rmSync(paths.cacheDir, { recursive: true, force: true });
      cachedArtifactsCleared = true;
    } catch {
      failures.add('cached-artifacts');
    }

    try {
      agent.clearSessionContext();
      llmPlanner.clearDataTransferDecisions();
      sessionContextCleared = true;
    } catch {
      failures.add('session-context');
    }

    return {
      completed: failures.size === 0,
      taskRecordsRemoved,
      diagnosticLogFilesCleared,
      auditLogCleared,
      cachedArtifactsCleared,
      sessionContextCleared,
      failures: [...failures],
    };
  };
  let activation: Promise<void> | undefined;
  const activate = (): Promise<void> => {
    if (activation) return activation;
    // Check credentials before the scheduler's immediate first tick. In the
    // packaged app, the Tauri host hydrates Keychain into the core before it
    // calls this method, so due jobs cannot silently take the rule-based path.
    activation = refreshInitialLlmStatus().then(() => {
      scheduler.start();
      log.info('runtime activated');
    });
    return activation;
  };

  // CLI/dev runtimes have their secret store synchronously available. The
  // packaged macOS host waits for its Keychain bridge before activating work.
  if (!nativeCredentialStore) void Promise.resolve().then(activate);

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info('core shutting down');
    scheduler.stop();
    agent.cancel('shutdown');
    // Release the CDP connection, never the browser itself: the user's windows
    // and tabs are theirs, and an agent that closes them on exit has overstepped.
    void browser.dispose();
    void voice.dispose();
    // The sidecar is a child process holding an open pipe. Left running it would
    // be an orphan with the ability to read the user's screen.
    void desktop.dispose();
    bus.removeAll();
    audit.close();
    logger.close();
  };

  return {
    agent,
    bus,
    config,
    registry,
    permissions,
    pathPolicy,
    secrets,
    credentialsPersistent,
    logger,
    log,
    paths,
    tasks,
    voice,
    activate,
    testLlm,
    clearLocalActivity,
    shutdown,
  };
}
