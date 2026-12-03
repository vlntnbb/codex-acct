import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  codexBinary,
  codexProcessNamesToTerminate,
  isCodexDesktopRunning,
  openCodexDesktop,
  quitCodexDesktopGracefully,
  runCodexLoginIsolated,
} from '../src/codex.js';

test('codexBinary honors an explicit CODEX_BIN', () => {
  assert.equal(
    codexBinary({
      env: { CODEX_BIN: '/custom/codex' },
      platform: 'darwin',
      fileExists: () => true,
    }),
    '/custom/codex',
  );
});

test('codexBinary prefers the CLI bundled with the current Codex app on macOS', () => {
  assert.equal(
    codexBinary({ env: {}, platform: 'darwin', fileExists: () => true }),
    '/Applications/Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
  );
});

test('codexBinary uses the legacy ChatGPT app CLI when the current app CLI is unavailable', () => {
  assert.equal(
    codexBinary({
      env: {},
      platform: 'darwin',
      fileExists: (file) => file === '/Applications/ChatGPT.app/Contents/Resources/codex',
    }),
    '/Applications/ChatGPT.app/Contents/Resources/codex',
  );
});

test('codexBinary falls back to PATH when no bundled CLI is available', () => {
  assert.equal(codexBinary({ env: {}, platform: 'linux', fileExists: () => false }), 'codex');
});

test('codexProcessNamesToTerminate does not include macOS desktop app by default', () => {
  assert.deepEqual(codexProcessNamesToTerminate({ platform: 'darwin' }), ['codex']);
});

test('codexProcessNamesToTerminate can include macOS desktop app explicitly', () => {
  assert.deepEqual(codexProcessNamesToTerminate({ platform: 'darwin', includeDesktop: true }), [
    'codex',
    'ChatGPT',
    'Codex',
  ]);
});

test('codexProcessNamesToTerminate uses Windows executable name', () => {
  assert.deepEqual(codexProcessNamesToTerminate({ platform: 'win32', includeDesktop: true }), ['codex.exe']);
});

test('isCodexDesktopRunning detects the renamed ChatGPT process', () => {
  const processNames = [];
  const spawn = (_command, args) => {
    processNames.push(args[1]);
    return args[1] === 'ChatGPT' ? { status: 0, stdout: '999999\n' } : { status: 1, stdout: '' };
  };

  assert.equal(isCodexDesktopRunning({ platform: 'darwin', spawn }), true);
  assert.deepEqual(processNames, ['ChatGPT']);
});

test('quitCodexDesktopGracefully targets the stable ChatGPT bundle id', () => {
  const calls = [];
  const spawn = (command, args) => {
    calls.push([command, args]);
    if (command === 'pgrep') {
      return args[1] === 'ChatGPT' ? { status: 0, stdout: '999999\n' } : { status: 1, stdout: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  };

  const result = quitCodexDesktopGracefully({ platform: 'darwin', spawn, timeoutMs: 0 });
  assert.equal(result.wasRunning, true);
  assert.equal(result.quitRequested, true);
  assert.equal(result.exited, true);
  assert.deepEqual(calls.at(-1), [
    'osascript',
    ['-e', 'tell application id "com.openai.codex" to quit'],
  ]);
});

test('openCodexDesktop targets the stable ChatGPT bundle id', () => {
  const calls = [];
  const spawn = (command, args) => {
    calls.push([command, args]);
    return { status: 0, stdout: '', stderr: '' };
  };

  assert.equal(openCodexDesktop({ platform: 'darwin', spawn }).opened, true);
  assert.deepEqual(calls, [['open', ['-b', 'com.openai.codex']]]);
});

test('runCodexLoginIsolated logs in without exposing the current Codex home', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-acct-test-'));
  const currentHome = path.join(tempRoot, 'current');
  fs.mkdirSync(currentHome);
  fs.writeFileSync(path.join(currentHome, 'auth.json'), '{"current":true}\n');
  let isolatedHome = null;

  try {
    const result = runCodexLoginIsolated([], {
      env: { CODEX_HOME: currentHome },
      platform: 'linux',
      fileExists: () => false,
      tempRoot,
      spawn(_command, args, options) {
        isolatedHome = options.env.CODEX_HOME;
        assert.notEqual(isolatedHome, currentHome);
        assert.deepEqual(args.slice(-2), ['-c', 'cli_auth_credentials_store=file']);
        fs.writeFileSync(path.join(isolatedHome, 'auth.json'), '{"isolated":true}\n');
        return { status: 0 };
      },
    });

    assert.deepEqual(result.auth, { isolated: true });
    assert.equal(fs.readFileSync(path.join(currentHome, 'auth.json'), 'utf8'), '{"current":true}\n');
    assert.equal(fs.existsSync(isolatedHome), false);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
