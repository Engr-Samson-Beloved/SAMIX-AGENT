# Using SAMIX Agent

Everything here has been run on this machine. Where something does not work yet,
it says so rather than describing an intention.

---

## 1. Setup

```powershell
cd C:\SAMIX-AI
pnpm install
pnpm build:packages
```

Put a [Google AI Studio key](https://aistudio.google.com/apikey) in `.env`:

```
GEMINI_API_KEY=AIza...
```

`.env` is gitignored, and the only thing that reads it refuses to activate under
`NODE_ENV=production`, so a packaged build cannot pick it up by accident. For
the packaged desktop app, enter the key in **Settings → Security**; SAMIX stores
it in the platform credential manager.

Without a key the agent still starts — it falls back to a deterministic planner,
handles a few fixed phrasings, and reports `llm: unavailable`.

---

## 2. Running it

```powershell
pnpm repl                                  # this is the way in today
pnpm repl -- --data-dir C:\Temp\scratch    # throwaway data dir while experimenting
```

The REPL spawns the compiled core exactly as the desktop host does. It is the
full agent — same planner, permissions, verification and audit trail. Only the
window is missing.

```
samix> what operating system am I running?
samix> find my three most recent PDFs
samix> open Chrome and search for the weather in Lagos
```

| Command                                         |                                      |
| ----------------------------------------------- | ------------------------------------ |
| `/status` `/tools` `/history` `/logs [n]`       | what it is and what it did           |
| `/mode safe\|controlled\|autonomous\|developer` | change how much it asks              |
| `/cancel` `/stop` `/quit`                       | stop the task, stop everything, exit |

Add `--verbose` for the core's own logs.

```powershell
pnpm tauri dev            # the desktop window
```

**If `vite` hangs and never prints anything**, esbuild's binary is corrupt. This
happened on the development machine and was misdiagnosed for a long time as a
Defender problem; it is not, and no exclusion fixes it. Check it directly:

```powershell
node_modules\.pnpm\@esbuild+win32-x64@*\node_modules\@esbuild\win32-x64\esbuild.exe --version
```

A healthy binary prints its version instantly and is about **11.7 MB**. The
broken one here was **533 KB**, was a 32-bit x86 image in a package that should
hold a 64-bit one, and hung forever with no output. All three Windows esbuild
packages held the _same_ wrong file, which is how you can tell it was corruption
rather than a platform mismatch. Repair it with:

```powershell
pnpm store prune
pnpm install --force
```

---

## 3. What it can do

46 tools. **⚠ = asks before it acts.**

| Ask for                                                                                      | Tools                                                                                                                  |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| **Machine** — _"what OS am I on?"_, _"what's using memory?"_                                 | `system.getInfo` `agent.getStatus` `process.list`                                                                      |
| **Files** — _"find my latest PDF"_, _"copy that to my Desktop"_                              | `filesystem.` `listDirectory` `search` `readTextFile` `getMetadata` `createDirectory` `copy` `move` `rename` `delete`⚠ |
| **Apps** — _"open Chrome"_, _"close Notepad"_                                                | `app.list` `app.launch` `app.close`⚠                                                                                   |
| **Web** — _"search for X"_, _"what does that page say?"_                                     | `browser.` `goto` `search` `scroll` `click`⚠ `extractText` `screenshot` `close`                                        |
| **Windows** — _"what am I looking at?"_, _"what window is active?"_, _"bring Excel forward"_ | `window.list` `window.focus` `window.close`⚠ `screen.getActiveWindow`                                                  |

**Files.** Say `desktop`, `downloads`, `documents`, `pictures`, `music`,
`videos` or `home` instead of a full path. `~` and `%APPDATA%` expand too.

**Web.** Drives a real Chrome over the DevTools protocol, so it can _read_ a
page, not just open one. It reports the address the page actually settled on, so
a redirect to a login wall is visible rather than reported as success.

**Which profile you get, and why you may be signed out.** Chrome 136 and later
refuse `--remote-debugging-port` outright whenever the profile is the default
one. This is a deliberate hardening change, and there is no flag that undoes it.
So the browser you are normally signed into **cannot be driven**, by this agent
or any other, and the workarounds that claim otherwise work by copying your
cookie and login databases — which this project refuses to do, and which its own
blocked-path rules forbid.

What happens instead: the agent keeps its own persistent Chrome profile under
`%APPDATA%\SamixAgent\cache\browser-profile`. **Sign in there once and it stays
signed in.** Until you do, searches run logged out, which is why Google
occasionally shows a CAPTCHA.

"Open Chrome" is different — that launches your ordinary Chrome, because nothing
needs to drive it. So the browser you asked for and the browser the agent
searches in are genuinely two different windows. The agent now says so; it used
to attach to its own leftover browser, report it as yours, and stay quiet.

**Windows.** _"This window"_ means the front window on **your** desktop, never
the agent's own console — if the agent's window has focus, the one behind it is
used and it says so. Ambiguity is handled by risk: _"focus the Chrome window"_
with two open takes the frontmost; _"close the Chrome window"_ refuses and asks
which.

**Mac.** Window list, focus and close use the bundled SAMIX Accessibility
helper. The first window request checks macOS Accessibility access. If macOS has
not granted it, allow **SAMIX Accessibility** under System Settings → Privacy &
Security → Accessibility, then restart SAMIX Agent. **Settings → Desktop
access** opens System Settings and repeats this path. This permission lets SAMIX
control desktop apps; it is separate from the AI key in Keychain. The helper
also supports control snapshots, semantic press and text entry, and
mouse/keyboard fallback. Launching an app and inspecting its window are separate
operations: when the launch succeeds but Accessibility is unavailable, SAMIX
keeps the launch result and stops before later UI actions. It remembers a
verified app/window target for the next task but never reuses an old screen
snapshot; it reads a fresh one before interacting. A repeatable live-app fixture
still needs validation in an unlocked desktop session.

**Windows.** Window operations use a long-lived UI Automation sidecar instead of
starting a PowerShell process for each call. If the sidecar can't start, the
PowerShell path answers instead and `/status` says which one you're on.

**Start at login on Mac.** In the packaged app, open **Settings → Interface**
and enable **Start at login**. macOS 13 or newer may ask you to approve SAMIX in
System Settings → General → Login Items. Development builds don't register a
login item.

---

## 4. What it cannot do yet

- **Voice.** macOS push-to-talk is available in this build. The first recording
  asks for microphone and speech-recognition permission. SAMIX requires
  on-device recognition, shows partial text, and stages the final transcript in
  the composer for review. Cancel discards it; it does not submit a task.
- **Typing into a page**, uploading, downloading. It reads, scrolls and clicks.
- **Live desktop fixture validation.** Mac window and control actions are
  implemented, but a repeatable visible-app fixture still needs validation in an
  unlocked GUI session. SAMIX cannot take a desktop screenshot yet; a screenshot
  request must not be reported as complete from a key press. Screen capture and
  vision fallback remain a separate Phase 3 gate.
- **WhatsApp or any messaging.** Phase 8.
- **Long-term conversational memory.** Task history survives restarts, and
  interrupted tasks are shown without replaying actions. Short conversational
  context and approved preferences do not yet survive a restart. Phase 4.
- **Running arbitrary commands or scripts.** `terminal.execute` is restricted to
  DEVELOPER mode and an explicit allowlist. `app.launch` refuses `cmd`,
  `powershell`, `wscript`, `certutil` and similar.
- **Creating a file with content.** Copy, move, rename and delete exist.

---

## 5. Safety

The part worth reading before you let it near real files.

| Mode                       | Behaviour                                                                         |
| -------------------------- | --------------------------------------------------------------------------------- |
| `safe`                     | reads only — every write, launch or search is refused                             |
| `controlled` **(default)** | reads and reversible writes run; irreversible, external and destructive ask first |
| `autonomous`               | writes run without asking; external and destructive still ask                     |
| `developer`                | same confirmations as controlled, plus dev-gated tools                            |

**Confirmation prompts** show what will happen, why, and the real arguments:

```
CONFIRMATION REQUIRED (destructive)
  Close the Invoices window. Any unsaved work in it may be lost.
  title: Invoices
  reply y =approve, a =approve rest, n =decline
```

**Computer observations get a separate provider prompt.** When the hosted model
needs results SAMIX read from the screen, a page, files or another tool, it asks
before sending those observations. The prompt names the provider, model and
content categories, without showing the observed contents. Approval lasts for
that provider and task; declining keeps the observations out of that request.
This does not change the provider's own retention policy. A local deterministic
command such as “Open Calculator” does not contact the provider.

Action confirmations still cover effects that reach other people or cannot be
undone. A provider-data prompt and an action prompt protect different things.

**Writes stay inside trusted folders** — Desktop, Documents, Downloads by
default (`security.trustedFolders`). Elsewhere it can read but not modify.
**Blocked paths beat trusted folders**: `.ssh`, `*.key`, `C:\Windows` and
similar are refused even inside one, and hidden from search and listings
entirely.

**Deletes are permanent** — no Recycle Bin. Always confirmed, and the prompt
names the exact path.

**Emergency stop:** `/stop`, or `Ctrl+Shift+Space` once the desktop shell runs.

### The honesty rule

Every action that changes something is re-checked by re-observing the world — a
copy is confirmed by stat-ing the destination against the source; a page load by
reading the address back out of the browser.

| Outcome            | Means                                                   | Sounds like                                                                                         |
| ------------------ | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| **verified**       | re-checked, and it happened                             | _"Done. The page is showing "GitHub" at github.com."_                                               |
| **not applicable** | a pure read — the answer _is_ the observation           | the result, stated plainly                                                                          |
| **unverified**     | it ran; the check couldn't settle it                    | _"Brought Excel forward — the front window is now something else, so it may not have taken focus."_ |
| **failed**         | the verifier disagreed with the tool. The verifier wins | reported as a failure                                                                               |

When anything is unverified, the language model is **not even asked** to write
the summary — enforced in `Agent.report()`, not by prompting. But a verified
result is allowed to sound like one: hedging work that plainly happened teaches
you to ignore the hedge.

**Follow-ups.** When it offers something — _"Chrome isn't running. Shall I open
it?"_ — it keeps the actual tool call. _"Yes"_ runs exactly what was offered.
Anything with new content in it (_"yes, but use Firefox"_) goes back to the
planner. Offers expire after ten minutes.

---

## 6. Files and checks

```
%APPDATA%\SamixAgent\
├── config.json       modes, trusted folders, models
├── logs\samix.log    diagnostics, rotated, secrets redacted
└── logs\audit.log    every tool run, including blocked and declined ones
```

```powershell
pnpm verify          # typecheck, lint, 352 tests, stdio smoke test
pnpm check:gemini    # are the pinned models still available?
pnpm check:llm       # synthetic tool-call probe (no host data is sent)
SAMIX_LLM_PROVIDER=freemodel pnpm check:llm  # same probe against FreeModel
pnpm dev:browser     # drives a real Chrome — opens a window
pnpm check:windows   # read-only; enumerates your actual desktop
pnpm check:desktop   # Windows live sidecar fixture
pnpm check:mac-accessibility # permission-only; no prompt or app interaction
pnpm check:mac-calculator -- --run # opens Calculator and verifies 2 + 2
```

The desktop checks run against the real machine on purpose. The Windows fixture
checks caught defects the unit suite could not: a search that read results
before they arrived, an agent that didn't recognise its own console, and a
coordinate bug that silently discarded every control in a window. The macOS
permission check is read-only; the Calculator check starts only after the
permission is already enabled.

`pnpm check:desktop` needs a Python environment built once with
`pnpm setup:desktop`. It is groundwork for the rest of Phase 7 and changes
nothing you can ask the agent to do yet (see §4); skipping it breaks nothing.

Run `pnpm check:gemini` periodically regardless — Google retires models without
warning, and the pinned ones are verified rather than assumed.
