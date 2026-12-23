# SAMIX agent roadmap

## Product goal

SAMIX should take a request in ordinary language, decide whether it has enough
information, create a bounded plan, ask before consequential actions, act on the
computer, inspect the result, recover when a step fails, and report what it
actually verified. Each platform must pass the same task suite through its
packaged app. Recognized one-step local requests should finish in under two
seconds without a model call or Keychain access; model and tool timings should
make any network wait visible and diagnosable.

## Phase 1 — dependable desktop loop

**State: implementation is in the current working tree; the desktop launch gate
has passed its launch and basic control checks; the full packaged gate remains
open.** The Mac app uses a transparent, always-on-top mist launcher aligned to
the right edge of the screen. It runs as a menu-bar accessory without a Dock
icon and expands into the command console. The core now supports common no-model
actions “open/launch/close/quit an app” and simple weekday or daily schedules.
Stop and Resume are visible and available through IPC. A late planner reply
cannot overwrite the task that followed an emergency stop, and a completed task
no longer leaves the composer locked.

The packaged macOS Settings page controls the login item through Apple's
`SMAppService` API on macOS 13 and newer. It reports when macOS still needs
approval and can open the Login Items panel. Development builds leave this
setting unavailable.

**Gate:** core checks pass; launch an app, bring its window forward, inspect its
controls, perform a harmless action and verify the visible result; interrupt a
confirmed action with Stop; resume and complete another task; save and verify a
schedule. The current validation passes 579 core tests across 36 files (the
loopback gateway test is excluded in this sandbox), TypeScript, focused ESLint
and formatting checks. The rebuilt Tauri app passes the packaged runtime smoke
and deep signature verification. A real Calculator control action remains
unverified because SAMIX Accessibility permission is not enabled.

In the packaged app before this change, “Open Calculator” finished in about 1.1
seconds. Its `app.launch` verifier only checked that the process existed; SAMIX
had not proved the Calculator window was in front or readable. The in-memory
agent context remembers the last app and, after a successful focus, the last
window handle and title. The planner receives the handle so a follow-up can
snapshot that exact window. It does not retain an old screenshot or
accessibility tree: future UI work must take a fresh snapshot. The deterministic
open plan adds `window.focus` when available, whose verifier checks the
frontmost window. The orchestrator now inserts the same focus step into model,
continuation and recovery plans that launch an app, so the handoff does not
depend on the planner remembering to include it. For a known installed app,
focus retries briefly if the process exists before the first window is
available, and Stop cancels that wait immediately; unknown app targets keep the
immediate error path. Context rejects unverified focus results as active-window
references. After a verified focus, the planner receives the exact window
handle; before clicking, typing or reading controls, it must take a fresh
accessibility snapshot for that handle. SAMIX retains the window target, not
stale screen contents. If the OS reports that the remembered handle no longer
exists, SAMIX clears that handle and keeps only the app name; a failure for a
different handle cannot erase the current target. A two-task integration fixture
now runs through the real Agent loop: the first task opens and verifies
Calculator, and the next task receives the remembered handle, snapshots that
window, then acts with the new snapshot's element reference and tree token. This
proves session handoff in the core without claiming a live Mac screen was read.
A separate case covers an Accessibility denial after a verified process launch:
SAMIX reports the launch, marks the window unverified and stores no handle.
Recognized local opens bypass both LLM inference and saved-credential lookup;
regression coverage confirms “Open Calculator” makes no provider call or
Keychain read, including common polite phrasing such as “Could you please open
Calculator for me?” The required two-turn acceptance test is to open Calculator,
then ask SAMIX to enter a harmless expression and confirm it takes a fresh
snapshot of that window. Core integration and planner tests pass; the packaged
two-task run and a real control interaction remain unverified. The console shows
a session-only “last confirmed target” indicator with the app name and whether
its window was verified. It does not expose screen contents and clears when
SAMIX restarts. The packaged smoke now submits the exact prompt “What system am
I on?” and records its end-to-end local duration; the packaged run completed in
15 ms and verified `system.getInfo` with no provider request. The latest
permission probe confirmed that the packaged Accessibility helper is not enabled
in macOS Privacy & Security. It did not open Calculator or request a password.
Settings now has a shortcut to open System Settings with the exact Accessibility
path and explains that access is desktop control, separate from Keychain. The
user still has to enable SAMIX Accessibility manually and restart SAMIX. The
existing macOS helper needs that permission to inspect or change real controls.
Enter/Return in a remembered messaging or mail window is also marked as a
possible Send/Submit action, so confirmation cannot be skipped by invoking the
keyboard instead of the visible Send control. Shift+Enter remains a line break.

The user's latest transcript exposed two more gaps. A model had selected
`window.list` before `app.launch`, so a denied Accessibility check stopped the
task before Calculator opened. The orchestrator now moves an explicit requested
launch ahead of that lookup, and if the window still cannot be inspected it
keeps the launch, marks later UI steps skipped and gives the specific settings
path. The deterministic path handles “open Calculator and make some
calculations” by opening Calculator and asking which expression to use; it does
not invent numbers. “What window is active?” now runs as a local read and
reports the observed app/title without waiting for a model. The rebuilt app
passes the packaged smoke, but the read-only Calculator permission probe still
reports that SAMIX Accessibility is disabled, so no live window or controls have
been read. The next acceptance test remains the two-turn `2 + 2` flow once macOS
grants access.

The prior packaged-runtime gate covered the provider model migration, bundled
Node/runtime dependencies, helper handshake, credential RPC, read-only tasks,
confirmation cancellation, post-Stop Resume, weekday schedule persistence,
task-history recovery after restart, and shutdown. That smoke run does not prove
a real Accessibility task through the visible app.

## Phase 2 — usable AI planning in a packaged install

The planner can use Google Gemini or FreeModel. FreeModel now uses its
documented OpenAI-compatible Chat Completions endpoint with Bearer auth and
correlated tool-call results. Both providers use separate native Keychain or
Windows Credential Manager entries. Provider and model selection take effect on
the next task. FreeModel settings explain that instructions and tool results can
include file, screenshot, contact or message content and leave the Mac.

The FreeModel starting pair is `gpt-6.2-astra` for planning and vision and
`glm-5.3-flash` for fast turns. Both returned the expected `app.open` call on a
synthetic request; their latest single-run latencies were 4.58s and 2.57s.
Claude Haiku also called the tool in 5.19s; Grok returned no tool call in 6.26s.
This is a small compatibility probe, not a task-quality benchmark. The prior
DeepSeek fast and vision defaults were absent from the new key's catalog and are
migrated on startup. `pnpm check:llm` is synthetic-only: it sends a generic
“Open Calculator” prompt and fake tool schema, and never inspects the Mac or
executes the proposed tool.

Latency gap: exact one-step requests that match the local rule planner, such as
“Open Calculator” and “What system am I on?”, bypass both provider inference and
credential lookup. A simple request outside those rules still waits for the
hosted model. A prior session exchange no longer forces a new direct request to
the slower planner model; explicit context references keep planner routing and
include only the conversation needed for that follow-up. Unrelated prior turns
are omitted from provider messages. Self-contained single-clause tasks also skip
the redundant “anything else?” continuation call; lookup-dependent app actions
and chained/contextual requests still continue. The synthetic Astra and GLM
timings above are each one model call; Settings → Test connection calls the
planner and fast models sequentially, so that diagnostic can take both
durations. A session-only FreeModel key avoids Keychain access but does not
shorten network inference. The next AI gate is to measure end-to-end local and
provider paths separately, avoid extra model turns when verified tool results
already give a sufficient answer, and show what stage is waiting while a task
runs.

Privacy gate: before a hosted provider receives computer-derived observations
from a tool or referenced conversation context, SAMIX asks for approval. The
prompt names the provider, model and data categories without displaying the
observed contents. Approval is scoped to that provider and task; declining
blocks the request. Deterministic local tasks such as “Open Calculator” stay off
the provider path. Synthetic tests verify the prompt, same-phase resume,
approval reuse across planner and fast models, and refusal before the provider
call. This gate controls what SAMIX sends; it cannot remove data already
received or retained by the provider.

The two credentials in the supplied API document returned HTTP 401
`invalid_api_key` and HTTP 402 `tokens_exhausted`. The user's separately
provided key listed the catalog and passed the standalone synthetic FreeModel
tool-call probe for Astra and GLM. In the packaged Settings test, a session-only
key was loaded but the test failed locally in under a second: its fake tool name
contained underscores that collide with SAMIX's dot-name encoding. The probe now
uses a dotted SAMIX name; a regression test exercises the real FreeModel adapter
with a synthetic response. The packaged live recheck remains open. The API key
stays in process memory by default; form submission now selects “Use for this
session”. “Save in Keychain” is a separate opt-in action. An earlier multi-step
UI task timed out; it combined model planning with live UI access, and must be
retested against a synthetic app before any real message or file workflow. Broad
task success, privacy consent and real WhatsApp/file workflows remain
unverified. Exact “Open app” commands use the deterministic path without an LLM
request.

macOS Keychain prompts belong to the operating system. They request the local
login Keychain password, often the Mac sign-in password but not guaranteed to be
the same. SAMIX cannot see or recover that password. “Use for this session” does
not open Keychain; “Save in Keychain” and testing a previously saved key can.
Canceling a prompt leaves local tasks and the session-only FreeModel path
available.

Before SAMIX handles real WhatsApp or file contents with a cloud model, test the
task-level consent flow through the packaged desktop UI with synthetic data.
Settings now has a confirmed local-activity purge for task records, diagnostic
and audit logs, cached screenshots, the SAMIX browser profile and session
context. It refuses while a task is active and preserves settings, credentials,
schedules and paired phones. Clearing local data cannot retract information
already received by a provider.

**Gate:** a clean packaged install can configure a provider without a terminal,
pass the synthetic tool-call probe with a usable key, and accurately report
refused, failed and unverified work. Native Settings, credential
set/status/delete RPCs and secure key storage are implemented. The selected-key
load/test flow now requires an explicit Settings action; its packaged UI
behavior remains to be checked in a normal desktop session. Actions requiring
approval remain gated in every mode.

## Phase 3 — Mac window and input control

Implement a macOS Accessibility provider for window discovery, UI snapshots,
control lookup, focus, value changes, clicks, typing and key presses. Ask for
macOS permissions when the feature first needs them and explain the setting. Use
accessibility data first and add screenshot or vision grounding where the
accessibility tree cannot describe the target. Preserve stale-reference checks,
task limits, approval rules and emergency release of held input.

Build this phase through four gates:

1. **Window access:** package a native helper with the app; discover and focus
   windows; close only the selected window; fail with a clear Accessibility
   permission message and never route Mac calls through the Windows backend.
2. **Accessible controls:** bounded snapshots, element lookup, stale-reference
   rejection, semantic press and text-field value changes.
3. **Input fallback:** Quartz mouse and keyboard operations for controls without
   semantic actions, with the existing action budget and immediate stop release.
4. **Packaged fixture:** exercise the complete path against a visible test app
   through the installed SAMIX app and verify the final state.

Window operations, semantic control actions and Quartz input are implemented.
The Mac helper emits bounded snapshots, searches by role/name/value, presses or
toggles accessible controls, sets writable text values, and provides click, type
and key fallbacks. Stop is read concurrently with actions; the packaged helper
smoke probe confirms cancellation and release of tracked key/button state. This
host still needs a visible-app fixture run with Accessibility permission to
verify real targets and resulting UI state. The helper protocol tests do not
prove that a packaged SAMIX task can find and change a real on-screen control.
`node scripts/check-mac-calculator.mjs` now checks permission without opening an
app or reading Keychain. Add `--run` after permission is enabled to exercise the
packaged helper against Calculator directly; it refuses to run when Calculator
already has a window. That local helper check does not replace the full
natural-language SAMIX task gate below.

**Gate:** a packaged Mac run can open Calculator, confirm its window is active,
read a fresh accessibility tree, enter a harmless expression such as `2 + 2`,
and verify the displayed result. Stop must release any synthetic input
immediately. Missing permissions must produce a recoverable, specific message.

The user transcript also showed that “take a screenshot” was translated into a
`Cmd+Shift+3` key press. SAMIX has no screenshot capture tool yet, so it cannot
retrieve or verify an image from that shortcut. Add a separate macOS capture
capability using ScreenCaptureKit, request Screen Recording access only when
capture is requested, and keep capture approval/storage separate from UI
Accessibility. Until then SAMIX must explain that it cannot take a screenshot
instead of reporting a hotkey as a captured image.

## Phase 4 — persistent context and recovery

Persist task history and explicitly approved user preferences. Add crash markers
and present interrupted work for review. Resume only tasks whose steps are safe
to repeat, re-checking current machine state before doing so. Add context
compaction based on real benchmark transcripts while keeping secrets out of
memory.

**Gate:** history survives restart; unsafe interrupted work is never replayed;
safe work is re-observed before continuing; the agent can explain what it
remembers and lets the user edit or delete stored preferences.

Task history now uses an atomic, permission-restricted `tasks.json` snapshot.
The latest in-flight task is stored with its steps; after restart it appears as
interrupted, marks unfinished steps cancelled, and is never replayed. Users can
clear saved task history from the Activity pane. The packaged-runtime smoke
confirmed history survives process restart and interrupted work is not replayed.
Mode changes also survive runtime restart. Core integration tests simulate a
read and a write interrupted mid-step: the read is replanned against fresh state
without replaying the in-flight tool, while the write is refused because it may
already have changed state. Desktop, window and screen tool inputs, results,
error details and verification text are now omitted from durable task history;
the full values remain available in memory while the task is running so the
planner can continue from real observations. Original task instructions and
summaries still persist until history is cleared. Visible history review through
the desktop UI, approved preference storage, and longer-term context compaction
remain open. A private mode that avoids durable task history remains open. The
task-history button clears task records only; Settings → Clear local activity
also clears logs, audit records and SAMIX cache. Neither action erases data
already received by FreeModel or downstream model providers.

## Phase 5 — voice

**State: local macOS push-to-talk is implemented in the working tree.** A
bundled native helper captures audio only after the user presses the microphone
control and requires on-device speech recognition. It refuses to capture when
the selected language cannot stay on the Mac. Audio is held in memory, not
written to disk or sent to a model provider. Partial text appears while
listening; Stop stages the final text in the composer and Cancel discards it.
The user must still submit the transcript, so speech does not directly trigger
an action. A Settings mute control cancels an active capture. First use asks
macOS for microphone and speech-recognition permission.

Device selection, silence-based VAD, and a Windows offline provider remain open.
The native helper compiles and synthetic service tests cover partial/final text,
hard mute, cancellation and shutdown. A real packaged microphone run has not
been attempted, so microphone permissions and recognition quality remain
unverified.

**Gate:** spoken requests follow the same planner, permission, cancellation and
verification path as typed requests. The microphone indicator always matches the
real recording state, disabling the microphone prevents capture, and a stopped
transcript is reviewable before submission.

## Phase 6 — iPhone and wake

Pair a phone with a private authenticated gateway that forwards only the
existing RPC methods. Show approvals and task progress on the phone. Treat
Wake-on-LAN as a separate feature for waking a sleeping Mac on a reachable LAN.
For remote access, use a trusted private relay; do not expose the local agent
port directly to the internet.

**Gate:** an unpaired device cannot query or control SAMIX; the paired phone can
submit requests, cancel tasks and answer confirmations; wake works on the
configured network and reports unavailable states honestly.

The opt-in loopback gateway, one-time pairing, hashed per-device tokens, closed
RPC allowlist, task/event client and Settings controls are implemented and
covered by four local integration tests. The packaged app now shows start/stop,
pairing and revoke controls and the private Tailscale Serve command. Actual
iPhone access is still unverified: Tailscale is not installed on the current
Mac, and no phone has been paired. The visible SAMIX app flow also remains to be
checked after the Mac is unlocked. Wake-on-LAN and its phone action have not
been implemented.

## Release work included in every phase

Build the native app, verify it with a fresh user profile, check the packaged
core and runtime dependencies, and document any required OS permission. Before
distribution, replace the local ad-hoc signature with a Developer ID signature,
notarize the Mac app, and test install, upgrade, launch, quit and data migration
on a clean machine.

## Working rules

- Keep each phase small enough to test through the actual user entry point.
- Maintain a fixed benchmark and add a case for every important regression.
- Never report success without a verifier observing the result.
- Keep read-only, reversible, external and destructive actions visibly distinct.
- Ask for clarification when the target or intent is ambiguous.
- Ship an honest capability state when a platform feature is unavailable.
