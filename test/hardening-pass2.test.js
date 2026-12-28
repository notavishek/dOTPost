import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from '../src/app.js';
import { createMemoryStore } from '../src/store.js';

async function startServer(t, overrides = {}) {
  let clock = overrides.initialClock ?? Date.now();
  const store = overrides.store || createMemoryStore({ now: () => clock });
  const sent = [];
  const app = createApp({
    store,
    now: () => clock,
    otpSecret: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    jwtSecret: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
    encryptionKey: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    createTransport: ({ auth }) => ({
      sendMail: async (message) => {
        sent.push({ ...message, auth });
      },
      close() {},
    }),
    resolveTxt: async () => [['v=spf1 include:_spf.google.com ~all']],
    ...overrides,
  });
  const server = app.listen(0);
  await once(server, 'listening');
  t.after(() => server.close());
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    store,
    sent,
    advance: (ms) => {
      clock += ms;
    },
  };
}

test('POST /api/preview enforces per-IP rate limits via the shared store across instances', async (t) => {
  const sharedStore = createMemoryStore();
  const instA = await startServer(t, {
    store: sharedStore,
    previewLimit: { windowMs: 60_000, limit: 2 },
  });
  const instB = await startServer(t, {
    store: sharedStore,
    previewLimit: { windowMs: 60_000, limit: 2 },
  });

  const postPreview = (base, ip) =>
    fetch(`${base}/api/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
      body: JSON.stringify({ template: { appName: 'Demo' } }),
    });

  assert.equal((await postPreview(instA.base, '203.0.113.10')).status, 200);
  assert.equal((await postPreview(instB.base, '203.0.113.10')).status, 200);

  const blocked = await postPreview(instA.base, '203.0.113.10');
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) >= 1);

  // Different IP is unaffected
  assert.equal((await postPreview(instB.base, '203.0.113.11')).status, 200);
});

test('POST /api/deliverability/check enforces per-IP rate limits via the shared store across instances', async (t) => {
  const sharedStore = createMemoryStore();
  const instA = await startServer(t, {
    store: sharedStore,
    deliverabilityLimit: { windowMs: 60_000, limit: 2 },
  });
  const instB = await startServer(t, {
    store: sharedStore,
    deliverabilityLimit: { windowMs: 60_000, limit: 2 },
  });

  const postCheck = (base, ip) =>
    fetch(`${base}/api/deliverability/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
      body: JSON.stringify({ domain: 'example.com' }),
    });

  assert.equal((await postCheck(instA.base, '198.51.100.5')).status, 200);
  assert.equal((await postCheck(instB.base, '198.51.100.5')).status, 200);

  const blocked = await postCheck(instA.base, '198.51.100.5');
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) >= 1);

  // Different IP is unaffected
  assert.equal((await postCheck(instB.base, '198.51.100.6')).status, 200);
});
