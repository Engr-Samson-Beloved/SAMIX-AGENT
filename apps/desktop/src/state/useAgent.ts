import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentEvent,
  AgentStatus,
  AppConfig,
  AppConfigPatch,
  ConfirmationRequest,
  LogEntry,
  Task,
  ToolDescriptor,
} from '@samix/shared';
import {
  createClient,
  type AgentClient,
  type ConnectionStatus,
  type PhoneDeviceSummary,
  type PhoneGatewayStatus,
  type StartAtLoginStatus,
} from '../ipc/client.js';

/**
 * Single source of UI state, fed by the agent's event stream (spec §46, §47).
 *
 * The console renders from events, not from polling. Every state change in the
 * core already publishes an event, so the UI stays live during long automation
 * without a request loop — which is what spec §76 means by keeping the
 * interface responsive while the agent works.
 *
 * Requests are only used for the initial snapshot and for user-initiated
 * actions; after that the stream keeps everything current.
 */

export interface AgentView {
  connection: ConnectionStatus;
  connectionDetail: string | undefined;
  status: AgentStatus | undefined;
  config: AppConfig | undefined;
  googleKeyConfigured: boolean | undefined;
  googleKeyPersistent: boolean | undefined;
  freeModelKeyConfigured: boolean | undefined;
  freeModelKeyPersistent: boolean | undefined;
  startAtLoginStatus: StartAtLoginStatus | undefined;
  phoneGatewayStatus: PhoneGatewayStatus | undefined;
  phoneDevices: PhoneDeviceSummary[];
  tools: ToolDescriptor[];
  task: Task | undefined;
  history: Task[];
  confirmation: ConfirmationRequest | undefined;
  logs: LogEntry[];
  transcript: TranscriptEntry[];
  voiceState: 'idle' | 'starting' | 'listening';
  voicePartial: string;
  error: string | undefined;
}

export interface TranscriptEntry {
  id: string;
  role: 'user' | 'agent';
  text: string;
  at: string;
}

const MAX_LOGS = 500;
const CREDENTIAL_OPERATION_TIMEOUT_MS = 30_000;

function withCredentialTimeout<T>(operation: Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), CREDENTIAL_OPERATION_TIMEOUT_MS);
  });
  return Promise.race([operation, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export function useAgent() {
  const clientRef = useRef<AgentClient | undefined>(undefined);
  const [connection, setConnection] = useState<ConnectionStatus>('connecting');
  const [connectionDetail, setConnectionDetail] = useState<string | undefined>();
  const [status, setStatus] = useState<AgentStatus>();
  const [config, setConfig] = useState<AppConfig>();
  const [googleKeyConfigured, setGoogleKeyConfigured] = useState<boolean>();
  const [googleKeyPersistent, setGoogleKeyPersistent] = useState<boolean>();
  const [freeModelKeyConfigured, setFreeModelKeyConfigured] = useState<boolean>();
  const [freeModelKeyPersistent, setFreeModelKeyPersistent] = useState<boolean>();
  const [startAtLoginStatus, setStartAtLoginStatus] = useState<StartAtLoginStatus>();
  const [phoneGatewayStatus, setPhoneGatewayStatus] = useState<PhoneGatewayStatus>();
  const [phoneDevices, setPhoneDevices] = useState<PhoneDeviceSummary[]>([]);
  const [tools, setTools] = useState<ToolDescriptor[]>([]);
  const [task, setTask] = useState<Task>();
  const [history, setHistory] = useState<Task[]>([]);
  const [confirmation, setConfirmation] = useState<ConfirmationRequest>();
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const [voiceState, setVoiceState] = useState<AgentView['voiceState']>('idle');
  const [voicePartial, setVoicePartial] = useState('');
  const [error, setError] = useState<string>();

  const say = useCallback((role: TranscriptEntry['role'], text: string) => {
    setTranscript((prior) => [
      ...prior.slice(-49),
      {
        id: `${role}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        role,
        text,
        at: new Date().toISOString(),
      },
    ]);
  }, []);

  // --- connect ------------------------------------------------------------
  useEffect(() => {
    let disposed = false;
    const disposers: Array<() => void> = [];

    void (async () => {
      try {
        const client = await createClient();
        if (disposed) return;
        clientRef.current = client;

        disposers.push(
          client.onStatus((next, detail) => {
            setConnection(next);
            setConnectionDetail(detail);
          }),
        );

        disposers.push(client.onEvent((event) => applyEvent(event)));

        // Keychain and scheduler calls are optional startup work. They must not
        // hold the console behind macOS credential prompts or a due scheduled
        // task. First prove the core responds, then expose its current state.
        const [currentConfig, toolList] = await Promise.race([
          Promise.all([client.request('config.get', {}), client.request('tools.list', {})]),
          new Promise<never>((_, reject) =>
            setTimeout(
              () =>
                reject(
                  new Error(
                    'The agent core did not answer its initial configuration request in 10 seconds.',
                  ),
                ),
              10000,
            ),
          ),
        ]);
        const [snapshot, recent, tail] = await Promise.race([
          Promise.all([
            client.request('status.get', {}),
            client.request('task.history', { limit: 20 }),
            client.request('logs.tail', { limit: 200 }),
          ]),
          new Promise<never>((_, reject) =>
            setTimeout(
              () =>
                reject(
                  new Error(
                    'The agent core responded, but did not finish loading its status in 10 seconds.',
                  ),
                ),
              10000,
            ),
          ),
        ]);
        if (disposed) return;

        setStatus(snapshot);
        setConfig(currentConfig);
        setTools(toolList);
        setHistory(recent);
        setLogs(tail);
        setConfirmation(snapshot.pendingConfirmation);
        setTask(snapshot.currentTask);
        setConnection('ready');

        // This reads only the local pairing record. The HTTP gateway remains
        // stopped unless the user enables it in Settings.
        void client
          .request('phone.gateway.status', {})
          .then((next) => {
            if (!disposed) setPhoneGatewayStatus(next);
          })
          .catch((cause: unknown) => {
            if (!disposed) setError(`Phone gateway status unavailable: ${String(cause)}`);
          });
        void client
          .request('phone.devices.list', {})
          .then((devices) => {
            if (!disposed) setPhoneDevices(devices);
          })
          .catch(() => undefined);

        // Do not read Keychain items during launch. macOS may ask to unlock the
        // login keychain, and the user should see that request only after an
        // explicit provider test in Settings. Local tasks and schedules can
        // still run through deterministic planning without a loaded API key.
        void client.request('runtime.activate', {}).catch((cause: unknown) => {
          if (!disposed) {
            setError(
              `SAMIX is connected, but scheduled actions could not start: ${cause instanceof Error ? cause.message : String(cause)}`,
            );
          }
        });

        // This optional macOS ServiceManagement query must never hold the
        // console, task controls, or the agent core behind Login Items. It is
        // fetched after the initial snapshot and only affects Settings.
        void client
          .getStartAtLoginStatus()
          .then((loginStatus) => {
            if (!disposed) setStartAtLoginStatus(loginStatus);
          })
          .catch((cause: unknown) => {
            if (!disposed) {
              setError(
                `SAMIX could not read its Login Items status: ${cause instanceof Error ? cause.message : String(cause)}`,
              );
            }
          });
      } catch (cause) {
        if (disposed) return;
        setConnection('failed');
        setConnectionDetail(cause instanceof Error ? cause.message : String(cause));
      }
    })();

    function refreshStatus(): void {
      const client = clientRef.current;
      if (!client) return;
      void client
        .request('status.get', {})
        .then((next) => {
          if (!disposed) setStatus(next);
        })
        .catch(() => undefined);
    }

    function applyEvent(event: AgentEvent): void {
      switch (event.type) {
        case 'agent.pause.changed':
          setStatus((prior) => (prior ? { ...prior, stopped: event.stopped } : prior));
          break;
        case 'agent.started':
          setStatus(event.status);
          break;
        case 'agent.state.changed':
          setStatus((prior) => (prior ? { ...prior, state: event.to } : prior));
          break;
        case 'agent.subsystem.changed':
          setStatus((prior) =>
            prior
              ? {
                  ...prior,
                  subsystems: prior.subsystems.map((s) =>
                    s.name === event.name
                      ? { ...s, status: event.status, detail: event.detail }
                      : s,
                  ),
                }
              : prior,
          );
          break;
        case 'task.created':
          setTask(event.task);
          say('user', event.task.instruction);
          break;
        case 'task.updated':
          setTask(event.task.finishedAt ? undefined : event.task);
          break;
        case 'task.completed':
          say('agent', event.summary);
          setTask(undefined);
          setConfirmation(undefined);
          refreshStatus();
          void refreshHistory();
          break;
        case 'task.failed':
          say('agent', event.summary);
          setTask(undefined);
          setConfirmation(undefined);
          refreshStatus();
          void refreshHistory();
          break;
        case 'task.cancelled':
          say('agent', `Stopped: ${event.reason}`);
          setTask(undefined);
          setConfirmation(undefined);
          refreshStatus();
          void refreshHistory();
          break;
        case 'confirmation.required':
          setConfirmation(event.request);
          break;
        case 'confirmation.resolved':
          setConfirmation(undefined);
          break;
        case 'agent.transcription.completed':
          setVoiceState('idle');
          setVoicePartial('');
          if (event.text.trim() !== '') say('user', event.text);
          break;
        case 'agent.listening':
        case 'agent.transcription.started':
          setVoiceState('listening');
          setVoicePartial('');
          break;
        case 'agent.transcription.partial':
          setVoicePartial(event.text);
          break;
        case 'agent.transcription.cancelled':
          setVoiceState('idle');
          setVoicePartial('');
          break;
        case 'agent.transcription.failed':
          setVoiceState('idle');
          setVoicePartial('');
          setError(event.message);
          break;
        case 'log':
          setLogs((prior) => [...prior.slice(-(MAX_LOGS - 1)), event.entry]);
          break;
        case 'config.changed':
          void refreshConfig();
          break;
        case 'agent.error':
          setError(event.error.message);
          break;
        default:
          break;
      }
    }

    async function refreshHistory(): Promise<void> {
      const client = clientRef.current;
      if (!client) return;
      try {
        setHistory(await client.request('task.history', { limit: 20 }));
      } catch {
        // Non-fatal: the timeline is a convenience, not correctness.
      }
    }

    async function refreshConfig(): Promise<void> {
      const client = clientRef.current;
      if (!client) return;
      try {
        setConfig(await client.request('config.get', {}));
      } catch {
        // Non-fatal.
      }
    }

    return () => {
      disposed = true;
      for (const dispose of disposers) dispose();
    };
  }, [say]);

  // --- actions ------------------------------------------------------------

  const withClient = useCallback(
    async <T>(action: (client: AgentClient) => Promise<T>): Promise<T | undefined> => {
      const client = clientRef.current;
      if (!client) {
        setError('The agent core is not connected.');
        return undefined;
      }
      try {
        setError(undefined);
        return await action(client);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
        return undefined;
      }
    },
    [],
  );

  const selectedLlmProvider = config?.llm.provider;
  const actions = useMemo(
    () => ({
      submit: (instruction: string) =>
        withClient((client) => client.request('task.submit', { instruction, source: 'text' })),

      startVoice: async () => {
        setVoiceState('starting');
        setVoicePartial('');
        const result = await withClient((client) => client.request('voice.start', {}));
        if (!result) setVoiceState('idle');
        return result;
      },

      stopVoice: async () => {
        const result = await withClient((client) => client.request('voice.stop', {}));
        setVoiceState('idle');
        setVoicePartial('');
        return result;
      },

      cancelVoice: async () => {
        const result = await withClient((client) => client.request('voice.cancel', {}));
        setVoiceState('idle');
        setVoicePartial('');
        return result;
      },

      cancel: () =>
        withClient((client) => client.request('task.cancel', { reason: 'user requested' })),

      resumeTask: (taskId: string) =>
        withClient((client) => client.request('task.resume', { taskId })),

      clearHistory: () =>
        withClient(async (client) => {
          const result = await client.request('task.history.clear', {});
          setHistory(await client.request('task.history', { limit: 20 }));
          return result.cleared;
        }),

      clearLocalActivity: () =>
        withClient(async (client) => {
          const result = await client.request('privacy.activity.clear', {});
          setHistory(await client.request('task.history', { limit: 20 }));
          setLogs(await client.request('logs.tail', { limit: 200 }));
          setTranscript([]);
          setVoiceState('idle');
          setVoicePartial('');
          setStatus(await client.request('status.get', {}));
          if (!result.completed) {
            setError(`Some local data could not be cleared: ${result.failures.join(', ')}.`);
          }
          return result;
        }),

      emergencyStop: () => withClient((client) => client.request('agent.emergencyStop', {})),
      resume: () =>
        withClient(async (client) => setStatus(await client.request('agent.resume', {}))),

      respond: (id: string, approved: boolean, approveRemainingInTask = false) =>
        withClient((client) =>
          client.request('confirmation.respond', { id, approved, approveRemainingInTask }),
        ),

      setMode: (mode: AgentStatus['mode']) =>
        withClient(async (client) => {
          const next = await client.request('agent.mode.set', { mode });
          setStatus(next);
          setConfig(await client.request('config.get', {}));
          setTools(await client.request('tools.list', {}));
          return next;
        }),

      updateConfig: (patch: AppConfigPatch) =>
        withClient(async (client) => {
          const next = await client.request('config.update', patch);
          setConfig(next);
          return next;
        }),

      setStartAtLogin: (enabled: boolean) =>
        withClient(async (client) => {
          const loginStatus = await client.setStartAtLogin(enabled);
          if (!loginStatus.supported) {
            throw new Error(
              'Start at login is available in the packaged Mac app on macOS 13 or newer.',
            );
          }
          const next = await client.request('config.update', { ui: { startWithWindows: enabled } });
          setConfig(next);
          setStartAtLoginStatus(loginStatus);
          return loginStatus;
        }),

      openLoginItemsSettings: () =>
        withClient(async (client) => {
          await client.openLoginItemsSettings();
        }),

      openAccessibilitySettings: () =>
        withClient(async (client) => {
          await client.openAccessibilitySettings();
        }),

      refreshPhoneGateway: () =>
        withClient(async (client) => {
          const [next, devices] = await Promise.all([
            client.request('phone.gateway.status', {}),
            client.request('phone.devices.list', {}),
          ]);
          setPhoneGatewayStatus(next);
          setPhoneDevices(devices);
          return next;
        }),

      startPhoneGateway: () =>
        withClient(async (client) => {
          const next = await client.request('phone.gateway.start', {});
          setPhoneGatewayStatus(next);
          return next;
        }),

      stopPhoneGateway: () =>
        withClient(async (client) => {
          const next = await client.request('phone.gateway.stop', {});
          setPhoneGatewayStatus(next);
          return next;
        }),

      beginPhonePairing: () => withClient((client) => client.request('phone.pair.begin', {})),

      revokePhoneDevice: (deviceId: string) =>
        withClient(async (client) => {
          const result = await client.request('phone.device.revoke', { deviceId });
          setPhoneDevices(await client.request('phone.devices.list', {}));
          setPhoneGatewayStatus(await client.request('phone.gateway.status', {}));
          return result.revoked;
        }),

      resetConfig: () =>
        withClient(async (client) => {
          const next = await client.request('config.reset', {});
          setConfig(next);
          return next;
        }),

      testProvider: () =>
        withClient(async (client) => {
          // This is the only automatic-read path for saved keys. It is tied to
          // the explicit Test connection button and reads only the provider
          // currently selected in Settings.
          if (selectedLlmProvider === 'google') {
            const keyStatus = await client.getGoogleKeyStatus();
            setGoogleKeyConfigured(keyStatus.configured);
            setGoogleKeyPersistent(keyStatus.persistent);
          } else if (selectedLlmProvider === 'freemodel') {
            const sessionKeyIsLoaded = freeModelKeyConfigured && freeModelKeyPersistent === false;
            if (!sessionKeyIsLoaded) {
              const keyStatus = await withCredentialTimeout(
                client.getFreeModelKeyStatus(),
                'macOS Keychain did not respond. Cancel its prompt or use the key for this session.',
              );
              setFreeModelKeyConfigured(keyStatus.configured);
              setFreeModelKeyPersistent(keyStatus.persistent);
            }
          }
          return client.request('llm.test', {});
        }),

      setGoogleKey: async (value: string) => {
        const keyStatus = await withClient(async (client) => {
          await client.setGoogleKey(value);
          return client.transport === 'tauri'
            ? { configured: true, persistent: true }
            : client.getGoogleKeyStatus();
        });
        if (!keyStatus) return false;
        setGoogleKeyConfigured(keyStatus.configured);
        setGoogleKeyPersistent(keyStatus.persistent);
        return true;
      },

      deleteGoogleKey: async () => {
        const keyStatus = await withClient(async (client) => {
          await client.deleteGoogleKey();
          return client.transport === 'tauri'
            ? { configured: false, persistent: true }
            : client.getGoogleKeyStatus();
        });
        if (!keyStatus) return false;
        setGoogleKeyConfigured(keyStatus.configured);
        setGoogleKeyPersistent(keyStatus.persistent);
        return true;
      },

      setFreeModelKey: async (value: string) => {
        const keyStatus = await withClient(async (client) => {
          await withCredentialTimeout(
            client.setFreeModelKey(value),
            'macOS Keychain did not finish saving. Cancel its prompt or use the key for this session.',
          );
          return client.transport === 'tauri'
            ? { configured: true, persistent: true }
            : await client.getFreeModelKeyStatus();
        });
        if (!keyStatus) return false;
        setFreeModelKeyConfigured(keyStatus.configured);
        setFreeModelKeyPersistent(keyStatus.persistent);
        return true;
      },

      setFreeModelKeyForSession: async (value: string) => {
        const keyStatus = await withClient((client) =>
          client.request('secrets.freemodel.session.set', { value }),
        );
        if (!keyStatus) return false;
        setFreeModelKeyConfigured(keyStatus.configured);
        setFreeModelKeyPersistent(false);
        return true;
      },

      clearFreeModelKeyForSession: async () => {
        const keyStatus = await withClient((client) =>
          client.request('secrets.freemodel.session.delete', {}),
        );
        if (!keyStatus) return false;
        setFreeModelKeyConfigured(false);
        setFreeModelKeyPersistent(false);
        return true;
      },

      deleteFreeModelKey: async () => {
        const keyStatus = await withClient(async (client) => {
          await client.deleteFreeModelKey();
          return client.transport === 'tauri'
            ? { configured: false, persistent: true }
            : client.getFreeModelKeyStatus();
        });
        if (!keyStatus) return false;
        setFreeModelKeyConfigured(keyStatus.configured);
        setFreeModelKeyPersistent(keyStatus.persistent);
        return true;
      },
    }),
    [freeModelKeyConfigured, freeModelKeyPersistent, selectedLlmProvider, withClient],
  );

  const view: AgentView = {
    connection,
    connectionDetail,
    status,
    config,
    googleKeyConfigured,
    googleKeyPersistent,
    freeModelKeyConfigured,
    freeModelKeyPersistent,
    startAtLoginStatus,
    phoneGatewayStatus,
    phoneDevices,
    tools,
    task,
    history,
    confirmation,
    logs,
    transcript,
    voiceState,
    voicePartial,
    error,
  };

  return { ...view, actions };
}
