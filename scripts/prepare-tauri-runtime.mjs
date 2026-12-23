#!/usr/bin/env node
/**
 * Stage the Node runtime and core dependencies that a packaged Tauri app needs.
 * The `.app` must launch without relying on Homebrew, pnpm, or a checkout being
 * present on the user's Mac.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const coreDir = path.join(root, 'packages/core');
const sharedDir = path.join(root, 'packages/shared');
const resourcesDir = path.join(root, 'apps/desktop/src-tauri/target/runtime-resources');
const packagedCoreDir = path.join(resourcesDir, 'core');
const packagedNodeDir = path.join(resourcesDir, 'node');
const packagedMacDir = path.join(resourcesDir, 'mac');

fs.rmSync(packagedCoreDir, { recursive: true, force: true });
fs.rmSync(packagedNodeDir, { recursive: true, force: true });
fs.mkdirSync(packagedCoreDir, { recursive: true });

fs.cpSync(path.join(coreDir, 'dist'), packagedCoreDir, { recursive: true });
fs.copyFileSync(path.join(coreDir, 'package.json'), path.join(packagedCoreDir, 'package.json'));

const sharedTarget = path.join(packagedCoreDir, 'node_modules/@samix/shared');
fs.mkdirSync(sharedTarget, { recursive: true });
fs.copyFileSync(path.join(sharedDir, 'package.json'), path.join(sharedTarget, 'package.json'));
fs.cpSync(path.join(sharedDir, 'dist'), path.join(sharedTarget, 'dist'), { recursive: true });

for (const dependency of ['playwright-core', 'zod']) {
  const source = fs.realpathSync(path.join(coreDir, 'node_modules', dependency));
  fs.cpSync(source, path.join(packagedCoreDir, 'node_modules', dependency), { recursive: true });
}

const windows = process.platform === 'win32';
const nodePath = windows
  ? path.join(packagedNodeDir, 'node.exe')
  : path.join(packagedNodeDir, 'bin/node');
fs.mkdirSync(path.dirname(nodePath), { recursive: true });
fs.copyFileSync(fs.realpathSync(process.execPath), nodePath);
if (!windows) fs.chmodSync(nodePath, 0o755);

if (process.platform === 'darwin') {
  const source = path.join(root, 'packages/core/native/macos/samix-accessibility.swift');
  const helperApp = path.join(packagedMacDir, 'SamixAccessibility.app');
  const macOSDir = path.join(helperApp, 'Contents/MacOS');
  const output = path.join(macOSDir, 'samix-accessibility');
  const moduleCache = path.join(path.dirname(resourcesDir), 'swift-module-cache');
  fs.rmSync(helperApp, { recursive: true, force: true });
  fs.mkdirSync(macOSDir, { recursive: true });
  fs.mkdirSync(moduleCache, { recursive: true });
  execFileSync(
    'xcrun',
    [
      'swiftc',
      '-O',
      '-module-cache-path',
      moduleCache,
      '-framework',
      'AppKit',
      '-framework',
      'ApplicationServices',
      '-framework',
      'CoreGraphics',
      source,
      '-o',
      output,
    ],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        SWIFT_MODULE_CACHE_PATH: moduleCache,
        CLANG_MODULE_CACHE_PATH: moduleCache,
      },
    },
  );
  fs.writeFileSync(
    path.join(helperApp, 'Contents/Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n` +
      `<plist version="1.0"><dict>\n` +
      `<key>CFBundleDisplayName</key><string>SAMIX Accessibility</string>\n` +
      `<key>CFBundleExecutable</key><string>samix-accessibility</string>\n` +
      `<key>CFBundleIdentifier</key><string>tech.samix.agent.accessibility</string>\n` +
      `<key>CFBundleName</key><string>SAMIX Accessibility</string>\n` +
      `<key>CFBundlePackageType</key><string>APPL</string>\n` +
      `<key>CFBundleShortVersionString</key><string>0.1.0</string>\n` +
      `<key>CFBundleVersion</key><string>1</string>\n` +
      `<key>LSUIElement</key><true/>\n` +
      `</dict></plist>\n`,
  );
  fs.chmodSync(output, 0o755);
  execFileSync(
    'codesign',
    [
      '--force',
      '--deep',
      '--options',
      'runtime',
      '--sign',
      process.env['APPLE_SIGNING_IDENTITY'] ?? '-',
      helperApp,
    ],
    { stdio: 'inherit' },
  );
  console.log('Compiled the SAMIX Accessibility helper app.');

  const voiceSource = path.join(root, 'packages/core/native/macos/samix-voice.swift');
  const voiceApp = path.join(packagedMacDir, 'SamixVoice.app');
  const voiceMacOSDir = path.join(voiceApp, 'Contents/MacOS');
  const voiceOutput = path.join(voiceMacOSDir, 'samix-voice');
  fs.rmSync(voiceApp, { recursive: true, force: true });
  fs.mkdirSync(voiceMacOSDir, { recursive: true });
  execFileSync(
    'xcrun',
    [
      'swiftc',
      '-O',
      '-module-cache-path',
      moduleCache,
      '-framework',
      'AVFoundation',
      '-framework',
      'Speech',
      voiceSource,
      '-o',
      voiceOutput,
    ],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        SWIFT_MODULE_CACHE_PATH: moduleCache,
        CLANG_MODULE_CACHE_PATH: moduleCache,
      },
    },
  );
  fs.writeFileSync(
    path.join(voiceApp, 'Contents/Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n` +
      `<plist version="1.0"><dict>\n` +
      `<key>CFBundleDisplayName</key><string>SAMIX Voice</string>\n` +
      `<key>CFBundleExecutable</key><string>samix-voice</string>\n` +
      `<key>CFBundleIdentifier</key><string>tech.samix.agent.voice</string>\n` +
      `<key>CFBundleName</key><string>SAMIX Voice</string>\n` +
      `<key>CFBundlePackageType</key><string>APPL</string>\n` +
      `<key>CFBundleShortVersionString</key><string>0.1.0</string>\n` +
      `<key>CFBundleVersion</key><string>1</string>\n` +
      `<key>LSUIElement</key><true/>\n` +
      `<key>NSMicrophoneUsageDescription</key><string>SAMIX uses the microphone only while you hold the push-to-talk control. Audio is processed on this Mac and is not saved.</string>\n` +
      `<key>NSSpeechRecognitionUsageDescription</key><string>SAMIX transcribes your push-to-talk request on this Mac. It does not send audio to a model provider.</string>\n` +
      `</dict></plist>\n`,
  );
  fs.chmodSync(voiceOutput, 0o755);
  execFileSync(
    'codesign',
    [
      '--force',
      '--deep',
      '--options',
      'runtime',
      '--sign',
      process.env['APPLE_SIGNING_IDENTITY'] ?? '-',
      voiceApp,
    ],
    { stdio: 'inherit' },
  );
  console.log('Compiled the local SAMIX Voice helper app.');
}

console.log(
  `Staged bundled Node ${process.version} and core dependencies for ${process.platform}.`,
);
