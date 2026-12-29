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
  assert.equal(bodyExisting.ok, true);
  assert.equal(bodyMissing.ok, true);
  assert.equal(bodyExisting.message, bodyMissing.message);
  assert.match(bodyExisting.challenge_id || '', /^[A-Za-z0-9_-]{16,64}$/);
  assert.match(bodyMissing.challenge_id || '', /^[A-Za-z0-9_-]{16,64}$/);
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

test('password reset OTP challenge is single-use, expires, enforces 5 attempts & 5 password constraints, and revokes sessions, access tokens, and API keys on success', async (t) => {
  const { base, sent, advance, flushBackground } = await startServer(t, {
    enableAuth: true,
    requireApiKey: true,
    authLimit: { windowMs: 60_000, limit: 100 },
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

  // 2. Request a reset code, let it expire (> 5 min) -> confirm must reject
  const req1 = await fetch(`${base}/auth/password-reset/request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'bob@example.com' }),
  });
  const { challenge_id: expChallengeId } = await req1.json();
  await flushBackground();
  const expiredCode = sent.at(-1).text.match(/\b\d{6}\b/)?.[0];
  assert.ok(expiredCode, 'reset email should contain a 6-digit OTP code');

  advance(6 * 60 * 1000);
  const expiredRes = await fetch(`${base}/auth/password-reset/confirm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'bob@example.com',
      code: expiredCode,
      challenge_id: expChallengeId,
      password: 'NewStrongPassword123!',
    }),
  });
  assert.equal(expiredRes.status, 400);

  // 3. Request a code and prove 5 wrong guesses destroy the challenge
  const req2 = await fetch(`${base}/auth/password-reset/request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'bob@example.com' }),
  });
  const { challenge_id: exhaustChallengeId } = await req2.json();
  await flushBackground();
  const exhaustRealCode = sent.at(-1).text.match(/\b\d{6}\b/)?.[0];
  const wrongCode = exhaustRealCode === '000000' ? '999999' : '000000';
  for (let i = 0; i < 5; i++) {
    const r = await fetch(`${base}/auth/password-reset/confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'bob@example.com',
        code: wrongCode,
        challenge_id: exhaustChallengeId,
        password: 'NewStrongPassword123!',
      }),
    });
    assert.equal(r.status, 400);
  }
  const afterExhaust = await fetch(`${base}/auth/password-reset/confirm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'bob@example.com',
      code: exhaustRealCode,
      challenge_id: exhaustChallengeId,
      password: 'NewStrongPassword123!',
    }),
  });
  assert.equal(afterExhaust.status, 400);

  // 4. Request a fresh code and verify weak passwords (missing rules) do NOT burn the challenge
  const req3 = await fetch(`${base}/auth/password-reset/request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'bob@example.com' }),
  });
  const { challenge_id: freshChallengeId } = await req3.json();
  await flushBackground();
  const freshCode = sent.at(-1).text.match(/\b\d{6}\b/)?.[0];
  assert.ok(freshCode);

  for (const weakPw of ['short', 'alllowercase123!', 'ALLUPPERCASE123!', 'NoNumbersHere!!', 'NoSymbolsHere123']) {
    const weakRes = await fetch(`${base}/auth/password-reset/confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'bob@example.com',
        code: freshCode,
        challenge_id: freshChallengeId,
        password: weakPw,
      }),
    });
    assert.equal(weakRes.status, 400, `weak password "${weakPw}" must be rejected`);
  }

  // 5. Confirm with valid code & strong password -> 200
  const okRes = await fetch(`${base}/auth/password-reset/confirm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'bob@example.com',
      code: freshCode,
      challenge_id: freshChallengeId,
      password: 'BrandNewPassword456!',
    }),
  });
  assert.equal(okRes.status, 200);

  // 6. Reusing the same code/challenge must fail (single-use)
  const replayRes = await fetch(`${base}/auth/password-reset/confirm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'bob@example.com',
      code: freshCode,
      challenge_id: freshChallengeId,
      password: 'AnotherPassword789!',
    }),
  });
  assert.equal(replayRes.status, 400);

  // 7. Previously issued access token (Bearer and Cookie) must be rejected immediately
  assert.equal(
    (await fetch(`${base}/auth/me`, { headers: { authorization: `Bearer ${oldAccessToken}` } })).status,
    401,
  );
  assert.equal(
    (await fetch(`${base}/auth/me`, { headers: { cookie: oldCookies } })).status,
    401,
  );

  // 8. Previously issued refresh session must be revoked
  const refreshRes = await fetch(`${base}/auth/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: oldCookies },
    body: JSON.stringify({}),
  });
  assert.equal(refreshRes.status, 401);

  // 9. Previously issued API key must be revoked
  const apiKeyCheck = await fetch(`${base}/api/dashboard/logs`, {
    headers: { 'x-api-key': oldApiKey },
  });
  assert.equal(apiKeyCheck.status, 401);

  // 10. Old password fails, new password succeeds and issues a working access token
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

test('password reset sends link-free 6-digit OTP (immune to X-Forwarded-Host spoofing), enforces requireTLS + timeouts, and avoids SMTP timing oracle via waitUntil', async (t) => {
  const srv = await startServer(t, {
    enableAuth: true,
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

  // After awaiting waitUntil tasks (as Vercel does), the link-free 6-digit OTP email is delivered
  await srv.flushBackground();
  assert.equal(srv.sent.length, 1);
  assert.equal(srv.sent[0].to, 'real@example.com');
  assert.match(srv.sent[0].text, /\b\d{6}\b/);
  assert.ok(!/https?:\/\//i.test(srv.sent[0].text), 'reset email text must contain zero links');
  assert.ok(!/<a\b/i.test(srv.sent[0].html), 'reset email HTML must contain zero links');
  assert.ok(!srv.sent[0].text.includes('evil.attacker.test'));
  assert.ok(!srv.sent[0].html.includes('evil.attacker.test'));

  // Transporter uses requireTLS and identical timeouts to /auth/verify-email/send
  assert.equal(srv.transportConfigs.length, 1);
  assert.equal(srv.transportConfigs[0].requireTLS, true);
  assert.equal(srv.transportConfigs[0].connectionTimeout, 10_000);
  assert.equal(srv.transportConfigs[0].greetingTimeout, 10_000);
  assert.equal(srv.transportConfigs[0].socketTimeout, 15_000);
});

test('GET /api/dashboard/logs supports days filter up to 7 days', async (t) => {
  const baseTime = 1_800_000_000_000;
  const dayMs = 24 * 60 * 60 * 1000;
  const { base, store } = await startServer(t, {
    initialClock: baseTime,
    enableAuth: false,
    dashboardPublic: true,
  });

  const makeRow = (id, daysAgo) => ({
    id,
    createdAt: baseTime - daysAgo * dayMs,
    status: 'Verified',
    events: [{ type: 'Verified', at: baseTime - daysAgo * dayMs }],
    subject: `Msg ${daysAgo}d`,
    from: 'no-reply@acme.com',
    to: 'user@example.com',
    appName: 'Acme',
    templateId: 'minimal-light',
    tags: [],
    htmlPreview: '<p>x</p>',
  });

  await store.addLog(makeRow('000000000000000000000001', 0.2));
  await store.addLog(makeRow('000000000000000000000002', 2));
  await store.addLog(makeRow('000000000000000000000003', 5));
  await store.addLog(makeRow('000000000000000000000004', 10));

  const d1 = await (await fetch(`${base}/api/dashboard/logs?days=1`)).json();
  assert.equal(d1.filteredTotal, 1);

  const d3 = await (await fetch(`${base}/api/dashboard/logs?days=3`)).json();
  assert.equal(d3.filteredTotal, 2);

  const d7 = await (await fetch(`${base}/api/dashboard/logs?days=7`)).json();
  assert.equal(d7.filteredTotal, 3);

  // Values > 7 are clamped to 7 days
  const d30 = await (await fetch(`${base}/api/dashboard/logs?days=30`)).json();
  assert.equal(d30.filteredTotal, 3);

  // Unfiltered returns all 4
  const all = await (await fetch(`${base}/api/dashboard/logs`)).json();
  assert.equal(all.filteredTotal, 4);
});

test('Turnstile enforces server-side siteverify on POST /auth/login (action: login) when keys are set', async (t) => {
  let nextOutcome = { ok: true, json: async () => ({ success: true, action: 'signup', hostname: 'dotpost.example.com' }) };

  const { base } = await startServer(t, {
    enableAuth: true,
    baseUrl: 'https://dotpost.example.com',
    turnstile: {
      siteKey: '0x4AAAAAA_sitekey',
      secretKey: '0x4AAAAAA_secret',
      hostnames: ['dotpost.example.com'],
    },
    turnstileFetch: async () => nextOutcome,
  });

  // Create account with valid signup Turnstile token
  const signup = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'login-turnstile@example.com',
      password: 'StrongPassword123!',
      'cf-turnstile-response': 'signup-tok',
    }),
  });
  assert.equal(signup.status, 201);

  // /login CSP allows Turnstile script and iframe
  const loginPage = await fetch(`${base}/login`);
  const csp = loginPage.headers.get('content-security-policy') || '';
  assert.match(csp, /script-src[^;]*https:\/\/challenges\.cloudflare\.com/);
  assert.match(csp, /frame-src[^;]*https:\/\/challenges\.cloudflare\.com/);

  const postLogin = (token) =>
    fetch(`${base}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'login-turnstile@example.com',
        password: 'StrongPassword123!',
        ...(token !== undefined ? { 'cf-turnstile-response': token } : {}),
      }),
    });

  // 1. Missing token -> 400 TURNSTILE_REQUIRED
  const missing = await postLogin(undefined);
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).code, 'TURNSTILE_REQUIRED');

  // 2. Wrong action ('signup' instead of 'login') -> 403 TURNSTILE_FAILED
  nextOutcome = { ok: true, json: async () => ({ success: true, action: 'signup', hostname: 'dotpost.example.com' }) };
  const wrongAction = await postLogin('wrong-action-tok');
  assert.equal(wrongAction.status, 403);
  assert.equal((await wrongAction.json()).code, 'TURNSTILE_FAILED');

  // 3. Valid login action token -> 200
  nextOutcome = { ok: true, json: async () => ({ success: true, action: 'login', hostname: 'dotpost.example.com' }) };
  const ok = await postLogin('valid-login-tok');
  assert.equal(ok.status, 200);
});
