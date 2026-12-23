import { useState } from 'react';
import type { AppConfig, AppConfigPatch, LlmTestResult, LogLevel, ResultOf } from '@samix/shared';
import type {
  PhoneDeviceSummary,
  PhoneGatewayStatus,
  PhonePairingCode,
  StartAtLoginStatus,
} from '../ipc/client.js';

/**
 * Settings (spec §84).
 *
 * Expose settings that are connected to runtime behaviour. Credentials are
 * written through the native credential store and never echoed back to the UI.
 */
export function SettingsPane({
  config,
  googleKeyConfigured,
  googleKeyPersistent,
  freeModelKeyConfigured,
  freeModelKeyPersistent,
  startAtLoginStatus,
  phoneGatewayStatus,
  phoneDevices,
  taskActive,
  onSetGoogleKey,
  onDeleteGoogleKey,
  onSetFreeModelKey,
  onDeleteFreeModelKey,
  onSetFreeModelKeyForSession,
  onClearFreeModelKeyForSession,
  onTestProvider,
  onSetStartAtLogin,
  onOpenLoginItemsSettings,
  onOpenAccessibilitySettings,
  onRefreshPhoneGateway,
  onStartPhoneGateway,
  onStopPhoneGateway,
  onBeginPhonePairing,
  onRevokePhoneDevice,
  onClearLocalActivity,
  onUpdate,
  onReset,
  busy,
}: {
  config: AppConfig;
  googleKeyConfigured: boolean | undefined;
  googleKeyPersistent: boolean | undefined;
  freeModelKeyConfigured: boolean | undefined;
  freeModelKeyPersistent: boolean | undefined;
  startAtLoginStatus: StartAtLoginStatus | undefined;
  phoneGatewayStatus: PhoneGatewayStatus | undefined;
  phoneDevices: PhoneDeviceSummary[];
  taskActive: boolean;
  onSetGoogleKey: (value: string) => Promise<boolean>;
  onDeleteGoogleKey: () => Promise<boolean>;
  onSetFreeModelKey: (value: string) => Promise<boolean>;
  onDeleteFreeModelKey: () => Promise<boolean>;
  onSetFreeModelKeyForSession: (value: string) => Promise<boolean>;
  onClearFreeModelKeyForSession: () => Promise<boolean>;
  onTestProvider: () => Promise<LlmTestResult | undefined>;
  onSetStartAtLogin: (enabled: boolean) => Promise<StartAtLoginStatus | undefined>;
  onOpenLoginItemsSettings: () => Promise<void | undefined>;
  onOpenAccessibilitySettings: () => Promise<void | undefined>;
  onRefreshPhoneGateway: () => Promise<PhoneGatewayStatus | undefined>;
  onStartPhoneGateway: () => Promise<PhoneGatewayStatus | undefined>;
  onStopPhoneGateway: () => Promise<PhoneGatewayStatus | undefined>;
  onBeginPhonePairing: () => Promise<PhonePairingCode | undefined>;
  onRevokePhoneDevice: (deviceId: string) => Promise<boolean | undefined>;
  onClearLocalActivity: () => Promise<ResultOf<'privacy.activity.clear'> | undefined>;
  onUpdate: (patch: AppConfigPatch) => void;
  onReset: () => void;
  busy: boolean;
}): React.JSX.Element {
  const [googleKey, setGoogleKey] = useState('');
  const [freeModelKey, setFreeModelKey] = useState('');
  const [keyBusy, setKeyBusy] = useState(false);
  const [freeModelKeyBusy, setFreeModelKeyBusy] = useState(false);
  const [providerTestBusy, setProviderTestBusy] = useState(false);
  const [startAtLoginBusy, setStartAtLoginBusy] = useState(false);
  const [phoneBusy, setPhoneBusy] = useState(false);
  const [purgeBusy, setPurgeBusy] = useState(false);
  const [phonePairingCode, setPhonePairingCode] = useState<PhonePairingCode>();
  const [providerTestResult, setProviderTestResult] = useState<LlmTestResult>();
  const [purgeMessage, setPurgeMessage] = useState<string>();
  const keyStatus =
    googleKeyConfigured === undefined
      ? 'Saved key has not been checked. Test connection loads it only when requested.'
      : googleKeyConfigured
        ? googleKeyPersistent
          ? 'API key saved in the system credential store. Provider quota is checked when used.'
          : 'API key is available for this session only. Provider quota is checked when used.'
        : 'No API key saved. Rule based planning remains available.';
  const freeModelKeyStatus =
    freeModelKeyConfigured === undefined
      ? 'Saved key has not been checked. Test connection loads it only when requested.'
      : freeModelKeyConfigured
        ? freeModelKeyPersistent
          ? 'API key saved in the system credential store. Provider quota is checked when used.'
          : 'API key is available for this session only. Provider quota is checked when used.'
        : 'No FreeModel key saved. SAMIX will use its deterministic planner.';

  async function saveGoogleKey(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (!googleKey.trim() || keyBusy) return;
    setKeyBusy(true);
    setProviderTestResult(undefined);
    try {
      if (await onSetGoogleKey(googleKey.trim())) setGoogleKey('');
    } finally {
      setKeyBusy(false);
    }
  }

  async function removeGoogleKey(): Promise<void> {
    if (keyBusy) return;
    setKeyBusy(true);
    setProviderTestResult(undefined);
    try {
      if (await onDeleteGoogleKey()) setGoogleKey('');
    } finally {
      setKeyBusy(false);
    }
  }

  async function saveFreeModelKeyToKeychain(): Promise<void> {
    if (!freeModelKey.trim() || freeModelKeyBusy) return;
    setFreeModelKeyBusy(true);
    setProviderTestResult(undefined);
    try {
      if (await onSetFreeModelKey(freeModelKey.trim())) setFreeModelKey('');
    } finally {
      setFreeModelKeyBusy(false);
    }
  }

  async function removeFreeModelKey(): Promise<void> {
    if (freeModelKeyBusy) return;
    setFreeModelKeyBusy(true);
    setProviderTestResult(undefined);
    try {
      if (await onDeleteFreeModelKey()) setFreeModelKey('');
    } finally {
      setFreeModelKeyBusy(false);
    }
  }

  async function useFreeModelKeyForSession(): Promise<void> {
    if (!freeModelKey.trim() || freeModelKeyBusy) return;
    setFreeModelKeyBusy(true);
    setProviderTestResult(undefined);
    try {
      if (await onSetFreeModelKeyForSession(freeModelKey.trim())) setFreeModelKey('');
    } finally {
      setFreeModelKeyBusy(false);
    }
  }

  async function clearFreeModelKeyForSession(): Promise<void> {
    if (freeModelKeyBusy) return;
    setFreeModelKeyBusy(true);
    setProviderTestResult(undefined);
    try {
      if (await onClearFreeModelKeyForSession()) setFreeModelKey('');
    } finally {
      setFreeModelKeyBusy(false);
    }
  }

  function selectProvider(provider: 'google' | 'freemodel'): void {
    if (provider === config.llm.provider) return;
    setProviderTestResult(undefined);
    onUpdate({
      llm:
        provider === 'freemodel'
          ? {
              provider,
              plannerModel: 'gpt-6.2-astra',
              fastModel: 'glm-5.3-flash',
              visionModel: 'gpt-6.2-astra',
            }
          : {
              provider,
              plannerModel: 'gemini-3.6-flash',
              fastModel: 'gemini-3.5-flash-lite',
              visionModel: 'gemini-3.6-flash',
            },
    });
  }

  async function testProvider(): Promise<void> {
    if (providerTestBusy) return;
    setProviderTestBusy(true);
    setProviderTestResult(undefined);
    try {
      const result = await onTestProvider();
      if (result) setProviderTestResult(result);
    } finally {
      setProviderTestBusy(false);
    }
  }

  async function setStartAtLogin(enabled: boolean): Promise<void> {
    if (startAtLoginBusy || !startAtLoginStatus?.supported) return;
    setStartAtLoginBusy(true);
    try {
      await onSetStartAtLogin(enabled);
    } finally {
      setStartAtLoginBusy(false);
    }
  }

  async function refreshPhoneGateway(): Promise<void> {
    if (phoneBusy) return;
    setPhoneBusy(true);
    try {
      await onRefreshPhoneGateway();
    } finally {
      setPhoneBusy(false);
    }
  }

  async function changePhoneGateway(start: boolean): Promise<void> {
    if (phoneBusy) return;
    setPhoneBusy(true);
    try {
      const status = start ? await onStartPhoneGateway() : await onStopPhoneGateway();
      if (!start && status) setPhonePairingCode(undefined);
    } finally {
      setPhoneBusy(false);
    }
  }

  async function pairPhone(): Promise<void> {
    if (phoneBusy || !phoneGatewayStatus?.running) return;
    setPhoneBusy(true);
    try {
      setPhonePairingCode((await onBeginPhonePairing()) ?? undefined);
    } finally {
      setPhoneBusy(false);
    }
  }

  async function revokePhone(deviceId: string): Promise<void> {
    if (phoneBusy) return;
    setPhoneBusy(true);
    try {
      const revoked = await onRevokePhoneDevice(deviceId);
      if (revoked) setPhonePairingCode(undefined);
    } finally {
      setPhoneBusy(false);
    }
  }

  async function clearLocalActivity(): Promise<void> {
    if (purgeBusy || busy || taskActive) return;
    const confirmed = window.confirm(
      'Clear SAMIX task history, diagnostic logs, audit records, screenshots, and SAMIX browser data from this Mac? This can close SAMIX’s dedicated browser session. It keeps settings, saved AI keys, schedules, and paired phones. It cannot remove data already received by an AI provider.',
    );
    if (!confirmed) return;

    setPurgeBusy(true);
    setPurgeMessage(undefined);
    try {
      const result = await onClearLocalActivity();
      if (!result) return;
      setPurgeMessage(
        result.completed
          ? `Cleared ${result.taskRecordsRemoved} task record(s), ${result.diagnosticLogFilesCleared} diagnostic log file(s), audit data, cached browser artifacts and session context.`
          : `Some data could not be cleared: ${result.failures.join(', ')}.`,
      );
    } finally {
      setPurgeBusy(false);
    }
  }

  return (
    <section className="pane pane--scroll">
      <h2 className="pane__title">Automation</h2>

      <Row label="Mode" hint="SAFE is read-only. CONTROLLED asks before anything outward-facing.">
        <select
          value={config.automation.mode}
          disabled={busy}
          onChange={(event) =>
            onUpdate({
              automation: { mode: event.target.value as AppConfig['automation']['mode'] },
            })
          }
        >
          <option value="safe">SAFE</option>
          <option value="controlled">CONTROLLED</option>
          <option value="autonomous">AUTONOMOUS</option>
          <option value="developer">DEVELOPER</option>
        </select>
      </Row>

      <h2 className="pane__title">AI planning</h2>

      <Row
        label="Model provider"
        hint="FreeModel uses its hosted inference API. SAMIX still runs desktop tools locally."
      >
        <select
          value={config.llm.provider}
          disabled={busy || providerTestBusy}
          onChange={(event) => selectProvider(event.target.value as 'google' | 'freemodel')}
        >
          <option value="google">Google Gemini</option>
          <option value="freemodel">FreeModel</option>
          {config.llm.provider !== 'google' && config.llm.provider !== 'freemodel' && (
            <option value={config.llm.provider} disabled>
              {config.llm.provider} (not implemented)
            </option>
          )}
        </select>
      </Row>

      {config.llm.provider === 'freemodel' && (
        <p className="setting__hint muted">
          Your instruction is sent to freemodel.in and the selected model provider. When SAMIX needs
          information it read from your computer, it asks before sending those observations. Local
          activity clearing cannot retract data already received by a provider.{' '}
          <a href="https://freemodel.in/privacy" target="_blank" rel="noreferrer">
            FreeModel privacy policy
          </a>
        </p>
      )}

      <Row label="Planner model" hint="Used for multi-step decisions and recovery.">
        <input
          value={config.llm.plannerModel}
          disabled={busy || providerTestBusy}
          onChange={(event) => {
            setProviderTestResult(undefined);
            onUpdate({ llm: { plannerModel: event.target.value } });
          }}
        />
      </Row>

      <Row label="Fast model" hint="Used for simple requests and final phrasing.">
        <input
          value={config.llm.fastModel}
          disabled={busy || providerTestBusy}
          onChange={(event) => {
            setProviderTestResult(undefined);
            onUpdate({ llm: { fastModel: event.target.value } });
          }}
        />
      </Row>

      <Row label="Vision model" hint="Used when SAMIX needs to interpret a screenshot.">
        <input
          value={config.llm.visionModel}
          disabled={busy || providerTestBusy}
          onChange={(event) => {
            setProviderTestResult(undefined);
            onUpdate({ llm: { visionModel: event.target.value } });
          }}
        />
      </Row>

      <Row
        label="Provider connection"
        hint="Loads only the selected saved key, then checks tool calling on the planner and fast models. Apple may ask to unlock your login Keychain; that password is usually your Mac sign-in password, but it can differ. SAMIX never sees it. Cancel if you do not know it; FreeModel can be used for this session without Keychain. A successful check uses a few provider tokens."
      >
        <div className="credential-form__actions">
          <button
            className="button button--ghost"
            type="button"
            onClick={() => void testProvider()}
            disabled={busy || providerTestBusy}
          >
            {providerTestBusy ? 'Testing…' : 'Test connection'}
          </button>
          {providerTestResult && (
            <span
              className={`setting__hint ${providerTestResult.ok ? 'ok' : 'warn'}`}
              role="status"
            >
              {providerTestResult.message} ({providerTestResult.model};{' '}
              {(providerTestResult.durationMs / 1000).toFixed(1)}s)
            </span>
          )}
        </div>
      </Row>

      <Row label="Max steps per task" hint="Hard ceiling on plan length.">
        <input
          type="number"
          min={1}
          max={100}
          value={config.automation.maxStepsPerTask}
          onChange={(event) =>
            onUpdate({ automation: { maxStepsPerTask: Number(event.target.value) } })
          }
        />
      </Row>

      <Row label="Retries per step" hint="Recovery attempts before a task fails.">
        <input
          type="number"
          min={0}
          max={5}
          value={config.automation.maxStepRetries}
          onChange={(event) =>
            onUpdate({ automation: { maxStepRetries: Number(event.target.value) } })
          }
        />
      </Row>

      <h2 className="pane__title">Security</h2>

      {config.llm.provider === 'google' && (
        <Row
          label="Google AI key"
          hint="SAMIX uses this for natural language planning. The value is never shown again after saving."
        >
          <form className="credential-form" onSubmit={(event) => void saveGoogleKey(event)}>
            <input
              type="password"
              value={googleKey}
              onChange={(event) => setGoogleKey(event.target.value)}
              placeholder={googleKeyConfigured ? 'Enter a replacement key' : 'Paste API key'}
              autoComplete="new-password"
              spellCheck={false}
              aria-label="Google AI API key"
              disabled={busy || keyBusy}
            />
            <div className="credential-form__actions">
              <button
                className="button"
                type="submit"
                disabled={busy || keyBusy || !googleKey.trim()}
              >
                {keyBusy ? 'Saving…' : 'Save key'}
              </button>
              {googleKeyConfigured && (
                <button
                  className="button button--ghost"
                  type="button"
                  onClick={() => void removeGoogleKey()}
                  disabled={busy || keyBusy}
                >
                  Remove
                </button>
              )}
            </div>
            <span className="setting__hint muted" role="status">
              {keyStatus}
            </span>
          </form>
        </Row>
      )}

      {config.llm.provider === 'freemodel' && (
        <Row
          label="FreeModel API key"
          hint="Use for this session keeps the key in memory until SAMIX quits and does not open Keychain. Save in Keychain is optional; Apple may ask for the login Keychain password (usually your Mac sign-in password, though it can differ). SAMIX cannot see or recover that password. Cancel the prompt if you do not know it."
        >
          <form
            className="credential-form"
            onSubmit={(event) => {
              event.preventDefault();
              void useFreeModelKeyForSession();
            }}
          >
            <input
              type="password"
              value={freeModelKey}
              onChange={(event) => setFreeModelKey(event.target.value)}
              placeholder={
                freeModelKeyConfigured ? 'Enter a replacement key' : 'Paste FreeModel key'
              }
              autoComplete="new-password"
              spellCheck={false}
              aria-label="FreeModel API key"
              disabled={busy || freeModelKeyBusy}
            />
            <div className="credential-form__actions">
              <button
                className="button"
                type="submit"
                disabled={busy || freeModelKeyBusy || !freeModelKey.trim()}
              >
                {freeModelKeyBusy ? 'Working…' : 'Use for this session'}
              </button>
              <button
                className="button button--ghost"
                type="button"
                onClick={() => void saveFreeModelKeyToKeychain()}
                disabled={busy || freeModelKeyBusy || !freeModelKey.trim()}
              >
                Save in Keychain
              </button>
              {freeModelKeyConfigured && freeModelKeyPersistent === false && (
                <button
                  className="button button--ghost"
                  type="button"
                  onClick={() => void clearFreeModelKeyForSession()}
                  disabled={busy || freeModelKeyBusy}
                >
                  Clear session key
                </button>
              )}
              {freeModelKeyConfigured && freeModelKeyPersistent !== false && (
                <button
                  className="button button--ghost"
                  type="button"
                  onClick={() => void removeFreeModelKey()}
                  disabled={busy || freeModelKeyBusy}
                >
                  Remove
                </button>
              )}
            </div>
            <span className="setting__hint muted" role="status">
              {freeModelKeyStatus}
            </span>
          </form>
        </Row>
      )}

      <Row label="Trusted folders" hint="The agent works more freely inside these (spec §85).">
        <ul className="paths">
          {config.security.trustedFolders.map((folder) => (
            <li key={folder}>
              <code>{folder}</code>
            </li>
          ))}
        </ul>
      </Row>

      <Row label="Blocked paths" hint="Always refused, even inside a trusted folder.">
        <ul className="paths">
          {config.security.blockedPathPatterns.map((pattern) => (
            <li key={pattern}>
              <code>{pattern}</code>
            </li>
          ))}
        </ul>
      </Row>

      <h2 className="pane__title">Interface</h2>

      <Row label="Hotkey" hint="Emergency stop. Restart to apply.">
        <input
          type="text"
          value={config.hotkey}
          onChange={(event) => onUpdate({ hotkey: event.target.value })}
        />
      </Row>

      <Row label="Close to tray" hint="Closing the window keeps the agent running.">
        <input
          type="checkbox"
          checked={config.ui.closeToTray}
          onChange={(event) => onUpdate({ ui: { closeToTray: event.target.checked } })}
        />
      </Row>

      <Row
        label="Start at login"
        hint={
          startAtLoginStatus === undefined
            ? 'Checking macOS login item status…'
            : !startAtLoginStatus.supported
              ? 'Available in the packaged SAMIX app on macOS 13 or newer.'
              : startAtLoginStatus.appNotFound
                ? 'macOS could not find the signed SAMIX app bundle. Reinstall it in Applications.'
                : startAtLoginStatus.approvalNeeded
                  ? 'Allow SAMIX under System Settings → General → Login Items.'
                  : startAtLoginStatus.enabled
                    ? 'SAMIX starts when you sign in and stays in the menu bar.'
                    : config.ui.startWithWindows
                      ? 'SAMIX is selected, but macOS shows it as off. Open Login Items or toggle this off and on.'
                      : 'Off. SAMIX starts when you open it.'
        }
      >
        <div className="credential-form__actions">
          <input
            type="checkbox"
            checked={
              startAtLoginStatus?.supported
                ? startAtLoginStatus.enabled ||
                  startAtLoginStatus.approvalNeeded ||
                  config.ui.startWithWindows
                : config.ui.startWithWindows
            }
            disabled={
              !startAtLoginStatus?.supported ||
              startAtLoginStatus.appNotFound ||
              startAtLoginBusy ||
              busy
            }
            onChange={(event) => void setStartAtLogin(event.target.checked)}
          />
          {(startAtLoginStatus?.approvalNeeded ||
            (config.ui.startWithWindows &&
              startAtLoginStatus?.supported &&
              !startAtLoginStatus.enabled &&
              !startAtLoginStatus.appNotFound)) && (
            <button
              className="button button--ghost"
              type="button"
              onClick={() => void onOpenLoginItemsSettings()}
              disabled={startAtLoginBusy || busy}
            >
              Open Login Items
            </button>
          )}
        </div>
      </Row>

      <h2 className="pane__title">Desktop access</h2>
      <Row
        label="macOS Accessibility"
        hint="Required for active-window checks and controlling app windows. In System Settings, go to Privacy & Security → Accessibility and enable SAMIX Accessibility, then restart SAMIX. This permission grants desktop control and is separate from Keychain. Opening System Settings does not grant it."
      >
        <button
          className="button button--ghost"
          type="button"
          onClick={() => void onOpenAccessibilitySettings()}
        >
          Open System Settings
        </button>
      </Row>

      <h2 className="pane__title">Logging</h2>

      <Row label="Level" hint="Audit records are always written regardless of this.">
        <select
          value={config.logging.level}
          onChange={(event) =>
            onUpdate({ logging: { level: event.target.value as Exclude<LogLevel, 'audit'> } })
          }
        >
          <option value="debug">debug</option>
          <option value="info">info</option>
          <option value="warn">warn</option>
          <option value="error">error</option>
        </select>
      </Row>

      <h2 className="pane__title">Privacy and local data</h2>
      <p className="setting__hint muted">
        Clear SAMIX task records, logs, audit data, cached screenshots and the SAMIX browser
        profile. Settings, saved AI keys, scheduled actions and paired phones remain. This cannot
        retract data already sent to an AI provider.
      </p>
      <button
        className="button button--danger"
        type="button"
        disabled={purgeBusy || busy || taskActive}
        onClick={() => void clearLocalActivity()}
      >
        {purgeBusy ? 'Clearing…' : 'Clear local activity'}
      </button>
      {taskActive && <p className="setting__hint muted">Wait for the current task to finish.</p>}
      {purgeMessage && (
        <p className="setting__hint muted" role="status" aria-live="polite">
          {purgeMessage}
        </p>
      )}

      <h2 className="pane__title">Phone control</h2>
      <Row
        label="Private command gateway"
        hint="Off until started. The phone submits tasks to SAMIX; it cannot call desktop tools directly."
      >
        <div className="credential-form">
          <span className="setting__hint muted" role="status">
            {phoneGatewayStatus === undefined
              ? 'Checking local gateway status…'
              : phoneGatewayStatus.running
                ? `Running on this Mac at 127.0.0.1:${phoneGatewayStatus.port}; ${phoneGatewayStatus.pairedDevices} paired device(s).`
                : `Stopped; ${phoneGatewayStatus.pairedDevices} paired device(s).`}
          </span>
          <div className="credential-form__actions">
            <button
              className="button"
              type="button"
              disabled={phoneBusy || phoneGatewayStatus === undefined}
              onClick={() => {
                if (phoneGatewayStatus) void changePhoneGateway(!phoneGatewayStatus.running);
              }}
            >
              {phoneBusy
                ? 'Working…'
                : phoneGatewayStatus?.running
                  ? 'Stop gateway'
                  : 'Start gateway'}
            </button>
            <button
              className="button button--ghost"
              type="button"
              disabled={phoneBusy || !phoneGatewayStatus?.running}
              onClick={() => void pairPhone()}
            >
              Generate pairing code
            </button>
            <button
              className="button button--ghost"
              type="button"
              disabled={phoneBusy}
              onClick={() => void refreshPhoneGateway()}
            >
              Refresh
            </button>
          </div>
          {phonePairingCode && (
            <p className="setting__hint" role="status" aria-live="polite">
              Pairing code <strong>{phonePairingCode.code}</strong> · expires{' '}
              {new Date(phonePairingCode.expiresAt).toLocaleTimeString()}. Enter it only on the
              private SAMIX page from your iPhone.
            </p>
          )}
          {phoneGatewayStatus?.running && phoneGatewayStatus.port !== null && (
            <p className="setting__hint muted">
              For private iPhone access, sign in to the same Tailscale network on both devices and
              run this on the Mac:
              <br />
              <code>
                tailscale serve --bg --https=8443 http://127.0.0.1:{phoneGatewayStatus.port}
              </code>
              <br />
              Open the Mac’s Tailscale HTTPS address on the iPhone, then pair it here. Keep this
              gateway off public port forwarding and Tailscale Funnel.
            </p>
          )}
          {phoneDevices.length > 0 && (
            <ul className="paths" aria-label="Paired phone devices">
              {phoneDevices.map((device) => (
                <li key={device.id}>
                  {device.name} · paired {new Date(device.createdAt).toLocaleDateString()}{' '}
                  <button
                    className="button button--ghost"
                    type="button"
                    disabled={phoneBusy}
                    onClick={() => void revokePhone(device.id)}
                  >
                    Revoke
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Row>

      <h2 className="pane__title">Voice</h2>
      <Row
        label="Mute microphone"
        hint="Push-to-talk only. First use asks for macOS microphone and speech permission. SAMIX requires on-device recognition; audio is not uploaded or saved."
      >
        <input
          type="checkbox"
          checked={config.voice.microphoneDisabled}
          onChange={(event) => onUpdate({ voice: { microphoneDisabled: event.target.checked } })}
          aria-label="Disable microphone access"
        />
      </Row>

      <h2 className="pane__title">Not yet active</h2>
      <ul className="pending">
        <li>
          Wake from iPhone <span className="muted">— Wake for network access + LAN relay</span>
        </li>
        <li>
          Text to speech <span className="muted">— after voice capture</span>
        </li>
      </ul>

      <button className="button button--ghost" onClick={onReset}>
        Reset all settings
      </button>
    </section>
  );
}

function Row({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <div className="setting">
      <div className="setting__label">
        <span>{label}</span>
        {hint && <span className="setting__hint muted">{hint}</span>}
      </div>
      <div className="setting__control">{children}</div>
    </div>
  );
}
