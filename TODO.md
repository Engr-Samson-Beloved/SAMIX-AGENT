# TODO

The phased product plan and acceptance gates are in
[docs/ROADMAP.md](docs/ROADMAP.md).

The delivery sequence is in [docs/ROADMAP.md](docs/ROADMAP.md); sections below
retain the original specification's phase numbers (§70). Items are written so
whoever picks one up knows what "done" means.

## macOS + iPhone track

- [x] macOS application discovery, LaunchServices opening, process listing and
      verification; platform-neutral Windows path and executable safety checks.
- [x] macOS-compatible Tauri bundle target and bundled Node lookup.
- [x] Native macOS Accessibility helper and core protocol for window listing,
      active-window reporting, focus and close; it rejects SAMIX's own window
      and gives a specific missing-permission message.
- [x] Bounded Mac control snapshots and search, semantic press/toggle, and
      direct writable text values.
- [x] Enter/Return in a remembered messaging or mail window is treated as a
      possible Send/Submit action and always asks, including in AUTONOMOUS mode
      and after task approval. Shift+Enter remains a line break.
- [x] Quartz mouse/keyboard fallback for Mac. Native Stop cancels an in-flight
      operation and releases tracked keys/buttons; the packaged helper smoke
      probes this without moving the real cursor.
- [x] Package the helper in the Mac `.app`; the staged and bundled runtime smoke
      checks confirm it starts, speaks the protocol, and fails closed with a
      specific permission message when Accessibility is not granted.
- [x] Every app-open plan brings the named window forward, waits briefly for it
      to appear, and verifies focus when `window.focus` is available. The
      orchestrator enforces this for model, continuation and recovery plans as
      well as deterministic ones. A verified focus stores the app/window
      referent for the next task; the planner takes a fresh snapshot before UI
      work instead of reusing stale screen contents. Stop interrupts the wait;
      focus refusal is reported as unverified. Recognized opens also bypass
      model inference and saved-credential lookup.
- [x] Add a packaged Calculator Accessibility check that first checks permission
      without opening the app or touching Keychain; `--run` exercises focus,
      fresh snapshots, Clear, typing, Return and result verification locally. It
      refuses to run if Calculator already has a window, so a user's current
      calculation cannot be cleared by the fixture.
- [x] Exercise the two-task window handoff through the real Agent loop with a
      synthetic desktop fixture: a verified Calculator focus is remembered, the
      next request snapshots that exact window, and the resulting element
      reference and tree token are passed to the write action.
- [x] Drop a remembered window handle when a later read/action reports that
      exact handle is gone; retain the app name and do not clear the target for
      a missing, different handle.
- [x] Keep a verified app launch as a successful partial result when window
      inspection fails for Accessibility or missing-window reasons. Report the
      focus as unverified and never create a window handle that was not read.
- [x] Put an explicit app launch ahead of model-planned window lookups, so “open
      Calculator and …” cannot fail on `window.list` before opening it. If
      Accessibility then blocks the window check, keep the launch, mark the
      later UI steps skipped, and explain how to enable access.
- [x] Handle “what window is active?” with a local read and report the actual
      app/window without a provider call.
- [x] Treat “open Calculator and make some calculations” as an incomplete
      request: open it first, then ask which expression instead of inventing
      numbers. If the window cannot be accessed, report that limitation first.
- [x] Refuse desktop screenshot requests while no capture tool is available;
      never report a keypress as a captured or inspected image.
- [x] Add a Settings shortcut to open macOS System Settings and state the exact
      Accessibility permission to enable, that it grants desktop control, and
      that it is separate from Keychain. The user must still enable it manually.
- [x] Run the packaged read-only task “What system am I on?” through
      `system.getInfo`; verified no LLM request and measured 15 ms end to end.
- [ ] Install/relaunch the rebuilt app and replay the user's shown conversation
      after Accessibility is enabled. The current permission probe reports that
      SAMIX Accessibility is not enabled; it did not open Calculator or request
      a password.
- [ ] Two-turn app context gate: open Calculator, verify its foreground window,
      then submit a separate request to enter `2 + 2`; confirm SAMIX takes a
      fresh snapshot of Calculator and uses the returned element refs in the
      packaged app with macOS Accessibility enabled.
- [ ] Add a dedicated screen-capture tool. “Take a screenshot” currently has no
      capture capability, so a model may try `Cmd+Shift+3`; a key press is not a
      screenshot result and cannot be inspected or verified by SAMIX.
- [x] Show a session-only last-confirmed-target indicator in the console. It
      shows the app name and whether its window was verified, does not expose
      screen contents, and clears when SAMIX restarts. The planner still must
      take a fresh snapshot before any UI action.
- [ ] Exercise snapshots, semantic actions, clicks, typing and key presses
      against a visible fixture app through the installed UI. Start with
      Calculator: verify focus, take a fresh snapshot, enter `2 + 2`, confirm
      the displayed result, then test Stop from the SAMIX task controls.
- [x] Loopback-only phone gateway and mobile command client with expiring one-
      time pairing, hashed bearer tokens, a closed RPC allowlist, streamed task
      events, per-device revoke, and emergency stop/resume controls.
- [x] Packaged Settings controls to start/stop the gateway, create pairing
      codes, revoke devices and show the private Tailscale Serve command.
- [ ] Install/sign in to Tailscale on the Mac and iPhone, pair a real phone over
      private HTTPS, then verify task submit, progress, confirmation and cancel.
      Do not expose the gateway with public port forwarding or Funnel.
- [ ] Same-LAN Wake-on-LAN setup plus an iPhone Shortcut/app action. Wake is a
      separate channel from commands because SAMIX is not running during sleep.
      See `docs/MAC-IPHONE-ARCHITECTURE.md`.

---

## Carried out of Phase 1

These are known gaps in shipped work, not future features.

- [x] **Bundle the Node runtime with the installer.** `prepare-tauri-runtime`
      stages Node and the core's runtime dependencies; the packaged core smoke
      passes without using the workspace `node_modules`.
- [x] **Native provider-key storage.** The Rust host uses the platform
      credential manager; Settings can save and remove Google AI and FreeModel
      keys, while the core receives only typed set/delete requests. The packaged
      core's credential RPC path passes with a disposable test key.
- [x] ~~**esbuild does not run on the primary development machine.**~~ Fixed,
      and the long-standing diagnosis was wrong. It was never Defender and no
      exclusion helped. `@esbuild/win32-x64/esbuild.exe` in the pnpm store was
      **corrupt**: 533,504 bytes against a correct 11,694,592, and a 32-bit x86
      PE image inside a package that must hold a 64-bit one. All three Windows
      esbuild packages contained the _same_ wrong file, which is what rules out
      a platform mismatch and points at the store. A fresh copy of the same
      version and package runs instantly. `vite build` now completes in 2.2s.
      _Durable repair:_ `pnpm store prune && pnpm install --force`. The note in
      `docs/PHASE-1-REPORT.md` is superseded and should be corrected in place.
- [x] Persist and verify `Agent.setMode()` across a runtime restart. Integration
      tests simulate a crash during a read and a write: safe read work resumes
      as a fresh plan without replaying the in-flight tool; a write that may
      have changed state is refused.
- [x] Crash recovery record (spec §67): task snapshots are atomically written to
      private `tasks.json`; an active task becomes `interrupted` on restart, and
      no step is replayed automatically.
- [x] Redact desktop, window and screen tool inputs, results, error details and
      verification text from saved task history. The live task retains those
      values in memory for planning; task instructions and summaries still
      persist until the user clears history. A separate local-activity purge
      removes saved records, logs, audit data and cached browser artifacts;
      private mode remains open.
- [ ] Review interrupted tasks in the UI and allow a safe continuation only
      after re-observing current desktop state.

---

## Phase 2 — Voice

- [x] macOS push-to-talk capture through the bundled native Speech helper. It
      uses the default input device only while explicitly started and never
      writes audio to disk.
- [x] Require on-device recognition: check `supportsOnDeviceRecognition`, set
      `requiresOnDeviceRecognition`, and refuse capture if the language cannot
      stay on this Mac.
- [x] Honour `voice.microphoneDisabled` as a hard mute. Disabling the microphone
      or resetting settings cancels an active recording.
- [x] Stream partial and completed transcription events to the UI. The final
      transcript is staged in the composer for review; it does not submit a
      task.
- [x] Add visible listening state, explicit stop and discard controls, and a
      Settings mute control. Permission is requested only after the user starts
      push-to-talk; start/cancel works while a permission request is pending.
- [ ] Enumerate microphone devices and connect `voice.inputDeviceId` to a
      selected device instead of always using the system default.
- [ ] Voice activity detection with silence timeout.
- [ ] Add an offline Windows transcription provider through a controlled local
      service; the first implemented provider is macOS on-device Speech.
- [ ] Hotkey behaviour: idle → listening, listening → cancel (spec §34). Phase 1
      wired only the emergency-stop half.
- [ ] Verify a real packaged recording after the user grants microphone and
      speech permissions: speak “Hello”, confirm the partial/final text, cancel
      once and confirm that no task is submitted.

_Success gate:_ a real spoken “Hello” appears in the composer and can then be
submitted through the normal task planner. Native helper compile and synthetic
service tests pass; live microphone permission and recognition remain untested.

## Phase 3 — LLM providers (Google Gemini and FreeModel)

**Status: provider paths and focused tests are implemented.** The Google Gemini
path has prior live API evidence. FreeModel uses the documented
OpenAI-compatible Chat Completions API. Unit tests verify its tool-call format,
message correlation, timeout, retry and error handling. The two keys in the
supplied document returned HTTP 401 and 402. A separate user-provided key passed
the synthetic SAMIX tool-call probe for `gpt-6.2-astra` and `glm-5.3-flash`
(latest single runs: 4.58s and 2.57s). `pnpm check:llm` sends only a generic
prompt and a fake tool schema; it does not inspect the computer or execute any
proposed tool. The packaged Settings test loaded a session key but failed before
network access because its fake tool name used raw underscores. The probe now
uses a dotted SAMIX tool name, and a regression test passes through the actual
FreeModel adapter with a synthetic response. The packaged live recheck and real
task quality remain unverified. Session-only use is now the default; saving to
Keychain is a clearly labeled optional action.

- [x] ~~`src/ai/` provider abstraction (spec §6).~~ `types.ts` (provider-neutral
      contract and `LlmError` taxonomy), `json-schema.ts`, `google.ts`,
      `model-router.ts`, `index.ts` with `createProvider()`. Unimplemented
      providers throw rather than silently falling back to Google.
- [x] ~~`GeminiPlanner implements Planner`.~~ Shipped as `LlmPlanner`
      (provider-neutral, per spec §6 — nothing outside `src/ai/` names a
      provider) plus `HybridPlanner`, which re-checks credentials each turn and
      falls back to the rule-based planner when no key is configured.
- [x] ~~Make `registry.toLlmSchemas()` provider-aware.~~ The registry now emits
      neutral JSON Schema and `ai/json-schema.ts` projects it into Gemini's
      dialect. The sanitiser is **allow-list based**: it copies keywords it
      understands rather than stripping ones it knows are bad, so a future Zod
      construct degrades to a warning instead of poisoning the request. 18 unit
      tests plus a startup assertion over every registered tool.
- [x] ~~Confirm the exact model IDs against the live API.~~ Done 2026-08-13 via
      `pnpm check:gemini`. Defaults are now `gemini-3.6-flash` (planner/vision)
      and `gemini-3.5-flash-lite` (fast), each verified to complete a function
      call with a SAMIX-shaped tool schema.
- [x] ~~Model routing: cheap model for classification, strong for planning
      (§63).~~ `ModelRouter` + `classifyInstruction()`. Biased towards the
      strong model: it steps down only on positively-recognised simple
      instructions, because mis-planning costs more than 2s of latency.
- [x] Keep an independent direct request on the fast model even after earlier
      tasks in the session. Only explicit references such as “open it again”
      retain prior conversation in the provider request; unrelated turns are
      excluded. Chained requests such as “open WhatsApp and reply” still use the
      planner model.
- [x] ~~**Multi-round planning (`Planner.continue`).**~~ Found by actually
      driving the agent through natural language against a real desktop window:
      `plan()` is one blind LLM turn, so it can never correctly call
      `desktop.setValue`/`desktop.invoke`/`desktop.click` — their `ref` and
      `tree` arguments do not exist until a prior `desktop.snapshot` has
      actually run. Gemini did the honest thing (called `window.list`, then
      stopped rather than invent a ref) and the orchestrator wrongly treated
      that single successful step as the whole task. `Agent.run()` now loops:
      after a batch of steps all succeed, it calls `planner.continue()` with
      their real results attached (reusing the conversation-replay shape
      `recover()` already had for failures) and asks whether more is needed,
      bounded by the new `automation.maxContinuationRounds` (default 8) on top
      of the existing `maxStepsPerTask`. A planner with no opinion (the
      rule-based fallback) is unaffected — one round, exactly as before.
      Confirmed live: "type X into the Message field, then check the Remember me
      box" now runs `window.list` → `desktop.snapshot` → `desktop.setValue` +
      `desktop.invoke` (using the real ref/tree from the snapshot) → done, each
      write verified against real UI state. 5 new tests in `agent-loop.test.ts`.
      _Latency improvement:_ self-contained single-clause tasks now skip the
      “anything else?” provider call. The planner still continues when an app
      action needs a value from a lookup, or when the request chains actions or
      refers to prior context. This removes a known extra round-trip while
      preserving the result-dependent observe-then-act path. Complex tasks still
      use planner-tier latency on each continuation round; route those rounds
      independently only if live measurements show it is useful.
- [x] ~~Implement `Planner.recover()` for real error recovery (spec §30).~~ A
      prose-only answer during recovery becomes a give-up, never a `reply` — a
      `reply` would drive `Agent.complete()` and mark a failed task done.
- [x] ~~REPORT stage.~~ `Planner.summarise()` turns tool results into an answer.
      Honesty is structural, not prompted: `Agent.report()` only invites the
      planner to write a summary when nothing failed and nothing is unverified,
      so no model can talk the agent into "everything worked perfectly".
- [ ] **The current key has no Pro access** — every `*-pro-*` model returns
      `RESOURCE_EXHAUSTED` (quota/billing), so the planner is Flash-class. Flash
      handles the tool-calling probe fine, but Pro would plan multi-step tasks
      better. Revisit once billing is enabled, and re-run `pnpm check:gemini` to
      confirm entitlement before changing the pin.
- [ ] Re-run `pnpm check:gemini` in CI, or at least before each release — Google
      retires models without warning. The 2.5 family was already "no longer
      available to new users" the day these defaults were written.
- [ ] Streaming responses so the UI updates during long turns (spec §47). Note
      Gemini streams a different envelope from Anthropic; keep the difference
      inside `google.ts`, never in the orchestrator.
- [ ] Decide how Gemini's thinking/reasoning budget maps onto
      `llm.maxOutputTokens`, and whether it needs its own config field.
- [ ] Context window management and summarisation (spec §62). Today the planner
      refuses a request over the character-estimated budget rather than
      compacting history; that is honest but not yet useful for long tasks.
- [x] ~~Multi-turn conversation memory.~~ The planner sees the last six
      exchanges, plus `AgentContext`: the structured tool call behind any offer
      it made, and what "it"/"that"/"this window" last pointed at. "Yes, do that
      then" now runs the offered call without re-planning it.
- [ ] The conversation window is a fixed six turns and the referents are a fixed
      four fields. Both are deliberate floors rather than designs; revisit
      against real transcripts once Phase 9 persists them.
- [x] Read provider keys from native credential storage in packaged builds.
      `DevEnvSecretStore` seeds from environment variables only in development;
      the packaged host stores Google and FreeModel keys in the OS credential
      manager and synchronizes them through typed secret RPCs.
- [x] Ask before sending computer-derived tool observations or referenced
      conversation context to a hosted LLM. The prompt names the provider, model
      and content categories without showing the observed contents; approval
      covers that provider for the current task. Declining prevents the provider
      request. Deterministic local tasks such as “Open Calculator” still bypass
      the provider. Synthetic runtime and planner tests cover approval, resuming
      the correct agent phase and refusal.
- [x] Add a user-confirmed local-activity purge for task records, diagnostic
      logs, audit records, cached screenshots and the SAMIX browser profile. It
      clears in-memory logs and cross-task context too, refuses while a task is
      active, and leaves settings, API keys, schedules and paired phones intact.
      It cannot erase data already sent to an AI provider.
- [ ] Document provider-side retention limits and add a private mode that avoids
      durable task history.

_Success:_ achieved — `pnpm check:llm` answers "What operating system and CPU is
this computer running?" from a real tool result, and refuses to invent a delete
tool for "Delete the thing I mentioned earlier."

## Phase 4 — Filesystem

- [x] ~~`filesystem.{listDirectory,search,readTextFile,getMetadata,     createDirectory,copy,move,rename,delete}`.~~
      Nine tools shipped.
- [x] ~~Every path passes `PathPolicy`.~~ Through one shared `guardPath()`, so
      the property is "one function" rather than "nine authors remembered".
- [x] ~~Real verifiers.~~ Copy compares destination size against source; move
      checks both ends (arrival _and_ departure — the half-state is the
      dangerous one); delete confirms absence.
- [x] ~~`delete` is `destructive` + `irreversible` with `describeEffect()`.~~
- [ ] **`describeEffect()` cannot state the file count**, which is what spec §95
      actually asks for ("this will permanently delete 184 files"). The contract
      is synchronous, so it cannot stat the tree. Either make it async or have
      the executor pass a pre-computed effect. The count _is_ gathered during
      execute and reported afterwards; it is only missing from the prompt.
- [ ] **Untrusted paths cannot request confirmation**, so the guard refuses
      untrusted _writes_ outright instead. Spec §39 wants "untrusted requires
      confirmation even for reads", which needs the permission engine to accept
      a runtime path decision, not just a tool's declared level. Reasoned
      through in `filesystem/guard.ts`.
- [ ] `filesystem.writeTextFile` — creating a file with content is still
      missing.
- [ ] Deletes bypass the Recycle Bin. A native shell call or an app-owned trash
      folder would make them recoverable; both are real design decisions.
- [ ] Hash comparison for copy verification. Size matching catches truncation,
      which is the common failure, but not corruption.

_Success:_ achieved — "What are the 3 most recently modified files in my
Downloads folder?" is answered from a real search.

## Phase 5 — Applications & processes

- [x] ~~Application registry with discovery (spec §14).~~ Curated table probed
      at documented install locations, plus a depth-limited scan of the install
      roots filtered by a "is this the main binary?" heuristic.
- [x] ~~`app.{list,launch,close}` and `process.list`.~~
- [x] ~~Never allow unrestricted process termination (spec §13).~~ `taskkill`
      without `/F`, so an app with unsaved work keeps it and the refusal is
      reported honestly instead of being forced.
- [x] ~~No arbitrary-executable primitive.~~ `app.launch` takes a _name_
      resolved against discovery, never a path, and `NEVER_LAUNCHABLE` refuses
      shells, interpreters and living-off-the-land binaries even when found.
- [x] ~~Window focus.~~ Shipped as `window.focus` in Phase 7 below.
- [ ] `process.find`. `process.list` with a filter covers most of it; a
      dedicated tool would let the planner ask about one process without reading
      them all.
- [ ] Discovery misses apps whose binary is not named after its folder — the
      heuristic errs towards omitting rather than listing noise. Reading the
      `App Paths` registry key would close most of the gap.

_Success:_ achieved — "Open Chrome" works.

## Phase 6 — Browser

**Status: DOM-first automation is done and verified against a live Chrome.**
`pnpm dev:browser` drives every tool end to end on the real machine.

- [x] ~~Playwright, DOM-first (spec §19).~~
      `browser.{goto,search,scroll,click,     extractText,screenshot,close}`
      over `chromium.connectOverCDP`, sharing one page handle. Every action
      re-reads `page.url()` and `page.title()` after the load settles, so
      verification observes the world instead of assuming.
- [x] ~~Keep the user's real session.~~ Attaches to a real Chrome rather than
      launching an automation profile: an already-listening debug port first,
      then their real profile, then a persistent SAMIX profile. The fallback is
      reported to the user, never hidden.
- [x] ~~Reclassify browsing as READ (spec §31).~~ Fetching and observing is
      retrieval, not transmission; only `click` still confirms.
- [x] ~~`http`/`https` only.~~ Boundary carried over unchanged in `parseWebUrl`.
- [ ] **Typing into a page.** `browser.type`, `select`, `press` (spec §19) — the
      subsystem can read and click but cannot fill in a form. These are the
      tools that will need `external` permission, since a form submission does
      transmit the user's data.
- [ ] Download handling into the filesystem pipeline (spec §60).
- [ ] `browser.find` and `browser.upload` from the spec's §19 list.
- [ ] `browser.back`, `forward`, `refresh` — trivial, simply not yet needed.
- [ ] **Consent walls are read through, not dismissed.** In Europe Google
      renders results behind a cookie overlay; the agent reads the DOM
      underneath, so its answer is correct while the user's screen shows a
      consent prompt. The answer and the screen disagree, which is worth
      resolving — probably by reporting the overlay rather than by clicking it,
      since clicking consent on the user's behalf is their decision.
- [ ] **Sessions are not multiplexed.** One page handle, so a plan cannot work
      across two tabs. Fine today; a real limit for anything comparative.

## Phase 7 — Windows UI automation

**Status: windows and the controls inside them are both covered and confirmed
working end to end from typed natural language** — `desktop.snapshot`,
`findElement`, `invoke`, `setValue`, `click`, `type` and `pressKey` are wired,
registered, and (as of the `Planner.continue` fix above) actually reachable by
the planner across a real multi-step chain, not just by direct unit/live checks.
This status line was stale until 2026-08-22; the steps below were already marked
done.

- [x] ~~`window.{list,focus,close}` and `screen.getActiveWindow`~~ via `user32`
      P/Invoke through a constant PowerShell script (spec §15).
- [x] ~~"This window" resolves to the user's active window, never the agent's
      own~~ (spec §13). Walks the process ancestry, stopping before the session
      host so File Explorer is never mistaken for ours.
- [x] ~~**Step 1 — the sidecar skeleton.**~~ A long-lived Python process
      (`packages/core/python/samix_desktop`) speaking NDJSON over stdin/stdout,
      with `DesktopSidecar` as its client. Per-monitor-v2 DPI declared before UI
      Automation loads; COM in a single-threaded apartment; `ping`, `shutdown`,
      `cancel`, `stop`, and a bounded read-only `snapshot`. Lazy spawn, idle
      shutdown, one request in flight, crash-and-respawn to a ceiling of three,
      then degradation. Measured: 0.000% CPU over 300s idle, 41MB RSS, 66ms
      median snapshot of a small window.
- [ ] **Start-up is slower than the ~600ms the design assumed.** Six consecutive
      fresh spawns measured 455/554/670/684/688/898ms — median 684ms — and a
      genuinely cold start, immediately after a build with Defender scanning the
      venv, took **8,981ms**. Comfortably inside the tools' 30–40s timeouts, but
      the first desktop call in a session is something the user will feel, and
      the argument for lazy spawn rests on that cost being small. _Options:_
      trim the `uiautomation` import (it does work at import time we do not
      need), or start the sidecar on the first _window_ tool call rather than
      the first desktop one so the cost lands somewhere already slow. _Done
      when:_ a cold first call is under two seconds on this machine.
- [x] ~~**Step 2 — port the window tools onto it.**~~ `window.list`,
      `window.focus`, `window.close` and `screen.getActiveWindow` are unchanged
      in name, schema, confirmation and verification behaviour; only the back
      end moved, through the `WindowAutomation` seam. Measured on this machine:
      a repeat `window.list` went from **1,083ms to 3ms** (361x), and
      `screen.getActiveWindow` from 1,053ms to 2ms. `pnpm check:windows` now
      runs both back ends against the real desktop and diffs them field by
      field. Falling back is per call, not latched, so a transient sidecar
      failure does not condemn the session to five-second window queries.
- [x] ~~**Step 3 — `desktop.findElement`, `invoke`, `setValue`.**~~ The
      stale-ref guard refuses an action whose tree hash is stale or missing
      before it reaches the sidecar. Verification is by delta, not by echo:
      `setValue` reads the field back, `invoke` reads the toggle state rather
      than the structure hash, since most invokes (a plain button) never move
      it. The honesty rule holds even here — `pnpm check:desktop` presses a
      button wired to nothing and gets `unverified`, never `verified`.
      `setValue` on a read-only control is refused with `PATTERN_UNAVAILABLE`.
      Confirmed live against the fixture window, not just the unit suite.
- [x] ~~**Step 4 — mouse and keyboard.**~~ `desktop.click`, `desktop.type`,
      `desktop.pressKey` over `SendInput` — the last resort for a control with
      no pattern to call. An element-targeted click reuses `invoke`'s exact
      stale-ref guard and three-signal delta; a raw `(x, y)` click has nothing
      to check against, so `floor:raw-coordinates` confirms it in every mode,
      and `desktop.type`/`desktop.pressKey` report `unverified` unconditionally
      — there is no Value pattern to read back, by definition, or the action
      would have gone through `setValue` instead. Movement is interpolated over
      `cursorMoveMs` (real intermediate `WM_MOUSEMOVE` messages, not one
      teleporting `SetCursorPos` — hover and drag targets are computed from
      those, not the endpoint), and `maxActionsPerTask` is enforced in the
      executor as a hard fail before confirmation is even considered, never a
      prompt. Emergency stop now does what `Agent.emergencyStop()`'s comment
      always promised: releases whatever the sidecar is holding, on the reader
      thread, ahead of the cancellation token. The harder case — `stop` arriving
      mid-chord, after a modifier went down but before the tap — is closed by
      one lock in `input.py`'s `InputState` covering the OS call _and_ the
      bookkeeping as a single unit on both sides, so a release and a press can
      never interleave with the release landing first. Confirmed live:
      `pnpm check:desktop` toggles a checkbox by screen position and gets the
      same toggle evidence `invoke` does, types into a field then continues with
      no ref into whatever now has focus, and drives the action budget to its
      limit and back off. **Deferred, deliberately:** the target overlay.
      Different kind of work — a new transparent always-on-top Tauri window and
      an event channel through `sidecar.rs` — worth doing once the input
      plumbing above has been trusted on its own for a while.
- [ ] **Step 5** — `screen.capture` and vision as a metered fallback (§16, §18).
- [ ] **Step 6** — per-application recipes as declarative YAML data.
- [x] ~~Emergency stop must release synthetic input.~~ See Step 4 above —
      `releaseInputControl` is wired end to end, and the release-ordering race
      it depends on is what that entry's locking note is about.
- [ ] **The equivalence check cannot prove `isOwn` is right, only that both back
      ends agree.** On this machine both report zero own windows, because of the
      ConPTY limitation below, so the one field where a port could do real
      damage is the one field the live diff cannot exercise. The substitution
      rule itself is unit-tested directly (`resolveActive`), but confirming the
      ancestry walk needs a machine where the agent's console _is_ in its own
      process tree — a classic `conhost`, or the packaged Tauri build.
- [ ] **`isOwn` cannot see through ConPTY.** Launch the agent from a terminal
      that hosts the shell over ConPTY and the terminal window is in a different
      process tree, so it is indistinguishable from any other application.
      Development-only — a packaged build spawns the sidecar from the Tauri
      host, which _is_ the parent. Documented on `WindowInfo.isOwn`; the obvious
      workarounds (matching window titles, or `WindowsTerminal.exe`) would make
      the agent refuse to act on windows that really are the user's.
- [ ] **Windows 11 Notepad is unusable as a live-write fixture.** It is a
      single-instance tabbed Store app, so "launch a Notepad and close it
      afterwards" actually means "add a tab to the user's session, then kill the
      whole application with their unsaved work in it". `pnpm check:desktop`
      builds its own WinForms window instead
      (`scripts/lib/desktop-fixture.ps1`). Step 4's `pnpm dev:desktop` needs the
      same treatment, or a way to force a genuinely new Notepad process.
- [ ] **A browser snapshot returns the browser, not the page.** Chrome exposes
      its own chrome fully — measured at 38 controls including the address bar
      with its current value — but not page content, which stays behind the
      accessibility tree until a screen reader asks for it. That is fine: the
      browser has DOM-first tools from Phase 6. The planner needs to know to
      prefer them rather than snapshotting a browser window and concluding the
      page is empty.

## Phase 8 — WhatsApp

- [ ] Contact resolution with confidence scoring; **never guess** before an
      external action (spec §21, §94).
- [ ] Show the exact recipient and full message text, then require explicit
      approval before sending anything.
- [ ] Send verification: confirm the approved message appears in the intended
      conversation.
- [ ] Add task-level consent before any message text or contact details are sent
      to a hosted LLM for planning.

## Phase 9 — Memory

- [ ] SQLite + Drizzle at the reserved `paths.databaseFile`.
- [x] Replace `TaskManager`'s session-only history with atomic, bounded
      `tasks.json` persistence and user-initiated clearing.
- [x] Add a privacy purge for task records, diagnostic logs, audit records and
      cache files. Explain that local deletion cannot recall requests already
      sent to a provider.
- [ ] Add a private mode that avoids durable task history and verify how local
      browser and provider retention interact with it.
- [ ] Editable and deletable memories; never store secrets there (spec §24).

## Phase 10 — Developer tools

**Status: complete against spec §23's list.** `terminal.execute`, the git tools,
`project.detect`/`project.open` and `code.search`/`code.read`/ `code.edit` are
all done and confirmed live, driven by typed natural language, against the real
repository and a real file edit.

- [x] ~~`terminal.execute` behind `CommandPolicy` (spec §40).~~ Allow-listed
      bare executable names (`git`, `node`, `npm`, `pnpm`, `npx` by default),
      never a path, spawned with `shell: false` and an argv array so there is no
      string for a shell to reinterpret. `permission: 'system'` — the one level
      the permission engine never auto-approves in any mode, so every call is
      confirmed with the literal command and arguments shown first. A nonzero
      exit is reported as data (failing tests are a successful use of the tool),
      never a tool failure; only a genuine execution problem — not on the allow
      list, the executable does not exist, a timeout, the working directory
      doesn't exist — is. Timeout and output-byte cap are config-driven
      (`developer.terminal`) and live-updatable. _Not the same list as
      `app.launch`'s `NEVER_LAUNCHABLE`_ — found by writing the tests: that set
      also refuses `node.exe`/`python.exe`, which makes sense for launching a
      bare GUI-style app with no argument visibility, but wrongly blocks the
      exact commands this tool needs to allow, since every call here is
      confirmed with its arguments visible before running. `CommandPolicy` has
      its own floor (`NEVER_ALLOWED`) — real shells and standalone
      system-management binaries (`reg`, `diskpart`, `shutdown`, `cipher`,
      `certutil`, …) — that no config value can widen past.
- [x] ~~Git tools.~~ `git.status`, `git.diff`, `git.log`, `git.branch` — spec
      §22/§23's exact list. Dedicated `permission: 'read'` wrappers rather than
      routed through `terminal.execute`, on the same "APIs over pixels"
      reasoning the rest of the tool system uses: each runs one fixed git
      subcommand, so it can be a plain, unconfirmed read instead of a
      `'system'`-tier call. A nonzero exit ("not a git repository" outside one)
      is still `ok()` — git's own honest answer, not a tool error.
- [x] ~~`project.detect`.~~ Structural detection only — `package.json`,
      `Cargo.toml`, `pyproject.toml`/`requirements.txt`/`setup.py`, `go.mod`,
      `.csproj`/`.sln`, `.git` — no memory or name resolution, because nothing
      resolves "my SkoolConnect project" to a path yet (Phase 9). Reports every
      kind it finds, not just the first, for a repo that mixes toolchains —
      confirmed live against this repo itself (`node` + `pnpm` + its own `test`
      script, correctly, from the root `package.json`).
- [x] ~~`project.open`.~~ A narrow, deliberate exception to `app.launch`'s
      "never takes an argument" rule (spec keeps that invariant elsewhere):
      opens an editor _with_ the project folder, which is what "open my project"
      means and `app.launch` structurally cannot do. Reuses `app.launch`'s own
      `launchDetached`/`verifyRunning` rather than duplicating them.
- [x] ~~`code.search`.~~ Content search, distinct from `filesystem.search` (name
      search) — skips dependency/build directories and binary files by the same
      NUL-byte test `filesystem.readTextFile` uses.
- [x] ~~`code.read`.~~ Line-numbered output, optionally range-bounded, so a
      planner about to call `code.edit` has exact text with exact line numbers
      to quote back — not a duplicate of `filesystem.readTextFile`, which
      returns an unnumbered blob.
- [x] ~~`code.edit`.~~ The one tool here that writes, deliberately narrow: an
      exact, unique block of _existing_ text and its replacement, refused if the
      text is missing or ambiguous rather than guessing — the same contract
      Claude Code's own edit tool uses, for the same reason (forces whatever
      proposes the edit to have actually read the file, and bounds one call's
      damage to one located block). Cannot create a new file —
      `filesystem.writeTextFile` is still the missing tool for that. Verified by
      re-reading the file and comparing a hash of the expected content against
      what is actually on disk, not by trusting the write call not to have
      thrown. Confirmed live: "change the greeting from 'Hello, ' to 'Hi there,
      '" read the file, quoted the exact existing text back, asked for
      confirmation (`permission: 'write'`), and the file matched exactly
      afterwards.
- [ ] `git.branch` is read-only (`-vv`, listing only). Creating, switching or
      deleting a branch would need its own tool with its own confirmation story
      — deliberately not bundled in here.
- [ ] `code.edit` cannot create a new file (see above) — pairs naturally with
      the still-missing `filesystem.writeTextFile` (Phase 4).
- [ ] No enforcement that `code.edit` was preceded by a `code.read` of the same
      file in the same task. The exact-unique-match requirement already forces
      the caller to know the real text, which in practice requires having read
      it, but nothing _proves_ that the way Claude Code's own harness does.
      Worth revisiting only if this turns out to matter.

## Phase 11 — Vision

- [ ] Screenshot → vision model → **structured observation**, never direct
      action (spec §18).

## Phase 12 — Advanced autonomy

**Status: the scheduler is done and confirmed live** — a natural-language
instruction created a real schedule, the engine fired it unattended at the
target minute with no further input, and the fired task ran the full
plan/execute/verify pipeline and reported correctly. Local models/offline mode
is a separate, much larger undertaking (a new inference runtime) and is
explicitly what spec §99 says not to start with — deferred, not attempted.

- [x] ~~Scheduler (`scheduler.create`/`list`/`delete`, spec §57).~~ A schedule
      is a small structured recurrence (`daily` / `weekly` / `once` — never a
      cron string, which is an unnecessary place for an LLM or a person to be
      wrong) attached to a plain-language `instruction`. There is no separate
      "workflow" format: a scheduled job is planned fresh each time it runs,
      through the exact same loop a typed instruction goes through — "every
      morning, prepare my development environment" (spec §56) _is_ an
      instruction with a schedule on it, nothing more. Persisted to
      `schedules.json` (`SchedulerStore`), atomic writes and resilient loading
      mirroring `ConfigStore` exactly — a missing or corrupt file degrades
      rather than refusing to start. The engine (`Scheduler`) is in-process, not
      Windows Task Scheduler: the agent is already a long-lived event-loop
      process (system tray, spec §35), and a due job is just
      `agent.submit(instruction, 'schedule')` — reusing the whole
      plan/permission/verify pipeline rather than standing up a second one. One
      task at a time, same as everywhere else: a job due while the agent is
      already busy is skipped for that occurrence (not queued) and retried next
      tick. Confirmed live end to end: "Create a daily schedule called 'Live
      scheduler test' that runs at 07:27 and reports what operating system this
      computer is running" correctly split the name/instruction/time, created
      the schedule, and — with **no further input** — the job fired
      automatically at 07:27, ran `system.getInfo`, verified, and completed:
      "This computer is running Windows 11 Home."
- [x] ~~Unattended confirmation handling.~~ Spec §94 says the system must pause
      and wait for a human — but nobody is there to answer on a schedule. Found
      and fixed as part of this work: `Agent.confirmationGate` now checks
      `Task.source === 'schedule'` and rejects immediately with an honest reason
      ("this needed your confirmation, but the task ran unattended on a
      schedule") rather than either hanging forever or resolving to the generic
      "You declined this action.", which would misdescribe a run nobody saw. The
      safety property is unchanged: nothing that needed a human runs without
      one.
- [ ] Long-running tasks beyond the existing `taskTimeoutMs` / `maxStepsPerTask`
      / `maxContinuationRounds` bounds. Not a separate mechanism — a scheduled
      workflow that needs longer just needs those config values raised; no new
      infrastructure was built for this.
- [ ] `scheduler.create`'s `schedule` is a Zod discriminated union
      (`daily`/`weekly`/`once`). It projects fine to Gemini in practice
      (confirmed live), but discriminated unions are exactly the kind of
      construct `ai/json-schema.ts`'s allow-list can degrade rather than reject
      — worth an explicit unit test in that file's suite, not just the live
      confirmation here.
- [ ] Local models via Ollama/llama.cpp; offline mode. Deliberately not started
      — spec §99 lists "full offline LLM" under "what not to build first", and
      that reasoning has not expired just because more of the rest of the system
      now exists.

---

## Engineering debt to watch

- [ ] `Agent.summarise()` will need rework once plans exceed a handful of steps.
      It now reports verifier observations for up to three steps and falls back
      to a count beyond that, which is a threshold picked by eye.
- [ ] `hedge()` decides whether an unverified sentence already admits doubt with
      a regex over free text. It cannot produce an overclaim — the failure modes
      are a doubled hedge or none added to a sentence that had one — but a
      structured `Verification` field (`observed` / `unconfirmed`) would remove
      the guesswork entirely.
- [ ] `classifyResponse()` is an English word list. It will not recognise
      agreement in any other language, and will silently fall through to the
      planner — which is the safe direction, but it is not multilingual.
- [ ] The PowerShell script in `ui-automation.ts` is a template literal, so a
      backtick silently truncates it. TypeScript catches it today because the
      result does not compile; that is luck rather than design.
- [ ] `EventBus` is synchronous; if a handler ever does real work it will need a
      queue. Keep handlers trivial until then.
- [ ] Log rotation is size-based only; consider age-based retention.
- [ ] No integration test yet across the real stdio transport — the RPC router
      is covered, the pipe is not.
- [ ] Frontend has no component tests (blocked by the same esbuild issue).
