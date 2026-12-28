import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from '../src/app.js';
import { buildPoolConfig, createMemoryStore } from '../src/store.js';
import { sanitizeCustomHtml } from '../src/email-template.js';

const SMTP_PASS = 'abcdefghijklmnop';

async function startServer(t, overrides = {}) {
  const sent = [];
  let clock = Date.now();
  const store = overrides.store || createMemoryStore({ now: () => clock });
  const app = createApp({
    store,
    now: () => clock,
    otpSecret: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    jwtSecret: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
    encryptionKey: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    createTransport: ({ auth }) => ({
      sendMail: async (message) => {
        if (overrides.validSmtpPass && auth?.pass !== overrides.validSmtpPass) {
          const err = new Error('535 5.7.8 Username and Password not accepted');
          err.code = 'EAUTH';
          err.responseCode = 535;
          throw err;
        }
        sent.push({ ...message, auth });
      },
      close() {},
    }),
    ...overrides,
  });
  const server = app.listen(0);
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    store,
    sent,
    advance: (ms) => {
      clock += ms;
    },
  };
}

function extractCookies(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  return raw.map((c) => c.split(';')[0]).join('; ');
}

test('Audit #2: /auth/verify-email/send refuses caller-supplied SMTP fallback when SYSTEM_SMTP is unset', async (t) => {
  const { base, sent } = await startServer(t, {
    enableAuth: true,
    systemSmtp: null,
  });

  const signup = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'attacker@evil.com', password: 'StrongPassword123!' }),
  });
  assert.equal(signup.status, 201);
  const cookie = extractCookies(signup);

  // Attacker supplies their own SMTP creds trying to read the OTP from their Sent folder
  const res = await fetch(`${base}/auth/verify-email/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ smtp_user: 'attacker@evil.com', smtp_pass: SMTP_PASS }),
  });
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.code, 'SYSTEM_SMTP_NOT_CONFIGURED');
  assert.equal(sent.length, 0);
});

test('Audit #1: OAuth sign-in on pre-registered unverified account wipes attacker password, sessions, JWTs, API keys, and senders', async (t) => {
  const mockFetch = async (url) => {
    if (String(url).startsWith('https://oauth2.googleapis.com/token')) {
      return { ok: true, json: async () => ({ access_token: 'gtok-victim' }) };
    }
    if (String(url).startsWith('https://openidconnect.googleapis.com/v1/userinfo')) {
      return {
        ok: true,
        json: async () => ({ email: 'victim@company.com', email_verified: true }),
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const { base } = await startServer(t, {
    enableAuth: true,
    requireVerifiedAccount: false, // allow attacker to plant keys/senders even before verification
    baseUrl: 'https://dotpost.example.com',
    oauth: { googleClientId: 'gid-1', googleClientSecret: 'gsec-2' },
    oauthFetch: mockFetch,
  });

  // 1. Attacker pre-registers victim@company.com with attacker's password, plants sender & API key
  const preReg = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'victim@company.com', password: 'AttackerPassword123!' }),
  });
  assert.equal(preReg.status, 201);
  const attackerCookie = extractCookies(preReg);
  const { user: preUser, accessToken: attackerAccessJwt } = await preReg.json();

  const plantSender = await fetch(`${base}/api/senders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: attackerCookie },
    body: JSON.stringify({ email: 'planted@evil.com', smtp_pass: SMTP_PASS }),
  });
  assert.equal(plantSender.status, 201);

  const plantKey = await fetch(`${base}/api/keys`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: attackerCookie },
    body: JSON.stringify({ name: 'Attacker Backdoor Key' }),
  });
  assert.equal(plantKey.status, 201);
  const { apiKey: attackerApiKey } = await plantKey.json();

  // 2. Real victim later signs in via Google OAuth
  const startRes = await fetch(`${base}/auth/google`, { redirect: 'manual' });
  const authUrl = new URL(startRes.headers.get('location'));
  const stateParam = authUrl.searchParams.get('state');
  const stateCookie = extractCookies(startRes);

  const cbRes = await fetch(
    `${base}/auth/google/callback?code=vcode&state=${encodeURIComponent(stateParam)}`,
    { headers: { Cookie: stateCookie }, redirect: 'manual' },
  );
  assert.equal(cbRes.status, 302);
  assert.equal(cbRes.headers.get('location'), '/dashboard');
  const victimCookie = extractCookies(cbRes);

  // Victim gets a brand-new user ID, verified email, and 0 pre-planted senders or API keys
  const victimMe = await (await fetch(`${base}/auth/me`, { headers: { cookie: victimCookie } })).json();
  assert.equal(victimMe.user.email, 'victim@company.com');
  assert.equal(victimMe.user.email_verified, true);
  assert.notEqual(victimMe.user.id, preUser.id, 'must rotate to fresh user ID to invalidate pre-issued JWTs');

  const victimSenders = await (
    await fetch(`${base}/api/senders`, { headers: { cookie: victimCookie } })
  ).json();
  assert.equal(victimSenders.senders.length, 0);

  const victimKeys = await (
    await fetch(`${base}/api/keys`, { headers: { cookie: victimCookie } })
  ).json();
  assert.equal(victimKeys.keys.length, 0);

  // Victim saves their own real sender
  const saveReal = await fetch(`${base}/api/senders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: victimCookie },
    body: JSON.stringify({ email: 'no-reply@company.com', smtp_pass: SMTP_PASS }),
  });
  assert.equal(saveReal.status, 201);

  // 3. ALL attacker credentials are dead: password, refresh cookie, pre-issued access JWT, and API key
  const attackerLogin = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'victim@company.com', password: 'AttackerPassword123!' }),
  });
  assert.equal(attackerLogin.status, 401);

  const attackerRefresh = await fetch(`${base}/auth/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: attackerCookie },
    body: '{}',
  });
  assert.equal(attackerRefresh.status, 401);

  const attackerJwtAttempt = await fetch(`${base}/otp/send`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${attackerAccessJwt}`,
    },
    body: JSON.stringify({ email: 'target@example.com', smtp_user: 'no-reply@company.com' }),
  });
  assert.equal(attackerJwtAttempt.status, 401);

  const attackerKeyAttempt = await fetch(`${base}/otp/send`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': attackerApiKey,
    },
    body: JSON.stringify({ email: 'target@example.com', smtp_user: 'no-reply@company.com' }),
  });
  assert.equal(attackerKeyAttempt.status, 401);
});

test('Audit #3: tenant-scoped send limits & post-SMTP global cap prevent cross-user DoS', async (t) => {
  const { base } = await startServer(t, {
    enableAuth: true,
    requireApiKey: true,
    requireVerifiedAccount: false,
    validSmtpPass: SMTP_PASS,
    sendLimit: { windowMs: 60_000, limit: 3 },
    recipientSendLimit: { windowMs: 60_000, limit: 3 },
    globalDailyLimit: { windowMs: 24 * 60 * 60 * 1000, limit: 2 },
  });

  // Victim A sets up their sender + API key
  const regA = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'victima@acme.com', password: 'StrongPassword123!' }),
  });
  const cookieA = extractCookies(regA);
  await fetch(`${base}/api/senders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookieA },
    body: JSON.stringify({ email: 'no-reply@acme.com', smtp_pass: SMTP_PASS }),
  });
  const keyA = (
    await (
      await fetch(`${base}/api/keys`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: cookieA },
        body: JSON.stringify({ name: 'Victim A Key' }),
      })
    ).json()
  ).apiKey;

  // Attacker B gets their own account + API key
  const regB = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'attackerb@evil.com', password: 'StrongPassword123!' }),
  });
  const cookieB = extractCookies(regB);
  const keyB = (
    await (
      await fetch(`${base}/api/keys`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: cookieB },
        body: JSON.stringify({ name: 'Attacker B Key' }),
      })
    ).json()
  ).apiKey;

  // Attacker B fires 5 requests with a wrong password naming Victim A's sender & customer
  for (let i = 0; i < 5; i++) {
    const r = await fetch(`${base}/otp/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': keyB },
      body: JSON.stringify({
        email: 'customer@buyer.com',
        smtp_user: 'no-reply@acme.com',
        smtp_pass: 'zzzzzzzzzzzzzzzz', // wrong password
      }),
    });
    assert.ok(r.status === 401 || r.status === 429);
  }

  // Victim A's legitimate send MUST STILL SUCCEED (not blocked by Attacker B's wrong-password spam!)
  const victimSend1 = await fetch(`${base}/otp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': keyA },
    body: JSON.stringify({
      email: 'customer@buyer.com',
      smtp_user: 'no-reply@acme.com',
    }),
  });
  assert.equal(victimSend1.status, 200);

  // Second legitimate send succeeds, third hits globalDailyLimit (2)
  const victimSend2 = await fetch(`${base}/otp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': keyA },
    body: JSON.stringify({
      email: 'customer2@buyer.com',
      smtp_user: 'no-reply@acme.com',
    }),
  });
  assert.equal(victimSend2.status, 200);

  const victimSend3 = await fetch(`${base}/otp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': keyA },
    body: JSON.stringify({
      email: 'customer3@buyer.com',
      smtp_user: 'no-reply@acme.com',
    }),
  });
  assert.equal(victimSend3.status, 429);
});

test('Audit #4: API keys are rejected on /api/keys, /api/senders, /auth/me, and /auth/verify-email/*', async (t) => {
  const { base } = await startServer(t, {
    enableAuth: true,
    requireVerifiedAccount: false,
    systemSmtp: { user: 'sys@dotpost.test', pass: SMTP_PASS },
  });

  const reg = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'dev@acme.com', password: 'StrongPassword123!' }),
  });
  const cookie = extractCookies(reg);

  const senderRes = await fetch(`${base}/api/senders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ email: 'no-reply@acme.com', smtp_pass: SMTP_PASS }),
  });
  const senderId = (await senderRes.json()).sender.id;

  const keyRes = await fetch(`${base}/api/keys`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ name: 'Send-Only Key' }),
  });
  const { apiKey, key: keyMeta } = await keyRes.json();

  const forbiddenCalls = [
    ['GET', '/api/keys'],
    ['POST', '/api/keys', { name: 'Escalated Key' }],
    ['DELETE', `/api/keys/${keyMeta.id}`],
    ['GET', '/api/senders'],
    ['POST', '/api/senders', { email: 'evil@acme.com', smtp_pass: SMTP_PASS }],
    ['POST', `/api/senders/${senderId}/verify-domain`, {}],
    ['DELETE', `/api/senders/${senderId}`],
    ['GET', '/auth/me'],
    ['POST', '/auth/verify-email/send', {}],
    ['POST', '/auth/verify-email/confirm', { code: '123456' }],
  ];

  for (const [method, path, body] of forbiddenCalls) {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: {
        'x-api-key': apiKey,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    assert.equal(r.status, 403, `Expected 403 for ${method} ${path} with X-API-Key, got ${r.status}`);
    const data = await r.json();
    assert.equal(data.code, 'SESSION_AUTH_REQUIRED');
  }

  // Same API key still works for its intended scope: /otp/send and read-only /api/dashboard/logs
  const sendRes = await fetch(`${base}/otp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
    body: JSON.stringify({ email: 'user@example.com', smtp_user: 'no-reply@acme.com' }),
  });
  assert.equal(sendRes.status, 200);

  const logsRes = await fetch(`${base}/api/dashboard/logs`, {
    headers: { 'x-api-key': apiKey },
  });
  assert.equal(logsRes.status, 200);
});

test('Audit #5: x-admin-password header is rate-limited against brute-force guesses', async (t) => {
  const { base } = await startServer(t, {
    enableAuth: true,
    dashboardPassword: 'SuperStrongAdminPassword!',
    dashboardLoginLimit: { windowMs: 60_000, limit: 3 },
  });

  for (let i = 0; i < 3; i++) {
    const r = await fetch(`${base}/api/admin/users/nonexistent/suspend`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-admin-password': `wrong-guess-${i}`,
      },
      body: '{}',
    });
    assert.equal(r.status, 401);
  }

  const throttled = await fetch(`${base}/api/admin/users/nonexistent/suspend`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-admin-password': 'SuperStrongAdminPassword!',
    },
    body: '{}',
  });
  assert.equal(throttled.status, 429);
  assert.ok(Number(throttled.headers.get('retry-after')) >= 1);
});

test('Audit #6: remote PostgreSQL TLS verifies certificates by default and supports custom CA or explicit insecure opt-out', () => {
  const remoteDefault = buildPoolConfig('postgres://u:p@db.example.com:5432/app?sslmode=require', {});
  assert.deepEqual(remoteDefault.ssl, { rejectUnauthorized: true });

  const withCa = buildPoolConfig('postgres://u:p@db.example.com:5432/app', {
    DATABASE_CA_CERT: '-----BEGIN CERTIFICATE-----\\nTESTCA\\n-----END CERTIFICATE-----',
  });
  assert.equal(withCa.ssl.rejectUnauthorized, true);
  assert.equal(withCa.ssl.ca, '-----BEGIN CERTIFICATE-----\nTESTCA\n-----END CERTIFICATE-----');

  const insecure = buildPoolConfig('postgres://u:p@db.example.com:5432/app', {
    DATABASE_SSL_INSECURE: 'true',
  });
  assert.deepEqual(insecure.ssl, { rejectUnauthorized: false });

  const local = buildPoolConfig('postgres://u:p@localhost:5432/app', {});
  assert.equal(local.ssl, undefined);
});

test('Audit #7: sanitizeCustomHtml enforces nestingLimit against deeply nested HTML DoS payloads', () => {
  const deep = '<div>'.repeat(80) + '{code}' + '</div>'.repeat(80);
  const cleaned = sanitizeCustomHtml(deep);
  assert.ok(cleaned.includes('{code}'));
  const openDivs = (cleaned.match(/<div>/g) || []).length;
  assert.ok(openDivs <= 21, `Expected nesting capped at ~20, got ${openDivs}`);
});

test('OAuth sign-in keeps an account whose email was already verified', async (t) => {
  const mockFetch = async (url) => ({
    ok: true,
    json: async () =>
      String(url).includes('token')
        ? { access_token: 'gtok-owner' }
        : { email: 'owner@corp.com', email_verified: true },
  });
  const { base, sent } = await startServer(t, {
    enableAuth: true,
    systemSmtp: { user: 'system@corp.com', pass: SMTP_PASS },
    oauth: { googleClientId: 'gid', googleClientSecret: 'gsec' },
    oauthFetch: mockFetch,
  });

  const reg = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'owner@corp.com', password: 'OwnerPassword123!' }),
  });
  const cookie = extractCookies(reg);

  const verifySend = await fetch(`${base}/auth/verify-email/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: '{}',
  });
  const { challenge_id: verifyChallengeId } = await verifySend.json();
  const code = sent.at(-1).text.match(/\b\d{6}\b/)[0];
  await fetch(`${base}/auth/verify-email/confirm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ code, challenge_id: verifyChallengeId }),
  });

  const startRes = await fetch(`${base}/auth/google`, { redirect: 'manual' });
  const stateParam = new URL(startRes.headers.get('location')).searchParams.get('state');
  const stateCookie = extractCookies(startRes);
  const cbRes = await fetch(
    `${base}/auth/google/callback?code=c&state=${encodeURIComponent(stateParam)}`,
    { headers: { Cookie: stateCookie }, redirect: 'manual' },
  );
  assert.equal(cbRes.status, 302);
  assert.equal(cbRes.headers.get('location'), '/dashboard');

  // Original verified owner password still works
  const login = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'owner@corp.com', password: 'OwnerPassword123!' }),
  });
  assert.equal(login.status, 200);
});

test('OAuth never signs in to an unverified account re-registered mid-replacement (DUPLICATE_EMAIL race)', async (t) => {
  const store = createMemoryStore();
  const origDelete = store.deleteUser;
  store.deleteUser = async (id) => {
    const old = await store.getUserById(id);
    await origDelete(id);
    await store.createUser({ ...old, id: 'planted-again' });
  };
  const mockFetch = async (url) => ({
    ok: true,
    json: async () =>
      String(url).includes('token')
        ? { access_token: 'gtok' }
        : { email: 'race@corp.com', email_verified: true },
  });
  const { base } = await startServer(t, {
    store,
    enableAuth: true,
    oauth: { googleClientId: 'gid', googleClientSecret: 'gsec' },
    oauthFetch: mockFetch,
  });

  await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'race@corp.com', password: 'AttackerPassword123!' }),
  });

  const startRes = await fetch(`${base}/auth/google`, { redirect: 'manual' });
  const stateParam = new URL(startRes.headers.get('location')).searchParams.get('state');
  const stateCookie = extractCookies(startRes);
  const cbRes = await fetch(
    `${base}/auth/google/callback?code=c&state=${encodeURIComponent(stateParam)}`,
    { headers: { Cookie: stateCookie }, redirect: 'manual' },
  );
  assert.equal(cbRes.status, 302);
  assert.equal(cbRes.headers.get('location'), '/login?error=oauth_exchange_failed');
  assert.ok(!extractCookies(cbRes).includes('otp_access='));
});

test('requests rejected by sender policy release held recipient & global caps', async (t) => {
  const { base } = await startServer(t, {
    requireBusinessGmail: true,
    recipientSendLimit: { windowMs: 60_000, limit: 2 },
    globalDailyLimit: { windowMs: 60_000, limit: 2 },
  });

  for (let i = 0; i < 4; i++) {
    const r = await fetch(`${base}/otp/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'customer@x.com',
        smtp_user: `x${i}@gmail.com`,
        smtp_pass: SMTP_PASS,
      }),
    });
    assert.equal(r.status, 400);
  }

  const ok = await fetch(`${base}/otp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'customer@x.com',
      smtp_user: 'no-reply@corp.com',
      smtp_pass: SMTP_PASS,
    }),
  });
  assert.equal(ok.status, 200);
});
