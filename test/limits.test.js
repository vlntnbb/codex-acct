import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  codexUsageUrl,
  displayWindows,
  distinctDisplayWindows,
  fetchAccountLimitStatus,
  isAuthenticationError,
  rateLimitSnapshotsFromPayload,
} from '../src/limits.js';

import { authFilePath, codexHome } from '../src/config.js';
import { registerAccount } from '../src/accounts.js';
import { makeChatgptAuth } from './helpers.js';

async function withTempHome(run) {
  const previous = process.env.CODEX_HOME;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-acct-limits-test-'));
  process.env.CODEX_HOME = dir;
  try {
    fs.mkdirSync(codexHome(), { recursive: true });
    return await run(dir);
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('codexUsageUrl uses ChatGPT wham path for backend-api bases', () => {
  assert.equal(codexUsageUrl('https://chatgpt.com/backend-api'), 'https://chatgpt.com/backend-api/wham/usage');
  assert.equal(codexUsageUrl('https://example.test'), 'https://example.test/api/codex/usage');
});

test('isAuthenticationError recognizes expired login failures', () => {
  assert.equal(isAuthenticationError('token refresh failed with 401'), true);
  assert.equal(isAuthenticationError('refresh token is missing'), true);
  assert.equal(isAuthenticationError('request timed out'), false);
});

test('rateLimitSnapshotsFromPayload maps primary, weekly and additional limits', () => {
  const payload = {
    plan_type: 'prolite',
    rate_limit: {
      allowed: true,
      limit_reached: false,
      primary_window: {
        used_percent: 24,
        limit_window_seconds: 18000,
        reset_at: 1781737333,
      },
      secondary_window: {
        used_percent: 13,
        limit_window_seconds: 604800,
        reset_at: 1782306104,
      },
    },
    additional_rate_limits: [
      {
        limit_name: 'GPT-5.3-Codex-Spark',
        metered_feature: 'codex_bengalfox',
        rate_limit: {
          primary_window: {
            used_percent: 0,
            limit_window_seconds: 18000,
            reset_at: 1781739733,
          },
        },
      },
    ],
    credits: {
      has_credits: false,
      unlimited: false,
      balance: '0',
    },
    rate_limit_reset_credits: { available_count: 1 },
  };

  const snapshots = rateLimitSnapshotsFromPayload(payload);
  assert.equal(snapshots.length, 2);
  assert.equal(snapshots[0].limitId, 'codex');
  assert.equal(snapshots[0].primary.windowDurationMins, 300);
  assert.equal(snapshots[0].primary.remainingPercent, 76);
  assert.equal(snapshots[0].secondary.windowDurationMins, 10080);
  assert.equal(snapshots[0].secondary.remainingPercent, 87);
  assert.equal(snapshots[1].limitId, 'codex_bengalfox');

  const windows = displayWindows(snapshots[0]);
  assert.equal(windows.fiveHour.remainingPercent, 76);
  assert.equal(windows.weekly.remainingPercent, 87);
  assert.equal(windows.primary.remainingPercent, 76);
});

test('displayWindows only promotes 5h and weekly windows', () => {
  const [snapshot] = rateLimitSnapshotsFromPayload({
    plan_type: 'pro',
    rate_limit: {
      primary_window: {
        used_percent: 42,
        limit_window_seconds: 3600,
        reset_at: 1735689720,
      },
      secondary_window: {
        used_percent: 5,
        limit_window_seconds: 86400,
        reset_at: 1735693200,
      },
    },
  });

  const windows = displayWindows(snapshot);
  assert.equal(windows.fiveHour, null);
  assert.equal(windows.weekly, null);
  assert.equal(windows.secondary.remainingPercent, 95);
});

test('distinctDisplayWindows does not repeat a weekly primary window', () => {
  const [snapshot] = rateLimitSnapshotsFromPayload({
    plan_type: 'pro',
    rate_limit: {
      primary_window: {
        used_percent: 0,
        limit_window_seconds: 604800,
        reset_at: 1784487563,
      },
    },
  });

  const entries = distinctDisplayWindows(displayWindows(snapshot));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, 'weekly');
  assert.equal(entries[0].window.remainingPercent, 100);
});

test('distinctDisplayWindows keeps separate 5h and weekly windows', () => {
  const [snapshot] = rateLimitSnapshotsFromPayload({
    rate_limit: {
      primary_window: {
        used_percent: 24,
        limit_window_seconds: 18000,
        reset_at: 1781737333,
      },
      secondary_window: {
        used_percent: 13,
        limit_window_seconds: 604800,
        reset_at: 1782306104,
      },
    },
  });

  const entries = distinctDisplayWindows(displayWindows(snapshot));
  assert.deepEqual(entries.map((entry) => entry.kind), ['fiveHour', 'weekly']);
});

test('active account limit checks use live auth without rotating its refresh token', async () => {
  await withTempHome(async () => {
    const snapshot = makeChatgptAuth({ email: 'a@x.io', accountId: 'acc-a' });
    snapshot.tokens.access_token = 'snapshot-access';
    snapshot.tokens.refresh_token = 'snapshot-refresh';
    const live = structuredClone(snapshot);
    live.tokens.access_token = 'live-access';
    live.tokens.refresh_token = 'live-refresh';
    registerAccount('work', { authData: snapshot });
    fs.writeFileSync(authFilePath(), JSON.stringify(live));
    const requests = [];

    const status = await fetchAccountLimitStatus(
      {
        alias: 'work',
        email: 'a@x.io',
        plan: 'pro',
        accountId: 'acc-a',
        isActive: true,
        isDefault: true,
      },
      {
        forceRefresh: true,
        async fetchImpl(url, options) {
          requests.push({ url, options });
          return {
            ok: true,
            status: 200,
            async text() {
              return JSON.stringify({
                account_id: 'acc-a',
                rate_limit: {
                  primary_window: { used_percent: 25, limit_window_seconds: 18000 },
                },
              });
            },
          };
        },
      },
    );

    assert.equal(status.error, null);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].options.headers.authorization, 'Bearer live-access');
    assert.equal(requests[0].options.method, undefined);
  });
});
