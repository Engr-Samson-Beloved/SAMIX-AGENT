#!/usr/bin/env node

import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

if (process.platform !== 'darwin') {
  process.stderr.write('check:mac-wake is only available on macOS.\n');
  process.exitCode = 1;
} else {
  const { stdout } = await execFileAsync('/usr/bin/pmset', ['-g', 'custom'], {
    shell: false,
    timeout: 10_000,
  });

  const wakeValues = [...stdout.matchAll(/^\s*womp\s+(\d+)\s*$/gim)].map((match) =>
    Number.parseInt(match[1], 10),
  );
  const wakeEnabled = wakeValues.length > 0 && wakeValues.every((value) => value === 1);
  const interfaceNames = Object.keys(os.networkInterfaces()).filter((name) =>
    /^[a-z0-9._-]+$/i.test(name),
  );
  const interfaces = (
    await Promise.all(
      interfaceNames.map(async (name) => {
        try {
          const { stdout: details } = await execFileAsync('/sbin/ifconfig', [name], {
            shell: false,
            timeout: 5_000,
          });
          if (!/^\s*status:\s*active\s*$/im.test(details)) return undefined;
          const mac = /^\s*ether\s+([0-9a-f:]{17})\s*$/im.exec(details)?.[1];
          const address = /^\s*inet\s+(\d+(?:\.\d+){3})\b/im.exec(details)?.[1];
          if (!mac || !address) return undefined;
          return { name, family: 'IPv4', address, mac };
        } catch {
          return undefined;
        }
      }),
    )
  ).filter((entry) => entry !== undefined);

  process.stdout.write('\nSAMIX macOS wake readiness\n\n');
  process.stdout.write(
    wakeEnabled
      ? '✓ Wake for network access is enabled for every reported power profile.\n'
      : '✕ Wake for network access is not enabled for every power profile.\n',
  );
  process.stdout.write(
    '  System Settings → Battery → Options → Wake for network access → Always\n\n',
  );

  if (interfaces.length === 0) {
    process.stdout.write('No active non-loopback network interface was found.\n');
  } else {
    process.stdout.write('Network identities to use in a same-LAN wake sender:\n');
    for (const entry of interfaces) {
      process.stdout.write(
        `  ${entry.name.padEnd(8)} ${entry.mac}  ${entry.family} ${entry.address}\n`,
      );
    }
  }

  process.stdout.write(
    '\nWake packets can wake sleep, not a fully shut-down Mac. For away-from-home wake, use an ' +
      'always-on trusted LAN relay; do not expose SAMIX directly with router port forwarding.\n',
  );
  if (!wakeEnabled) process.exitCode = 2;
}
