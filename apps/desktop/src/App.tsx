import { useEffect, useState, type FormEvent } from 'react';
import type { AgentMode } from '@samix/shared';
import { useAgent } from './state/useAgent.js';
import { ActivityPane } from './components/ActivityPane.js';
import { ConfirmationPrompt } from './components/ConfirmationPrompt.js';
import { LogsPane } from './components/LogsPane.js';
import { SettingsPane } from './components/SettingsPane.js';
import { StatusOrb } from './components/StatusOrb.js';
import { TaskTimeline } from './components/TaskTimeline.js';
import { ToolsPane } from './components/ToolsPane.js';
import { Transcript } from './components/Transcript.js';

/**
 * The agent console (spec §36).
 *
 * Explicitly not a chat application. The layout is: what the agent IS doing
 * (status), what it was ASKED (transcript), and what it is ACTUALLY DOING
 * (timeline of verified steps). Chat UIs bury the second two, and those are the
 * parts that make an operator trustworthy.
 */

type Pane = 'console' | 'activity' | 'tools' | 'settings' | 'logs';

export function App(): React.JSX.Element {
  const agent = useAgent();
  const [pane, setPane] = useState<Pane>('console');
  const [draft, setDraft] = useState('');
  const [opened, setOpened] = useState(false);
  const [voiceStopping, setVoiceStopping] = useState(false);
  const expanded =
    opened ||
    Boolean(agent.confirmation || agent.task) ||
    agent.connection === 'failed' ||
    agent.connection === 'stopped';
  useEffect(() => {
    if (!('__TAURI_INTERNALS__' in window)) return;
    void import('@tauri-apps/api/window')
      .then(async ({ currentMonitor, getCurrentWindow, LogicalSize, PhysicalPosition }) => {
        const nativeWindow = getCurrentWindow();
        const monitor = await currentMonitor();
        const scale = monitor?.scaleFactor ?? (await nativeWindow.scaleFactor());
        const area = monitor?.workArea;
        const width = expanded ? 448 : 124;
        const maxHeight = area ? Math.max(196, area.size.height / scale - 24) : 700;
        const height = expanded ? Math.min(700, maxHeight) : 228;

        await nativeWindow.setSize(new LogicalSize(width, height));
        if (area) {
          const x =
            area.position.x + area.size.width - Math.round(width * scale) - Math.round(12 * scale);
          const y =
            area.position.y +
            Math.max(Math.round(12 * scale), Math.round((area.size.height - height * scale) / 2));
          await nativeWindow.setPosition(new PhysicalPosition(x, y));
        }
      })
      .catch(() => {});
  }, [expanded]);

  // The tray menu asks the window to jump to a pane.
  useEffect(() => {
    if (!('__TAURI_INTERNALS__' in window)) return;
    let dispose: (() => void) | undefined;
    void import('@tauri-apps/api/event').then(({ listen }) =>
      listen<string>('samix://navigate', ({ payload }) => {
        if (payload === 'settings' || payload === 'logs') {
          setOpened(true);
          setPane(payload);
        }
      }).then((unlisten) => {
        dispose = unlisten;
      }),
    );
    return () => dispose?.();
  }, []);

  const busy =
    agent.task !== undefined || Boolean(agent.status?.stopped) || agent.connection !== 'ready';

  function onSubmit(event: FormEvent): void {
    event.preventDefault();
    const instruction = draft.trim();
    if (instruction === '' || busy) return;
    setDraft('');
    void agent.actions.submit(instruction);
  }

  async function toggleVoice(): Promise<void> {
    if (agent.voiceState === 'listening') {
      setVoiceStopping(true);
      try {
        const result = await agent.actions.stopVoice();
        const recognized = result?.text.trim();
        if (recognized) {
          setDraft((prior) => (prior.trim() === '' ? recognized : `${prior.trim()} ${recognized}`));
        }
      } finally {
        setVoiceStopping(false);
      }
      return;
    }
    if (agent.voiceState === 'starting') return;
    await agent.actions.startVoice();
  }

  async function cancelVoice(): Promise<void> {
    await agent.actions.cancelVoice();
  }

  const voiceSubsystem = agent.status?.subsystems.find((subsystem) => subsystem.name === 'voice');
  const voiceMuted = agent.config?.voice.microphoneDisabled || !agent.config?.voice.enabled;

  if (agent.connection === 'connecting') {
    return (
      <main className="app app--centred">
        <StatusOrb state="idle" label="Starting SAMIX" />
        <p className="muted detail">Connecting to the agent…</p>
      </main>
    );
  }

  if (agent.connection === 'failed' || agent.connection === 'stopped') {
    return (
      <main className="app app--centred">
        <StatusOrb state="failed" label="The agent core is unavailable" />
        <p className="muted detail">{agent.connectionDetail ?? 'Unknown error.'}</p>
        <button className="button" onClick={() => window.location.reload()}>
          Reconnect
        </button>
      </main>
    );
  }

  if (!expanded)
    return (
      <main className="app app--centred launch" data-tauri-drag-region>
        <div className="launch__mist" aria-hidden="true">
          <span className="launch__cloud launch__cloud--one" />
          <span className="launch__cloud launch__cloud--two" />
          <span className="launch__cloud launch__cloud--three" />
        </div>
        <button
          className="launch__flame"
          aria-label="Open SAMIX"
          onClick={() => {
            setPane('console');
            setOpened(true);
          }}
        >
          <StatusOrb state={agent.status?.state ?? 'idle'} label="SAMIX" />
        </button>
        <span className="launch__prompt">
          {agent.status?.stopped ? 'Paused · tap to resume' : 'Tap to ask'}
        </span>
      </main>
    );

  return (
    <main className="app">
      <header className="titlebar">
        <span className="titlebar__name">
          <span className="titlebar__mark" aria-hidden="true">
            ◆
          </span>{' '}
          SAMIX
        </span>
        <button
          className="button button--ghost"
          disabled={Boolean(agent.task || agent.confirmation)}
          onClick={() => setOpened(false)}
        >
          Minimize to mist
        </button>
        <ModeBadge
          mode={agent.status?.mode ?? 'controlled'}
          onChange={agent.actions.setMode}
          busy={busy}
          disabledReason={
            agent.status?.stopped
              ? 'Resume SAMIX before changing agent mode'
              : agent.task
                ? 'Cannot change mode while a task is running'
                : agent.connection !== 'ready'
                  ? 'Connect to SAMIX before changing agent mode'
                  : 'Agent mode'
          }
        />
      </header>

      <nav className="tabs" role="tablist">
        {(['console', 'activity', 'tools', 'settings', 'logs'] as const).map((id) => (
          <button
            key={id}
            role="tab"
            aria-selected={pane === id}
            className={pane === id ? 'tab tab--active' : 'tab'}
            onClick={() => setPane(id)}
          >
            {id}
          </button>
        ))}
      </nav>

      {agent.error && (
        <div className="banner banner--error" role="alert">
          {agent.error}
        </div>
      )}

      {agent.status?.stopped && (
        <div className="banner" role="status">
          Automation paused.{' '}
          <button className="button" onClick={() => void agent.actions.resume()}>
            Resume
          </button>
        </div>
      )}

      {pane === 'console' && (
        <section className="pane">
          <StatusOrb
            state={agent.status?.state ?? 'idle'}
            label={describeState(agent.status?.state ?? 'idle')}
          />

          {agent.status?.lastTarget && (
            <div className="target-context" aria-label="Remembered desktop target">
              <span className="target-context__label">Last confirmed target</span>
              <strong className="target-context__app">
                {agent.status.lastTarget.app ?? 'Desktop window'}
              </strong>
              <span className="target-context__state">
                {agent.status.lastTarget.windowVerified
                  ? 'Window verified this session'
                  : 'Window not verified'}
              </span>
              <p className="target-context__note">
                SAMIX takes a fresh control snapshot before UI actions.
              </p>
            </div>
          )}

          {agent.confirmation && (
            <ConfirmationPrompt
              request={agent.confirmation}
              onRespond={(approved, all) =>
                void agent.actions.respond(agent.confirmation!.id, approved, all)
              }
            />
          )}

          <Transcript entries={agent.transcript} />

          {agent.task && <TaskTimeline task={agent.task} />}

          <form className="composer" onSubmit={onSubmit}>
            <button
              className={`composer__voice${agent.voiceState === 'listening' ? ' composer__voice--listening' : ''}`}
              type="button"
              disabled={
                busy ||
                voiceStopping ||
                agent.voiceState === 'starting' ||
                voiceMuted ||
                voiceSubsystem?.status !== 'ready'
              }
              title={
                voiceMuted
                  ? 'Microphone access is disabled in Settings'
                  : voiceSubsystem?.status !== 'ready'
                    ? (voiceSubsystem?.detail ?? 'Local voice capture is unavailable')
                    : agent.voiceState === 'listening'
                      ? 'Stop and use the on-device transcript'
                      : 'Start local push-to-talk'
              }
              aria-label={
                agent.voiceState === 'listening' ? 'Stop voice capture' : 'Start voice capture'
              }
              aria-pressed={agent.voiceState === 'listening'}
              onClick={() => void toggleVoice()}
            >
              {agent.voiceState === 'listening' ? '■' : '◉'}
            </button>
            {agent.voiceState !== 'idle' && (
              <button
                className="composer__voice-cancel"
                type="button"
                disabled={voiceStopping}
                onClick={() => void cancelVoice()}
                aria-label="Cancel voice capture and discard transcript"
                title="Cancel and discard this transcript"
              >
                ×
              </button>
            )}
            <input
              className="composer__input"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder={busy ? 'Working…' : 'Ask a question or give SAMIX an action…'}
              disabled={
                busy ||
                voiceStopping ||
                agent.voiceState === 'listening' ||
                agent.voiceState === 'starting'
              }
              aria-label="Instruction"
            />
            <button
              className="button"
              type="submit"
              disabled={busy || voiceStopping || agent.voiceState !== 'idle' || draft.trim() === ''}
            >
              Send
            </button>
          </form>

          {(agent.voiceState === 'starting' || agent.voiceState === 'listening') && (
            <p className="voice-preview" role="status" aria-live="polite">
              {agent.voiceState === 'starting'
                ? 'Starting local voice capture…'
                : agent.voicePartial || 'Listening on this Mac. Press ■ to finish or × to discard.'}
            </p>
          )}

          {!busy && draft === '' && (
            <div className="suggestions" aria-label="Example instructions">
              <button type="button" onClick={() => setDraft('Open Calculator')}>
                Open Calculator
              </button>
              <button type="button" onClick={() => setPane('activity')}>
                Pending actions
              </button>
              <button
                type="button"
                onClick={() => setDraft('Every weekday at 8:30 AM, open Calendar')}
              >
                Schedule an action
              </button>
            </div>
          )}

          <div className="controls">
            <button
              className="button button--danger"
              onClick={() => void agent.actions.emergencyStop()}
              title="Emergency stop (Ctrl+Shift+Space)"
            >
              Stop
            </button>
            {agent.task && (
              <button className="button button--ghost" onClick={() => void agent.actions.cancel()}>
                Cancel task
              </button>
            )}
          </div>
        </section>
      )}

      {pane === 'activity' && (
        <ActivityPane
          current={agent.task}
          confirmation={agent.confirmation}
          history={agent.history}
          onClearHistory={() => void agent.actions.clearHistory()}
          onResumeTask={(taskId) => void agent.actions.resumeTask(taskId)}
        />
      )}

      {pane === 'tools' && (
        <ToolsPane tools={agent.tools} subsystems={agent.status?.subsystems ?? []} />
      )}

      {pane === 'settings' && agent.config && (
        <SettingsPane
          config={agent.config}
          googleKeyConfigured={agent.googleKeyConfigured}
          googleKeyPersistent={agent.googleKeyPersistent}
          freeModelKeyConfigured={agent.freeModelKeyConfigured}
          freeModelKeyPersistent={agent.freeModelKeyPersistent}
          startAtLoginStatus={agent.startAtLoginStatus}
          phoneGatewayStatus={agent.phoneGatewayStatus}
          phoneDevices={agent.phoneDevices}
          taskActive={agent.task !== undefined}
          onSetGoogleKey={agent.actions.setGoogleKey}
          onDeleteGoogleKey={agent.actions.deleteGoogleKey}
          onSetFreeModelKey={agent.actions.setFreeModelKey}
          onDeleteFreeModelKey={agent.actions.deleteFreeModelKey}
          onSetFreeModelKeyForSession={agent.actions.setFreeModelKeyForSession}
          onClearFreeModelKeyForSession={agent.actions.clearFreeModelKeyForSession}
          onTestProvider={agent.actions.testProvider}
          onSetStartAtLogin={agent.actions.setStartAtLogin}
          onOpenLoginItemsSettings={agent.actions.openLoginItemsSettings}
          onOpenAccessibilitySettings={agent.actions.openAccessibilitySettings}
          onRefreshPhoneGateway={agent.actions.refreshPhoneGateway}
          onStartPhoneGateway={agent.actions.startPhoneGateway}
          onStopPhoneGateway={agent.actions.stopPhoneGateway}
          onBeginPhonePairing={agent.actions.beginPhonePairing}
          onRevokePhoneDevice={agent.actions.revokePhoneDevice}
          onClearLocalActivity={agent.actions.clearLocalActivity}
          onUpdate={agent.actions.updateConfig}
          onReset={agent.actions.resetConfig}
          busy={busy}
        />
      )}

      {pane === 'logs' && <LogsPane entries={agent.logs} />}

      <footer className="statusbar">
        <span>{agent.status?.version ? `v${agent.status.version}` : ''}</span>
        <span className={agent.connection === 'ready' ? 'ok' : 'warn'}>{agent.connection}</span>
      </footer>
    </main>
  );
}

function ModeBadge({
  mode,
  onChange,
  busy,
  disabledReason,
}: {
  mode: AgentMode;
  onChange: (mode: AgentMode) => void;
  busy: boolean;
  disabledReason: string;
}): React.JSX.Element {
  return (
    <label className="mode">
      <span className="visually-hidden">Agent mode</span>
      <select
        className={`mode__select mode__select--${mode}`}
        value={mode}
        disabled={busy}
        onChange={(event) => onChange(event.target.value as AgentMode)}
        // Spec §55: mode changes the permission policy, so it must not change
        // underneath a running task.
        title={disabledReason}
      >
        <option value="safe">SAFE</option>
        <option value="controlled">CONTROLLED</option>
        <option value="autonomous">AUTONOMOUS</option>
        <option value="developer">DEVELOPER</option>
      </select>
    </label>
  );
}

function describeState(state: string): string {
  switch (state) {
    case 'listening':
      return 'Listening';
    case 'transcribing':
      return 'Transcribing';
    case 'understanding':
    case 'planning':
      return 'Thinking';
    case 'executing':
    case 'observing':
      return 'Working';
    case 'verifying':
      return 'Verifying';
    case 'recovering':
      return 'Recovering';
    case 'awaiting_confirmation':
      return 'Waiting for you';
    case 'failed':
      return 'Failed';
    default:
      return 'Ready';
  }
}
