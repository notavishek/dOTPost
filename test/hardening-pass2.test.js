import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import * as appModule from '../src/app.js';
import { createMemoryStore } from '../src/store.js';

const { createApp } = appModule;

async function startServer(t, overrides = {}) {
  let clock = overrides.initialClock ?? Date.now();
  const store = overrides.store || createMemoryStore({ now: () => clock });
  const sent = [];
  const transportConfigs = [];
  const pendingBackground = [];
  const app = createApp({
    store,
    now: () => clock,
    otpSecret: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    jwtSecret: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
    encryptionKey: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    waitUntil: (p) => {
      pendingBackground.push(Promise.resolve(p));
    },
    createTransport: (cfg) => {
      transportConfigs.push(cfg);
      return {
        sendMail: async (message) => {
          if (overrides.sendDelayMs) {
            await new Promise((r) => setTimeout(r, overrides.sendDelayMs));
          }
          sent.push({ ...message, auth: cfg.auth });
        },
        close() {},
      };
    },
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
    transportConfigs,
    pendingBackground,
    flushBackground: async () => {
      while (pendingBackground.length > 0) {
        const batch = pendingBackground.splice(0);
        await Promise.allSettled(batch);
      }
    },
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

test('password reset requires SYSTEM_SMTP_*, returns identical response for missing/existing accounts, and rate limits IP & email', async (t) => {
  // 1. Without SYSTEM_SMTP_*, returns 503 and ignores caller-supplied SMTP
  const noSmtp = await startServer(t, { enableAuth: true, systemSmtp: null });
  const unavail = await fetch(`${noSmtp.base}/auth/password-reset/request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'someone@example.com',
      smtp_user: 'attacker@evil.com',
      smtp_pass: 'abcdefghijklmnop',
    }),
  });
  assert.equal(unavail.status, 503);
  assert.equal(noSmtp.sent.length, 0);

  // 2. With SYSTEM_SMTP_*, identical response whether account exists or not
  const { base, sent, flushBackground } = await startServer(t, {
    enableAuth: true,
    baseUrl: 'https://dotpost.example.com',
    systemSmtp: { user: 'system@dotpost.example.com', pass: 'abcdefghijklmnop' },
    authLimit: { windowMs: 60_000, limit: 3 },
  });

  const signup = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.1' },
    body: JSON.stringify({ email: 'alice@example.com', password: 'OldPassword123!' }),
  });
  assert.equal(signup.status, 201);

  const reqExisting = await fetch(`${base}/auth/password-reset/request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.2' },
    body: JSON.stringify({ email: 'alice@example.com' }),
  });
  const bodyExisting = await reqExisting.json();

  const reqMissing = await fetch(`${base}/auth/password-reset/request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.3' },
    body: JSON.stringify({ email: 'nobody@example.com' }),
  });
  const bodyMissing = await reqMissing.json();

  assert.equal(reqExisting.status, 200);
  assert.equal(reqMissing.status, 200);
  assert.deepEqual(bodyExisting, bodyMissing);
  await flushBackground();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].auth.user, 'system@dotpost.example.com');
  assert.equal(sent[0].to, 'alice@example.com');

  // 3. Per-email rate limit (across different IPs)
  for (let i = 0; i < 2; i++) {
    const r = await fetch(`${base}/auth/password-reset/request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `198.51.100.${10 + i}` },
      body: JSON.stringify({ email: 'alice@example.com' }),
    });
    assert.equal(r.status, 200);
  }
  const emailLimited = await fetch(`${base}/auth/password-reset/request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.99' },
    body: JSON.stringify({ email: 'alice@example.com' }),
  });
  assert.equal(emailLimited.status, 429);

  // 4. Per-IP rate limit (across different emails)
  for (let i = 0; i < 3; i++) {
    const r = await fetch(`${base}/auth/password-reset/request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.77' },
      body: JSON.stringify({ email: `other${i}@example.com` }),
    });
    assert.equal(r.status, 200);
  }
  const ipLimited = await fetch(`${base}/auth/password-reset/request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.77' },
    body: JSON.stringify({ email: 'other99@example.com' }),
  });
  assert.equal(ipLimited.status, 429);
});

test('password reset token is single-use, expires, and revokes sessions, access tokens, and API keys on success', async (t) => {
  const { base, sent, advance, flushBackground } = await startServer(t, {
    enableAuth: true,
    requireApiKey: true,
    baseUrl: 'https://dotpost.example.com',
    systemSmtp: { user: 'system@dotpost.example.com', pass: 'abcdefghijklmnop' },
  });

  // 1. Sign up & create an API key
  const signupRes = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'bob@example.com', password: 'InitialPassword123!' }),
  });
  assert.equal(signupRes.status, 201);
  const oldCookies = (signupRes.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
  const { accessToken: oldAccessToken } = await signupRes.json();

  const keyRes = await fetch(`${base}/api/keys`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${oldAccessToken}` },
    body: JSON.stringify({ name: 'prod-key' }),
  });
  assert.equal(keyRes.status, 201);
  const { apiKey: oldApiKey } = await keyRes.json();

  // Confirm old JWT and API key work before reset
  assert.equal(
    (await fetch(`${base}/auth/me`, { headers: { authorization: `Bearer ${oldAccessToken}` } })).status,
    200,
  );
  assert.equal(
    (await fetch(`${base}/api/dashboard/logs`, { headers: { 'x-api-key': oldApiKey } })).status,
    200,
  );

  // 2. Request a reset token, let it expire -> confirm must reject
  await fetch(`${base}/auth/password-reset/request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'bob@example.com' }),
  });
  await flushBackground();
  const expiredToken = sent.at(-1).text.match(/reset_token=([A-Za-z0-9_-]+)/)?.[1];
  assert.ok(expiredToken, 'reset email should contain reset_token');

  advance(31 * 60 * 1000);
  const expiredRes = await fetch(`${base}/auth/password-reset/confirm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: expiredToken, password: 'NewStrongPassword123!' }),
  });
  assert.equal(expiredRes.status, 400);

  // 3. Request a fresh token and verify weak password does not burn it
  await fetch(`${base}/auth/password-reset/request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'bob@example.com' }),
  });
  await flushBackground();
  const freshToken = sent.at(-1).text.match(/reset_token=([A-Za-z0-9_-]+)/)?.[1];
  assert.ok(freshToken);

  const weakRes = await fetch(`${base}/auth/password-reset/confirm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: freshToken, password: 'short' }),
  });
  assert.equal(weakRes.status, 400);

  // 4. Confirm with valid new password -> 200
  const okRes = await fetch(`${base}/auth/password-reset/confirm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: freshToken, password: 'BrandNewPassword456!' }),
  });
  assert.equal(okRes.status, 200);

  // 5. Reusing the same token must fail (single-use)
  const replayRes = await fetch(`${base}/auth/password-reset/confirm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: freshToken, password: 'AnotherPassword789!' }),
  });
  assert.equal(replayRes.status, 400);

  // 6. Previously issued access token (Bearer and Cookie) must be rejected immediately
  assert.equal(
    (await fetch(`${base}/auth/me`, { headers: { authorization: `Bearer ${oldAccessToken}` } })).status,
    401,
  );
  assert.equal(
    (await fetch(`${base}/auth/me`, { headers: { cookie: oldCookies } })).status,
    401,
  );

  // 7. Previously issued refresh session must be revoked
  const refreshRes = await fetch(`${base}/auth/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: oldCookies },
    body: JSON.stringify({}),
  });
  assert.equal(refreshRes.status, 401);

  // 8. Previously issued API key must be revoked
  const apiKeyCheck = await fetch(`${base}/api/dashboard/logs`, {
    headers: { 'x-api-key': oldApiKey },
  });
  assert.equal(apiKeyCheck.status, 401);

  // 9. Old password fails, new password succeeds and issues a working access token
  const oldLogin = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'bob@example.com', password: 'InitialPassword123!' }),
  });
  assert.equal(oldLogin.status, 401);

  const newLogin = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'bob@example.com', password: 'BrandNewPassword456!' }),
  });
  assert.equal(newLogin.status, 200);
  const { accessToken: newAccessToken } = await newLogin.json();
  assert.equal(
    (await fetch(`${base}/auth/me`, { headers: { authorization: `Bearer ${newAccessToken}` } })).status,
    200,
  );
});

test('/auth/verify-email/* uses challenge_id with attempt limit and returns one identical generic error for wrong, missing, and expired codes', async (t) => {
  const { base, sent, advance } = await startServer(t, {
    enableAuth: true,
    authLimit: { windowMs: 60_000, limit: 100 },
    systemSmtp: { user: 'system@dotpost.example.com', pass: 'abcdefghijklmnop' },
  });

  const signupRes = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'verify-me@example.com', password: 'StrongPassword123!' }),
  });
  assert.equal(signupRes.status, 201);
  const { accessToken } = await signupRes.json();
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` };

  // 1. Missing / unknown challenge returns generic error
  const missingRes = await fetch(`${base}/auth/verify-email/confirm`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ code: '123456', challenge_id: '0123456789abcdef0123456789abcdef' }),
  });
  const missingBody = await missingRes.json();
  assert.equal(missingRes.status, 400);
  assert.deepEqual(missingBody, { verified: false, error: 'Invalid or expired OTP' });

  // 2. Send verification code -> must return challenge_id
  const send1 = await fetch(`${base}/auth/verify-email/send`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  assert.equal(send1.status, 200);
  const send1Body = await send1.json();
  assert.match(send1Body.challenge_id || '', /^[A-Za-z0-9_-]{16,64}$/);
  const code1 = sent.at(-1).text.match(/\b\d{6}\b/)[0];

  // Missing challenge_id on confirm is rejected with the exact same generic error
  const noIdRes = await fetch(`${base}/auth/verify-email/confirm`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ code: code1 }),
  });
  assert.equal(noIdRes.status, 400);
  assert.deepEqual(await noIdRes.json(), missingBody);

  // 3. Wrong code returns the exact same generic error and 5 wrong guesses destroy the challenge
  const wrongCode = code1 === '000000' ? '999999' : '000000';
  for (let i = 0; i < 5; i++) {
    const r = await fetch(`${base}/auth/verify-email/confirm`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ code: wrongCode, challenge_id: send1Body.challenge_id }),
    });
    assert.equal(r.status, 400);
    assert.deepEqual(await r.json(), missingBody);
  }
  // Even the real code now fails because max attempts (5) were exhausted
  const afterExhaust = await fetch(`${base}/auth/verify-email/confirm`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ code: code1, challenge_id: send1Body.challenge_id }),
  });
  assert.equal(afterExhaust.status, 400);
  assert.deepEqual(await afterExhaust.json(), missingBody);

  // 4. Expired code returns the EXACT same generic error (never "OTP expired")
  const send2 = await fetch(`${base}/auth/verify-email/send`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  const send2Body = await send2.json();
  const code2 = sent.at(-1).text.match(/\b\d{6}\b/)[0];
  advance(6 * 60 * 1000);
  const expiredRes = await fetch(`${base}/auth/verify-email/confirm`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ code: code2, challenge_id: send2Body.challenge_id }),
  });
  assert.equal(expiredRes.status, 400);
  assert.deepEqual(await expiredRes.json(), missingBody);

  // 5. Fresh valid challenge succeeds once and cannot be replayed
  const send3 = await fetch(`${base}/auth/verify-email/send`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  const send3Body = await send3.json();
  const code3 = sent.at(-1).text.match(/\b\d{6}\b/)[0];

  const okRes = await fetch(`${base}/auth/verify-email/confirm`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ code: code3, challenge_id: send3Body.challenge_id }),
  });
  assert.equal(okRes.status, 200);
  assert.deepEqual(await okRes.json(), { verified: true });

  const replayRes = await fetch(`${base}/auth/verify-email/confirm`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ code: code3, challenge_id: send3Body.challenge_id }),
  });
  assert.equal(replayRes.status, 400);
  assert.deepEqual(await replayRes.json(), missingBody);
});

test('package.json does not include unused express-rate-limit dependency', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.dependencies?.['express-rate-limit'], undefined);
  assert.equal(pkg.devDependencies?.['express-rate-limit'], undefined);
});

test('password reset requires BASE_URL (503 if unset), ignores spoofed X-Forwarded-Host, enforces requireTLS + timeouts, and avoids SMTP timing oracle via waitUntil', async (t) => {
  // 1. Without BASE_URL, every reset request returns 503 even with SYSTEM_SMTP_* and spoofed X-Forwarded-Host
  const noBase = await startServer(t, {
    enableAuth: true,
    baseUrl: '',
    systemSmtp: { user: 'system@dotpost.example.com', pass: 'abcdefghijklmnop' },
  });
  await fetch(`${noBase.base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'nobase@example.com', password: 'StrongPassword123!' }),
  });
  const noBaseRes = await fetch(`${noBase.base}/auth/password-reset/request`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-host': 'evil.attacker.test',
      'x-forwarded-proto': 'https',
    },
    body: JSON.stringify({ email: 'nobase@example.com' }),
  });
  assert.equal(noBaseRes.status, 503);
  assert.equal((await noBaseRes.json()).code, 'BASE_URL_NOT_CONFIGURED');
  assert.equal(noBase.sent.length, 0);

  // 2. With BASE_URL set and slow SMTP (250ms), spoofed X-Forwarded-Host is ignored,
  //    transporter gets requireTLS + verification timeouts, and known/unknown emails return
  //    without waiting on SMTP while waitUntil keeps the delivery promise alive for Vercel.
  const srv = await startServer(t, {
    enableAuth: true,
    baseUrl: 'https://dotpost.example.com/',
    systemSmtp: { user: 'system@dotpost.example.com', pass: 'abcdefghijklmnop' },
    sendDelayMs: 250,
  });
  await fetch(`${srv.base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'real@example.com', password: 'StrongPassword123!' }),
  });

  const tKnown0 = performance.now();
  const resKnown = await fetch(`${srv.base}/auth/password-reset/request`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-host': 'evil.attacker.test',
      'x-forwarded-proto': 'http',
    },
    body: JSON.stringify({ email: 'real@example.com' }),
  });
  const knownMs = performance.now() - tKnown0;
  assert.equal(resKnown.status, 200);

  const tUnknown0 = performance.now();
  const resUnknown = await fetch(`${srv.base}/auth/password-reset/request`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-host': 'evil.attacker.test',
    },
    body: JSON.stringify({ email: 'missing@example.com' }),
  });
  const unknownMs = performance.now() - tUnknown0;
  assert.equal(resUnknown.status, 200);

  // Neither known nor unknown waited for the 250ms SMTP call
  assert.ok(knownMs < 180, `known email waited on SMTP (${knownMs.toFixed(1)}ms)`);
  assert.ok(unknownMs < 180, `unknown email took too long (${unknownMs.toFixed(1)}ms)`);
  assert.ok(srv.pendingBackground.length >= 2, 'waitUntil should be called for background reset work');

  // After awaiting waitUntil tasks (as Vercel does), the reset email is delivered with canonical BASE_URL
  await srv.flushBackground();
  assert.equal(srv.sent.length, 1);
  assert.equal(srv.sent[0].to, 'real@example.com');
  assert.match(srv.sent[0].text, /https:\/\/dotpost\.example\.com\/login\?reset_token=/);
  assert.match(srv.sent[0].html, /https:\/\/dotpost\.example\.com\/login\?reset_token=/);
  assert.ok(!srv.sent[0].text.includes('evil.attacker.test'));
  assert.ok(!srv.sent[0].html.includes('evil.attacker.test'));

  // Transporter uses requireTLS and identical timeouts to /auth/verify-email/send
  assert.equal(srv.transportConfigs.length, 1);
  assert.equal(srv.transportConfigs[0].requireTLS, true);
  assert.equal(srv.transportConfigs[0].connectionTimeout, 10_000);
  assert.equal(srv.transportConfigs[0].greetingTimeout, 10_000);
  assert.equal(srv.transportConfigs[0].socketTimeout, 15_000);
});
