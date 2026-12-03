import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function environmentAssignment(name, value) {
  return value ? `${name}=${shellQuote(value)}` : null;
}

export function buildAddAccountScript({
  execPath,
  cliBin,
  projectRoot,
  alias = null,
  env = process.env,
}) {
  const assignments = [
    'ELECTRON_RUN_AS_NODE=1',
    environmentAssignment('CODEX_HOME', env.CODEX_HOME),
    environmentAssignment('CODEX_BIN', env.CODEX_BIN),
  ].filter(Boolean);
  const command = [
    ...assignments,
    shellQuote(execPath),
    shellQuote(cliBin),
    'add',
    '--keep-current',
    alias ? shellQuote(alias) : null,
  ]
    .filter(Boolean)
    .join(' ');

  return [
    '#!/bin/zsh -l',
    '',
    'cleanup() {',
    '  rm -f -- "$0"',
    '  rmdir -- "${0:h}" 2>/dev/null || true',
    '}',
    'trap cleanup EXIT',
    '',
    `cd ${shellQuote(projectRoot)} || exit 1`,
    command,
    'flow_exit_code=$?',
    'echo',
    'if (( flow_exit_code == 0 )); then',
    '  echo "codex-acct: account flow finished."',
    'else',
    '  echo "codex-acct: account flow failed (exit $flow_exit_code)."',
    'fi',
    'printf "Press any key to close this Terminal tab..."',
    'read -k 1',
    'echo',
    'exit "$flow_exit_code"',
    '',
  ].join('\n');
}

export function createTerminalCommandFile(script, { tempRoot = os.tmpdir() } = {}) {
  const directory = fs.mkdtempSync(path.join(tempRoot, 'codex-acct-'));
  const file = path.join(directory, 'add-account.command');
  fs.writeFileSync(file, script, { encoding: 'utf8', mode: 0o700 });
  return file;
}
