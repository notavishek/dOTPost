import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import * as appModule from '../src/app.js';
import { createMemoryStore } from '../src/store.js';

const { createApp } = appModule;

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

test('self-hosted logs require explicit ALLOW_PUBLIC_DASHBOARD=true opt-in and never open in prod/Vercel', async (t) => {
  assert.equal(typeof appModule.resolveDashboardPublic, 'function');
  const { resolveDashboardPublic } = appModule;

  // Default outside Vercel with no DASHBOARD_PASSWORD must NOT be public
  assert.equal(resolveDashboardPublic({}), false);
  assert.equal(resolveDashboardPublic({ ALLOW_PUBLIC_DASHBOARD: 'false' }), false);

  // Explicit opt-in outside Vercel & non-production allows public logs when no password is set
  assert.equal(resolveDashboardPublic({ ALLOW_PUBLIC_DASHBOARD: 'true' }), true);

  // Never public when DASHBOARD_PASSWORD is set, or on Vercel, or in NODE_ENV=production
  assert.equal(
    resolveDashboardPublic({ ALLOW_PUBLIC_DASHBOARD: 'true', DASHBOARD_PASSWORD: 'secret' }),
    false,
  );
  assert.equal(
    resolveDashboardPublic({ ALLOW_PUBLIC_DASHBOARD: 'true', VERCEL: '1' }),
    false,
  );
  assert.equal(
    resolveDashboardPublic({ ALLOW_PUBLIC_DASHBOARD: 'true', NODE_ENV: 'production' }),
    false,
  );

  // End-to-end check: default self-hosted env blocks unauthenticated /api/dashboard/logs
  const closed = await startServer(t, {
    enableAuth: false,
    dashboardPublic: resolveDashboardPublic({}),
  });
  const closedRes = await fetch(`${closed.base}/api/dashboard/logs`);
  assert.notEqual(closedRes.status, 200);

  // With explicit opt-in, /api/dashboard/logs returns 200
  const optedIn = await startServer(t, {
    enableAuth: false,
    dashboardPublic: resolveDashboardPublic({ ALLOW_PUBLIC_DASHBOARD: 'true' }),
  });
  const openRes = await fetch(`${optedIn.base}/api/dashboard/logs`);
  assert.equal(openRes.status, 200);
});

test('Turnstile is disabled when keys are unset and signup works unchanged', async (t) => {
  const { base } = await startServer(t, { enableAuth: true });

  const provRes = await fetch(`${base}/auth/providers`);
  assert.equal(provRes.status, 200);
  const prov = await provRes.json();
  assert.deepEqual(prov.turnstile, { enabled: false, siteKey: '' });

  const signupPage = await fetch(`${base}/signup`);
  assert.equal(signupPage.status, 200);
  const csp = signupPage.headers.get('content-security-policy') || '';
  assert.doesNotMatch(csp, /challenges\.cloudflare\.com/);

  const signupRes = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'noturnstile@example.com', password: 'StrongPassword123!' }),
  });
  assert.equal(signupRes.status, 201);
});

test('Turnstile enforces server-side siteverify on signup and updates CSP when keys are set', async (t) => {
  const calls = [];
  let nextOutcome = { ok: true, json: async () => ({ success: true, action: 'signup', hostname: 'dotpost.example.com' }) };

  const { base } = await startServer(t, {
    enableAuth: true,
    baseUrl: 'https://dotpost.example.com',
    turnstile: {
      siteKey: '0x4AAAAAA_sitekey',
      secretKey: '0x4AAAAAA_secret',
      hostnames: ['dotpost.example.com'],
    },
    turnstileFetch: async (url, init) => {
      calls.push({ url: String(url), init });
      if (nextOutcome instanceof Error) throw nextOutcome;
      return nextOutcome;
    },
  });

  // Providers exposes siteKey (never secretKey)
  const prov = await (await fetch(`${base}/auth/providers`)).json();
  assert.deepEqual(prov.turnstile, { enabled: true, siteKey: '0x4AAAAAA_sitekey' });
  assert.equal(prov.turnstile.secretKey, undefined);

  // CSP on /signup allows Turnstile script and iframe
  const signupPage = await fetch(`${base}/signup`);
  const csp = signupPage.headers.get('content-security-policy') || '';
  assert.match(csp, /script-src[^;]*https:\/\/challenges\.cloudflare\.com/);
  assert.match(csp, /frame-src[^;]*https:\/\/challenges\.cloudflare\.com/);

  const postSignup = (email, token) =>
    fetch(`${base}/auth/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.42' },
      body: JSON.stringify({
        email,
        password: 'StrongPassword123!',
        ...(token !== undefined ? { 'cf-turnstile-response': token } : {}),
      }),
    });

  // 1. Missing token -> 400
  const missing = await postSignup('u1@example.com', undefined);
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).code, 'TURNSTILE_REQUIRED');
  assert.equal(calls.length, 0);

  // 2. Siteverify rejects token -> 403
  nextOutcome = { ok: true, json: async () => ({ success: false, 'error-codes': ['invalid-input-response'] }) };
  const bad = await postSignup('u1@example.com', 'bad-token');
  assert.equal(bad.status, 403);
  assert.equal((await bad.json()).code, 'TURNSTILE_FAILED');

  // 3. Wrong action -> 403
  nextOutcome = { ok: true, json: async () => ({ success: true, action: 'login', hostname: 'dotpost.example.com' }) };
  const wrongAction = await postSignup('u1@example.com', 'wrong-action-token');
  assert.equal(wrongAction.status, 403);

  // 4. Wrong hostname -> 403
  nextOutcome = { ok: true, json: async () => ({ success: true, action: 'signup', hostname: 'evil.example.com' }) };
  const wrongHost = await postSignup('u1@example.com', 'wrong-host-token');
  assert.equal(wrongHost.status, 403);

  // 5. Network / upstream failure -> fails closed with 403
  nextOutcome = new Error('network timeout');
  const netFail = await postSignup('u1@example.com', 'net-err-token');
  assert.equal(netFail.status, 403);

  // 6. Valid token -> 201 and siteverify received canonical form-encoded fields
  nextOutcome = { ok: true, json: async () => ({ success: true, action: 'signup', hostname: 'dotpost.example.com' }) };
  const ok = await postSignup('u1@example.com', 'valid-token-123');
  assert.equal(ok.status, 201);

  const lastCall = calls.at(-1);
  assert.equal(lastCall.url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
  assert.equal(lastCall.init.method, 'POST');
  const sentParams = new URLSearchParams(String(lastCall.init.body));
  assert.equal(sentParams.get('secret'), '0x4AAAAAA_secret');
  assert.equal(sentParams.get('response'), 'valid-token-123');
  assert.equal(sentParams.get('remoteip'), '198.51.100.42');
});
