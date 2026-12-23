# macOS + iPhone architecture

SAMIX now treats macOS as a first-class host, not as a Windows build with a
different installer. The portable agent loop, permissions, verification,
filesystem, browser, developer tools and scheduler are shared. Native computer
control is selected per platform.

## Two channels, because sleep changes the problem

An iPhone command and a wake request cannot use the same transport:

```text
Mac awake:  iPhone PWA -> authenticated private HTTPS -> SAMIX phone gateway
                                                     -> RpcRouter -> Agent

Mac asleep: iPhone or always-on LAN relay -> Wake-on-LAN packet -> Mac wakes
              then the authenticated command channel reconnects
```

A sleeping Mac cannot run SAMIX's HTTP server, validate a device token, plan a
task or return events. Wake-on-LAN is therefore allowed to do exactly one thing:
wake the machine. It must never carry an agent instruction.

Apple exposes **Wake for network access** under Battery > Options on a Mac
laptop, or Energy on a desktop Mac. Wake support still depends on the Mac,
power/network state and local network. It wakes sleep; it does not boot a fully
shut-down Mac.

Run `pnpm check:mac-wake` on the Mac to inspect the current wake setting and
print the active network identities needed by a same-LAN wake sender.

For the first release, same-LAN wake is the supported path. Away-from-home wake
requires an always-on trusted relay (for example a router or home automation
host) or a private overlay network that supports it. Do not port-forward a SAMIX
command server or an unauthenticated Wake-on-LAN endpoint to the internet.

## Phone command gateway requirements

The phone gateway is opt-in and disabled by default. Its loopback server,
pairing flow, mobile page and Settings controls are implemented. It reuses the
closed `RpcRouter` method set; it does not add a generic tool or shell endpoint.
End-to-end use from a real iPhone is still an acceptance gate.

- Pair one phone locally with a short-lived, one-time code shown on the Mac.
- Generate a random per-device bearer token. Store only its SHA-256 hash in the
  private `phone-devices.json` file with mode `0600`; return the raw token once
  to the phone. The phone keeps it in its browser's local storage and sends it
  in an authorization header, never in a URL or `config.json`.
- Bind only to `127.0.0.1`. For remote access, use private HTTPS through a
  private overlay such as Tailscale Serve; never use Funnel or public port
  forwarding. The app currently shows the Serve command but does not install or
  configure Tailscale for the user.
- Submit natural-language instructions through `task.submit`; the phone never
  invokes a tool directly.
- Stream task events and confirmation prompts back to the paired phone.
- Keep destructive, external, system, dangerous-control and raw-coordinate
  confirmation floors unchanged. Remote origin must not imply approval.
- Expose emergency stop prominently and revoke a paired phone immediately.
- Rate-limit requests, cap bodies, record pair/revoke device ids at audit level,
  and never log tokens.

The local gateway integration tests cover pairing, one-time code use, token
hashing and file permissions, authentication, the closed RPC allowlist, event
stream headers, request limits and revocation. The current Mac does not have the
Tailscale CLI installed, so an iPhone connection has not yet been exercised.

## macOS native-control providers

The first port slice is implemented in the core:

- application discovery from `/Applications`, `/System/Applications` and the
  user's `Applications` folder;
- normal LaunchServices opening of discovered `.app` bundles;
- process listing, launch verification and graceful termination requests;
- platform-neutral Windows-path security checks, so release tooling can verify
  the Windows deny rules from a Mac;
- macOS-compatible Tauri bundle selection and bundled Node lookup.

The native, bundled Accessibility helper now supports window identity,
discovery, focus and close plus bounded control snapshots, element search,
semantic press/toggle and writable text values. It returns the same stale-tree
hash and result shapes used by the Windows tools. Quartz mouse and keyboard
fallback is enabled for Mac controls that lack semantic patterns. The helper
reads Stop while actions run, cancels the active operation, and releases only
keys or buttons it recorded as pressed. Its packaged smoke probe verifies that
control path without sending real input. A visible-app fixture run is still
needed to verify actual window targeting, typing and final state. Screen capture
is a separate, explicitly granted permission and remains a metered vision
fallback.

## Delivery order

1. Package and launch the Mac app; verify app/process tools live.
2. Add the macOS Accessibility window/element provider and permission status.
3. Add the paired phone gateway on a private HTTPS network.
4. Add same-LAN Wake-on-LAN setup and an iPhone Shortcut/app action.
5. Add screen capture/vision only after the structured Accessibility path.
