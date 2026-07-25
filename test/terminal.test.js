import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildAddAccountScript,
  createTerminalCommandFile,
  shellQuote,
} from '../src/terminal.js';

test('shellQuote safely quotes apostrophes', () => {
  assert.equal(shellQuote("/tmp/user's app"), "'/tmp/user'\\''s app'");
});

test('add-account launcher uses Electron as Node and preserves explicit overrides', () => {
  const script = buildAddAccountScript({
    execPath: '/Applications/Codex Acct.app/Contents/MacOS/Codex Acct',
    cliBin: "/Applications/Codex Acct.app/Contents/Resources/app/bin/codex-acct.js",
    projectRoot: '/Applications/Codex Acct.app/Contents/Resources/app',
    env: {
      CODEX_HOME: "/tmp/user's codex",
      CODEX_BIN: '/Applications/ChatGPT.app/Contents/Resources/codex',
    },
  });

  assert.match(script, /^#!\/bin\/zsh -l/m);
  assert.match(script, /ELECTRON_RUN_AS_NODE=1/);
  assert.match(script, /CODEX_HOME='\/tmp\/user'\\''s codex'/);
  assert.match(script, /CODEX_BIN='\/Applications\/ChatGPT\.app\/Contents\/Resources\/codex'/);
  assert.match(script, /add --keep-current/);
  assert.doesNotMatch(script, /\/usr\/bin\/env node/);
});

test('add-account launcher can replace a specific saved alias during re-login', () => {
  const script = buildAddAccountScript({
    execPath: '/Applications/Codex Acct.app/Contents/MacOS/Codex Acct',
    cliBin: '/Applications/Codex Acct.app/Contents/Resources/app/bin/codex-acct.js',
    projectRoot: '/Applications/Codex Acct.app/Contents/Resources/app',
    alias: 'admin.oo-2',
    env: {},
  });

  assert.match(script, /add --keep-current 'admin\.oo-2'/);
});

test('createTerminalCommandFile writes a private executable command file', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-acct-terminal-test-'));
  try {
    const file = createTerminalCommandFile('#!/bin/zsh\nexit 0\n', { tempRoot });
    assert.equal(fs.readFileSync(file, 'utf8'), '#!/bin/zsh\nexit 0\n');
    assert.equal(fs.statSync(file).mode & 0o777, 0o700);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
