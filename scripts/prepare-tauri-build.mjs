#!/usr/bin/env node
/**
 * Build every local frontend/runtime input needed by Tauri without going
 * through Corepack. This keeps packaged builds usable when the pinned pnpm
 * version cannot be downloaded by the build host.
 */

import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const node = process.execPath;
const tsc = path.join(root, 'node_modules/typescript/bin/tsc');
const desktopDir = path.join(root, 'apps/desktop');
const desktopTsc = path.join(desktopDir, 'node_modules/typescript/bin/tsc');
const vite = path.join(desktopDir, 'node_modules/vite/bin/vite.js');

function run(command, args, cwd = root) {
  execFileSync(command, args, { cwd, stdio: 'inherit' });
}

run(node, [tsc, '-b', 'packages/shared', 'packages/core']);
run(node, [path.join(root, 'scripts/prepare-tauri-runtime.mjs')]);
run(node, [desktopTsc, '--noEmit', '-p', 'tsconfig.json'], desktopDir);
run(node, [vite, 'build'], desktopDir);
