import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore, createStoreFromEnv, createUpstashStore } from '../src/store.js';

/** Minimal in-memory Upstash REST emulator to verify wire commands and TTLs. */
function makeFakeUpstash({ now }) {
  /** @type {Map<string, { value: unknown, expiresAt: number | null }>} */
  const db = new Map();
  const seen = [];

  const getEntry = (k) => {
    const entry = db.get(k);
    if (!entry) return null;
    if (entry.expiresAt !== null && now() >= entry.expiresAt) {
      db.delete(k);
      return null;
    }
    return entry;
  };

  const exec = (cmd) => {
    seen.push(cmd);
    const [op, key, ...rest] = cmd;
    switch (op) {
      case 'GET':
        return getEntry(key)?.value ?? null;
      case 'GETDEL': {
        const entry = getEntry(key);
        if (!entry) return null;
        db.delete(key);
        return entry.value;
      }
      case 'MGET': {
        const keys = [key, ...rest];
        return keys.map((k) => getEntry(k)?.value ?? null);
      }
      case 'SET': {
        const [val, flag, ms] = rest;
        const expiresAt = flag === 'PX' ? now() + Number(ms) : null;
        db.set(key, { value: val, expiresAt });
        return 'OK';
      }
      case 'DEL':
        return db.delete(key) ? 1 : 0;
      case 'INCR': {
        const existing = getEntry(key);
        const next = (existing ? Number(existing.value) : 0) + 1;
        db.set(key, { value: String(next), expiresAt: existing?.expiresAt ?? null });
        return next;
      }
      case 'PEXPIRE': {
        const existing = getEntry(key);
        if (!existing) return 0;
        existing.expiresAt = now() + Number(rest[0]);
        return 1;
      }
      case 'PTTL': {
        const existing = getEntry(key);
        if (!existing) return -2;
        if (existing.expiresAt === null) return -1;
        return Math.max(0, existing.expiresAt - now());
      }
      case 'LPUSH': {
        const existing = getEntry(key);
        const arr = Array.isArray(existing?.value) ? existing.value : [];
        arr.unshift(...rest);
        db.set(key, { value: arr, expiresAt: null });
        return arr.length;
      }
      case 'LTRIM': {
        const existing = getEntry(key);
        if (!existing || !Array.isArray(existing.value)) return 'OK';
        const start = Number(rest[0]);
        const stop = Number(rest[1]);
        existing.value = existing.value.slice(start, stop + 1);
        return 'OK';
      }
      case 'LRANGE': {
        const existing = getEntry(key);
        if (!existing || !Array.isArray(existing.value)) return [];
        const start = Number(rest[0]);
        const stop = Number(rest[1]);
        return existing.value.slice(start, stop + 1);
      }
      case 'EVAL': {
        // Emulates the atomic Lua scripts used by createUpstashStore (dispatch by marker comment).
        const script = key;
        const numKeys = Number(rest[0]);
        const keys = rest.slice(1, 1 + numKeys);
        const argv = rest.slice(1 + numKeys);

        if (script.includes('otp:attempt_challenge')) {
          const entry = getEntry(keys[0]);
          if (!entry) return ['missing'];
          const rec = JSON.parse(entry.value);
          if (Number(argv[1]) > Number(rec.expiresAt)) {
            db.delete(keys[0]);
            return ['expired', entry.value];
          }
          if (rec.hashHex === argv[0]) {
            db.delete(keys[0]);
            return ['ok', entry.value];
          }
          rec.attempts = (Number(rec.attempts) || 0) + 1;
          const encoded = JSON.stringify(rec);
          if (rec.attempts >= Number(argv[2])) {
            db.delete(keys[0]);
            return ['exhausted', encoded];
          }
          entry.value = encoded;
          return ['wrong', encoded];
        }

        if (script.includes('otp:sliding_limit')) {
          const targetKey = keys[0];
          const nowMs = Number(argv[0]);
          const windowMs = Number(argv[1]);
          const limit = Number(argv[2]);
          const member = String(argv[3]);
          const existing = getEntry(targetKey);
          let entries = Array.isArray(existing?.value) ? existing.value : [];
          entries = entries.filter((e) => e.score > nowMs - windowMs);
          if (entries.length >= limit) {
            entries.sort((a, b) => a.score - b.score);
            const wait = Math.max(1, entries[0].score + windowMs - nowMs);
            db.set(targetKey, { value: entries, expiresAt: existing?.expiresAt ?? now() + windowMs });
            return [0, entries.length, wait];
          }
          entries.push({ score: nowMs, member });
          db.set(targetKey, { value: entries, expiresAt: now() + windowMs });
          return [1, entries.length, windowMs];
        }

        if (script.includes('otp:sliding_release')) {
          const targetKey = keys[0];
          const existing = getEntry(targetKey);
          if (!existing || !Array.isArray(existing.value) || existing.value.length === 0) return 0;
          existing.value.sort((a, b) => a.score - b.score || a.member.localeCompare(b.member));
          existing.value.pop();
          return 1;
        }

        // otp:incr_expire — atomic INCR + PEXPIRE + PTTL
        const targetKey = keys[0];
        const windowMs = Number(argv[0]);
        const existing = getEntry(targetKey);
        if (!existing) {
          db.set(targetKey, { value: '1', expiresAt: now() + windowMs });
          return [1, windowMs];
        }
        const next = Number(existing.value) + 1;
        let ttl = existing.expiresAt === null ? -1 : existing.expiresAt - now();
        if (ttl < 0) {
          existing.expiresAt = now() + windowMs;
          ttl = windowMs;
        }
        existing.value = String(next);
        return [next, ttl];
      }
      default:
        throw new Error(`Unsupported command ${op}`);
    }
  };

  const fetchImpl = async (url, init) => {
    assert.equal(init.headers.Authorization, 'Bearer secret-token');
    const body = JSON.parse(init.body);
    if (url.endsWith('/pipeline')) {
      return {
        ok: true,
        status: 200,
        json: async () => body.map((c) => ({ result: exec(c) })),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ result: exec(body) }),
    };
  };

  return { fetchImpl, seen };
}

test('createUpstashStore stores OTPs with PX TTL, tracks failures, logs and enforces limits', async () => {
  let clock = 1_000_000;
  const now = () => clock;
  const { fetchImpl } = makeFakeUpstash({ now });
  const store = createUpstashStore({
    url: 'https://fake.upstash.io/',
    token: 'secret-token',
    fetchImpl,
    now,
  });

  // OTP set / get / takeOtp (atomic GETDEL) / delete
  await store.setOtp('a:b', { hashHex: 'deadbeef', expiresAt: clock + 5000, attempts: 0 }, 5000);
  assert.deepEqual(await store.getOtp('a:b'), { hashHex: 'deadbeef', expiresAt: clock + 5000, attempts: 0 });
  assert.deepEqual(await store.takeOtp('a:b'), { hashHex: 'deadbeef', expiresAt: clock + 5000, attempts: 0 });
  assert.equal(await store.takeOtp('a:b'), null);
  await store.deleteOtp('a:b');
  assert.equal(await store.getOtp('a:b'), null);

  // Failure tracking + expiry
  assert.equal(await store.getFailure('a:b'), null);
  const f1 = await store.recordFailure('a:b', 10_000);
  assert.equal(f1.count, 1);
  assert.equal(f1.resetAt, clock + 10_000);
  const f2 = await store.recordFailure('a:b', 10_000);
  assert.equal(f2.count, 2);
  assert.equal((await store.getFailure('a:b')).count, 2);
  await store.clearFailure('a:b');
  assert.equal(await store.getFailure('a:b'), null);

  // Send rate limit + window reset
  assert.equal((await store.checkSendLimit('a:b', { windowMs: 10_000, limit: 2 })).allowed, true);
  assert.equal((await store.checkSendLimit('a:b', { windowMs: 10_000, limit: 2 })).allowed, true);
  const blocked = await store.checkSendLimit('a:b', { windowMs: 10_000, limit: 2 });
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSec >= 1);

  // Personal Gmail daily limit
  assert.equal((await store.checkPersonalDailyLimit('Me@gmail.com', { windowMs: 10_000, limit: 1 })).allowed, true);
  assert.equal((await store.checkPersonalDailyLimit('me@gmail.com', { windowMs: 10_000, limit: 1 })).allowed, false);

  clock += 10_001;
  assert.equal((await store.checkSendLimit('a:b', { windowMs: 10_000, limit: 2 })).allowed, true);

  // Logs: add, append event, never downgrade Verified, list + filter
  await store.addLog({
    id: 'log1',
    createdAt: clock,
    status: 'Sent',
    events: [{ type: 'Sent', at: clock }],
    subject: 'Your Portal Code',
    from: 'no-reply@company.com',
    to: 'alice@example.com',
    appName: 'Portal',
    templateId: 'modern-card',
    tags: ['login'],
    htmlPreview: '<p>masked</p>',
  });
  await store.appendLogEvent('log1', { type: 'First opening', at: clock + 100 }, 'First opening');
  await store.appendLogEvent('log1', { type: 'Verified', at: clock + 200 }, 'Verified');
  await store.appendLogEvent('log1', { type: 'Opened', at: clock + 300 }, 'Opened');

  const full = await store.getLog('log1');
  assert.equal(full.status, 'Verified', 'Verified status must not be downgraded by later opens');
  assert.equal(full.events.length, 4);
  assert.equal(full.htmlPreview, '<p>masked</p>');

  const listed = await store.listLogs({ search: 'alice', tag: 'login' });
  assert.equal(listed.total, 1);
  assert.equal(listed.filteredTotal, 1);
  assert.equal(listed.stats.verified, 1);
  assert.equal(listed.logs[0].htmlPreview, undefined, 'list rows omit htmlPreview');
});

test('createMemoryStore supports log filtering, multi-sender breakdown and personal daily limits', async () => {
  let clock = 5000;
  const store = createMemoryStore({ now: () => clock });
  await store.addLog({
    id: 'm1',
    createdAt: clock,
    status: 'Sent',
    events: [{ type: 'Sent', at: clock }],
    subject: 'Login code',
    from: 'no-reply@acme.com',
    to: 'bob@example.com',
    appName: 'Acme',
    templateId: 'minimal-light',
    tags: ['prod'],
    htmlPreview: '<p>x</p>',
  });
  await store.addLog({
    id: 'm2',
    createdAt: clock + 5,
    status: 'Failed',
    events: [{ type: 'Failed', at: clock + 5 }],
    subject: 'Shop verification',
    from: 'auth@shop.com',
    to: 'carol@example.com',
    appName: 'Shop',
    templateId: 'modern-card',
    tags: ['shop'],
    htmlPreview: '<p>y</p>',
  });
  await store.appendLogEvent('m1', { type: 'Loaded by proxy', at: clock + 10 }, 'Loaded by proxy');

  const opened = await store.listLogs({ status: 'opened-any' });
  assert.equal(opened.filteredTotal, 1);
  assert.equal(opened.stats.opened, 1);
  assert.equal(opened.senders.length, 2);

  // Filter by sender scopes logs and stats, while preserving per-sender dashboard summaries
  const shopOnly = await store.listLogs({ from: 'AUTH@SHOP.COM' });
  assert.equal(shopOnly.total, 2);
  assert.equal(shopOnly.filteredTotal, 1);
  assert.equal(shopOnly.logs[0].from, 'auth@shop.com');
  assert.equal(shopOnly.stats.total, 1);
  assert.equal(shopOnly.stats.failed, 1);
  assert.equal(shopOnly.stats.opened, 0);
  assert.equal(shopOnly.senders.length, 2);
  const acmeSummary = shopOnly.senders.find((s) => s.email === 'no-reply@acme.com');
  assert.equal(acmeSummary.opened, 1);
  assert.deepEqual(acmeSummary.apps, ['Acme']);
  const shopSummary = shopOnly.senders.find((s) => s.email === 'auth@shop.com');
  assert.equal(shopSummary.failed, 1);
  assert.equal(shopSummary.lastActivityAt, clock + 5);
});

test('createUpstashStore uses atomic EVAL Lua script for rate limits and lockouts', async () => {
  let clock = 2_000_000;
  const { fetchImpl, seen } = makeFakeUpstash({ now: () => clock });
  const store = createUpstashStore({
    url: 'https://fake.upstash.io',
    token: 'secret-token',
    fetchImpl,
    now: () => clock,
  });

  const r1 = await store.checkRateLimit('rl:ip:1.2.3.4', { windowMs: 10_000, limit: 1 });
  assert.equal(r1.allowed, true);
  const r2 = await store.checkRateLimit('rl:ip:1.2.3.4', { windowMs: 10_000, limit: 1 });
  assert.equal(r2.allowed, false);
  await store.recordFailure('s:r', 10_000);

  const ops = seen.map((c) => c[0]);
  assert.ok(ops.includes('EVAL'), 'must use atomic EVAL script');
  assert.ok(!ops.includes('INCR'), 'must not use separate non-atomic INCR');
  assert.ok(!ops.includes('PEXPIRE'), 'must not use separate non-atomic PEXPIRE');
});

async function exerciseChallengeStore(store, clockRef) {
  const base = { hashHex: 'aa'.repeat(32), expiresAt: clockRef.now + 5000, attempts: 0, lockKey: 's:r' };

  // Correct hash succeeds once, then the challenge is gone
  await store.createChallenge('chal_ok_000000000000', base, 5000);
  assert.equal((await store.attemptChallenge('chal_ok_000000000000', { candidateHashHex: 'aa'.repeat(32), maxAttempts: 5, now: clockRef.now })).status, 'ok');
  assert.equal((await store.attemptChallenge('chal_ok_000000000000', { candidateHashHex: 'aa'.repeat(32), maxAttempts: 5, now: clockRef.now })).status, 'missing');

  // 20 parallel wrong attempts: exactly 4 'wrong' + 1 'exhausted', rest 'missing'
  await store.createChallenge('chal_par_00000000000', base, 5000);
  const results = await Promise.all(
    Array.from({ length: 20 }, () =>
      store.attemptChallenge('chal_par_00000000000', { candidateHashHex: 'bb'.repeat(32), maxAttempts: 5, now: clockRef.now }),
    ),
  );
  const counts = results.reduce((acc, r) => ({ ...acc, [r.status]: (acc[r.status] || 0) + 1 }), {});
  assert.deepEqual(counts, { wrong: 4, exhausted: 1, missing: 15 });

  // Expired
  await store.createChallenge('chal_exp_00000000000', base, 5000);
  assert.equal((await store.attemptChallenge('chal_exp_00000000000', { candidateHashHex: 'aa'.repeat(32), maxAttempts: 5, now: clockRef.now + 6000 })).status, 'expired');

  // replaceKey invalidates the previous challenge for the same sender/recipient/purpose/tenant
  await store.createChallenge('chal_rep_a0000000000', base, 5000, { replaceKey: 'k1' });
  await store.createChallenge('chal_rep_b0000000000', base, 5000, { replaceKey: 'k1' });
  assert.equal((await store.attemptChallenge('chal_rep_a0000000000', { candidateHashHex: 'aa'.repeat(32), maxAttempts: 5, now: clockRef.now })).status, 'missing');
  assert.equal((await store.attemptChallenge('chal_rep_b0000000000', { candidateHashHex: 'aa'.repeat(32), maxAttempts: 5, now: clockRef.now })).status, 'ok');
}

test('createMemoryStore challenges: atomic attempt counting, single success, expiry, replace', async () => {
  const clockRef = { now: 10_000 };
  await exerciseChallengeStore(createMemoryStore({ now: () => clockRef.now }), clockRef);
});

test('createUpstashStore challenges: atomic Lua attempt counting, single success, expiry, replace', async () => {
  const clockRef = { now: 10_000 };
  const { fetchImpl, seen } = makeFakeUpstash({ now: () => clockRef.now });
  const store = createUpstashStore({
    url: 'https://fake.upstash.io',
    token: 'secret-token',
    fetchImpl,
    now: () => clockRef.now,
  });
  await exerciseChallengeStore(store, clockRef);
  assert.ok(seen.some((c) => c[0] === 'EVAL' && String(c[1]).includes('otp:attempt_challenge')));
});

test('createUpstashStore surfaces HTTP and Redis errors', async () => {
  const store = createUpstashStore({
    url: 'https://fake.upstash.io',
    token: 't',
    fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({ error: 'WRONGPASS' }) }),
  });
  await assert.rejects(() => store.getOtp('k'), /WRONGPASS/);
});

test('createStoreFromEnv selects memory or upstash based on env vars', () => {
  assert.equal(createStoreFromEnv({}).kind, 'memory');
  assert.equal(
    createStoreFromEnv({
      UPSTASH_REDIS_REST_URL: 'https://x.upstash.io',
      UPSTASH_REDIS_REST_TOKEN: 'tok',
    }).kind,
    'upstash',
  );
});

test('createPostgresStore maps SQL queries cleanly via injectable pool', async () => {
  const { createPostgresStore } = await import('../src/store.js');
  const calls = [];
  const fakePool = {
    query: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.includes('INSERT INTO users')) {
        return {
          rows: [
            {
              id: params[0],
              email: params[1],
              password_hash: params[2],
              email_verified: params[3],
              created_at: new Date(params[4]),
              updated_at: new Date(params[5]),
            },
          ],
        };
      }
      if (sql.includes('DELETE FROM api_keys')) {
        return { rowCount: 1, rows: [] };
      }
      return { rows: [] };
    },
    end: async () => {},
  };

  const pgStore = createPostgresStore({ pool: fakePool });
  const user = await pgStore.createUser({
    id: 'u1',
    email: 'Admin@Company.com',
    passwordHash: '$argon2id$hash',
    emailVerified: false,
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
  });
  assert.equal(user.email, 'admin@company.com');
  assert.equal(await pgStore.deleteApiKey('u1', 'k1'), true);
  assert.equal(calls.length, 2);
});

test('createCompositeStore splits KV OTP ops from SQL user/log ops', async () => {
  const { createCompositeStore } = await import('../src/store.js');
  const kv = createMemoryStore();
  const sql = createMemoryStore();
  const composite = createCompositeStore({ kvStore: kv, sqlStore: sql });

  await composite.setOtp('k1', { hashHex: 'aa', expiresAt: Date.now() + 5000, attempts: 0 }, 5000);
  assert.ok(await kv.getOtp('k1'));
  assert.equal(await sql.getOtp('k1'), null);

  await composite.createUser({
    id: 'u-comp',
    email: 'comp@company.com',
    passwordHash: '$argon2id$x',
    emailVerified: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  assert.ok(await sql.getUserById('u-comp'));
  assert.equal(await kv.getUserById('u-comp'), null);
});

async function exerciseSlidingWindow(store, setClock) {
  const key = 'rl:sliding:test';
  const opts = { windowMs: 10_000, limit: 2 };

  // Request 1 at t = 100_000, Request 2 at t = 109_000
  setClock(100_000);
  assert.equal((await store.checkRateLimit(key, opts)).allowed, true);

  setClock(109_000);
  assert.equal((await store.checkRateLimit(key, opts)).allowed, true);

  // Blocked at t = 109_500 (retryAfterSec ~ 1s because oldest at 100_000 expires at 110_000)
  setClock(109_500);
  const b1 = await store.checkRateLimit(key, opts);
  assert.equal(b1.allowed, false);
  assert.equal(b1.retryAfterSec, 1);

  // At t = 110_500: fixed window would allow 2 more requests, but sliding window still counts t = 109_000
  setClock(110_500);
  assert.equal((await store.checkRateLimit(key, opts)).allowed, true);

  setClock(110_600);
  const b2 = await store.checkRateLimit(key, opts);
  assert.equal(b2.allowed, false, 'sliding window must block boundary burst');
  assert.equal(b2.retryAfterSec, 9);

  // releaseRateLimit frees the most recent slot immediately
  await store.releaseRateLimit(key);
  assert.equal((await store.checkRateLimit(key, opts)).allowed, true);
  assert.equal((await store.checkRateLimit(key, opts)).allowed, false);

  // Releasing a missing key is a safe no-op
  await store.releaseRateLimit('rl:sliding:nonexistent');

  // After t = 119_001, the 109_000 entry has slid out
  setClock(119_001);
  assert.equal((await store.checkRateLimit(key, opts)).allowed, true);
}

test('createMemoryStore uses sliding-window rate limits and keeps releaseRateLimit working', async () => {
  let clock = 100_000;
  const store = createMemoryStore({ now: () => clock });
  await exerciseSlidingWindow(store, (t) => {
    clock = t;
  });
});

test('createUpstashStore uses sliding-window Lua rate limits and keeps releaseRateLimit working', async () => {
  let clock = 100_000;
  const { fetchImpl, seen } = makeFakeUpstash({ now: () => clock });
  const store = createUpstashStore({
    url: 'https://fake.upstash.io',
    token: 'secret-token',
    fetchImpl,
    now: () => clock,
  });
  await exerciseSlidingWindow(store, (t) => {
    clock = t;
  });
  assert.ok(seen.some((c) => c[0] === 'EVAL' && String(c[1]).includes('otp:sliding_limit')));
  assert.ok(seen.some((c) => c[0] === 'EVAL' && String(c[1]).includes('otp:sliding_release')));
});
