import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  DEFAULT_PERSONAL_GMAIL_DAILY_LIMIT,
  assertProductionEnv,
  createApp,
  normalizeEmailForLimit,
} from '../src/app.js';
import {
  decryptSecret,
  encryptSecret,
  hashPassword,
  sha256Buf,
  signAccessToken,
  verifyAccessToken,
  verifyPassword,
} from '../src/auth.js';

const SMTP_PASS = 'abcdefghijklmnop';

async function startServer(t, overrides = {}) {
  const sent = [];
  let clock = Date.now();
  const app = createApp({
    now: () => clock,
    otpSecret: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    jwtSecret: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
    createTransport: () => ({
      sendMail: async (message) => {
        sent.push(message);
      },
      close() {},
    }),
    ...overrides,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const lastCode = () => sent.at(-1).text.match(/\b(\d{6})\b/)[1];
  return { base, sent, lastCode, advance: (ms) => (clock += ms) };
}

function extractCookies(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  return raw.map((c) => c.split(';')[0]).join('; ');
}

test('Argon2id password hashing and verification', async () => {
  const hash = await hashPassword('Correct-Horse-Battery-99!');
  assert.match(hash, /^\$argon2id\$/);
  assert.equal(await verifyPassword(hash, 'Correct-Horse-Battery-99!'), true);
  assert.equal(await verifyPassword(hash, 'wrong-password'), false);
});

test('HS256 access tokens reject tampering and expiry', () => {
  let clock = 1_700_000_000_000;
  const secret = sha256Buf('test-jwt-secret');
  const token = signAccessToken({ id: 'u1', email: 'a@b.com', emailVerified: true }, secret, () => clock);
  const decoded = verifyAccessToken(token, secret, () => clock);
  assert.deepEqual(decoded, { id: 'u1', email: 'a@b.com', emailVerified: true, tokenVersion: 0 });

  // Tamper payload
  const parts = token.split('.');
  const fakePayload = Buffer.from(JSON.stringify({ sub: 'admin', typ: 'access', exp: 9999999999 })).toString('base64url');
  assert.equal(verifyAccessToken(`${parts[0]}.${fakePayload}.${parts[2]}`, secret, () => clock), null);

  // Expired after 16 minutes
  clock += 16 * 60 * 1000;
  assert.equal(verifyAccessToken(token, secret, () => clock), null);
});

test('AES-256-GCM encryptSecret / decryptSecret roundtrip and tamper detection', () => {
  const key = sha256Buf('enc-secret-key');
  const enc = encryptSecret('abcdefghijklmnop', key);
  assert.ok(enc.startsWith('v1:'));
  assert.notEqual(enc, 'abcdefghijklmnop');
  assert.equal(decryptSecret(enc, key), 'abcdefghijklmnop');
  assert.throws(() => decryptSecret(`${enc}tampered`, key));
});

test('assertProductionEnv fails cold on Vercel and NODE_ENV=production for missing secrets and Vercel Upstash', () => {
  const validProd = {
    NODE_ENV: 'production',
    OTP_SECRET: 'a'.repeat(32),
    DASHBOARD_PASSWORD: 'strong-password',
    JWT_SECRET: 'b'.repeat(32),
    ENCRYPTION_KEY: 'c'.repeat(32),
  };
  const validVercel = {
    ...validProd,
    VERCEL: '1',
    UPSTASH_REDIS_REST_URL: 'https://db.upstash.io',
    UPSTASH_REDIS_REST_TOKEN: 'tok',
  };

  // Local dev (neither VERCEL nor NODE_ENV=production) does not throw
  assert.doesNotThrow(() => assertProductionEnv({}));

  // NODE_ENV=production requires OTP_SECRET (32+), DASHBOARD_PASSWORD, JWT_SECRET (32+), ENCRYPTION_KEY (32+)
  assert.doesNotThrow(() => assertProductionEnv(validProd));
  assert.throws(() => assertProductionEnv({ ...validProd, OTP_SECRET: 'short' }), /OTP_SECRET/);
  assert.throws(() => assertProductionEnv({ ...validProd, DASHBOARD_PASSWORD: '' }), /DASHBOARD_PASSWORD/);
  assert.throws(() => assertProductionEnv({ ...validProd, JWT_SECRET: 'short' }), /JWT_SECRET/);
  assert.throws(() => assertProductionEnv({ ...validProd, ENCRYPTION_KEY: 'short' }), /ENCRYPTION_KEY/);

  // When auth is disabled (ENABLE_AUTH=false), JWT_SECRET and ENCRYPTION_KEY are not required
  assert.doesNotThrow(() =>
    assertProductionEnv({
      NODE_ENV: 'production',
      ENABLE_AUTH: 'false',
      OTP_SECRET: 'a'.repeat(32),
      DASHBOARD_PASSWORD: 'strong-password',
    }),
  );

  // VERCEL=1 additionally requires Upstash Redis
  assert.throws(() => assertProductionEnv({ ...validProd, VERCEL: '1' }), /UPSTASH_REDIS_REST_URL/);
  assert.throws(
    () => assertProductionEnv({ ...validVercel, UPSTASH_REDIS_REST_TOKEN: '' }),
    /UPSTASH_REDIS_REST_TOKEN/,
  );
  assert.doesNotThrow(() => assertProductionEnv(validVercel));
});

test('shared store enforces IP, auth, and dashboard login rate limits across separate instances', async (t) => {
  const { createMemoryStore } = await import('../src/store.js');
  const sharedStore = createMemoryStore();
  const opts = {
    store: sharedStore,
    dashboardPassword: 'admin-password-123',
    globalLimit: { windowMs: 60_000, limit: 2 },
    authLimit: { windowMs: 60_000, limit: 2 },
    dashboardLoginLimit: { windowMs: 60_000, limit: 2 },
  };
  const instA = await startServer(t, opts);
  const instB = await startServer(t, opts);

  // Global /otp IP limit shared across instA and instB
  assert.equal(
    (await fetch(`${instA.base}/otp/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'a@b.com', smtp_user: 's@b.com', code: '123456' }),
    })).status,
    400,
  );
  assert.equal(
    (await fetch(`${instB.base}/otp/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'a@b.com', smtp_user: 's@b.com', code: '123456' }),
    })).status,
    400,
  );
  assert.equal(
    (await fetch(`${instA.base}/otp/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'a@b.com', smtp_user: 's@b.com', code: '123456' }),
    })).status,
    429,
  );

  // Dashboard login limit shared across instA and instB
  for (const base of [instA.base, instB.base]) {
    const r = await fetch(`${base}/api/dashboard/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
    });
    assert.equal(r.status, 401);
  }
  const blockedDash = await fetch(`${instA.base}/api/dashboard/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'wrong' }),
  });
  assert.equal(blockedDash.status, 429);

  // Auth IP limit shared across instA and instB (different emails so IP bucket is what trips)
  assert.equal(
    (await fetch(`${instA.base}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'one@company.com', password: 'WrongPassword123!' }),
    })).status,
    401,
  );
  assert.equal(
    (await fetch(`${instB.base}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'two@company.com', password: 'WrongPassword123!' }),
    })).status,
    401,
  );
  const blockedAuth = await fetch(`${instA.base}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'three@company.com', password: 'WrongPassword123!' }),
  });
  assert.equal(blockedAuth.status, 429);
});

test('encryptionKey is decoupled from jwtSecret for saved sender App Passwords', async (t) => {
  const { createMemoryStore } = await import('../src/store.js');
  const sharedStore = createMemoryStore();
  const encKey = 'e'.repeat(64);
  const instA = await startServer(t, { store: sharedStore, jwtSecret: '1'.repeat(64), encryptionKey: encKey });
  const instB = await startServer(t, { store: sharedStore, jwtSecret: '2'.repeat(64), encryptionKey: encKey });

  const s = await fetch(`${instA.base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'rot@company.com', password: 'StrongPassword123!' }),
  });
  const cookieA = extractCookies(s);
  assert.equal(
    (await fetch(`${instA.base}/api/senders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookieA },
      body: JSON.stringify({ email: 'auth@company.com', smtp_pass: SMTP_PASS }),
    })).status,
    201,
  );

  // Login on instB (different JWT_SECRET, same ENCRYPTION_KEY) and send using saved sender
  const loginB = await fetch(`${instB.base}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'rot@company.com', password: 'StrongPassword123!' }),
  });
  const cookieB = extractCookies(loginB);
  const sendB = await fetch(`${instB.base}/otp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookieB },
    body: JSON.stringify({ email: 'cust@example.com', smtp_user: 'auth@company.com' }),
  });
  assert.equal(sendB.status, 200);
});

async function sendFor(base, email, extra = {}, headers = {}) {
  const res = await fetch(`${base}/otp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ email, smtp_user: 'auth@company.com', smtp_pass: SMTP_PASS, ...extra }),
  });
  return { status: res.status, body: await res.json() };
}

async function verifyFor(base, body, headers = {}) {
  const res = await fetch(`${base}/otp/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ smtp_user: 'auth@company.com', ...body }),
  });
  return { status: res.status, body: await res.json() };
}

test('20 parallel verifies with the correct code: exactly one succeeds', async (t) => {
  const { base, lastCode } = await startServer(t);
  const send = await sendFor(base, 'race@example.com');
  const challenge_id = send.body.challenge_id;
  const code = lastCode();

  const results = await Promise.all(
    Array.from({ length: 20 }, () => verifyFor(base, { email: 'race@example.com', code, challenge_id })),
  );
  assert.equal(results.filter((r) => r.body.verified === true).length, 1);
  for (const r of results.filter((x) => x.body.verified !== true)) {
    assert.equal(r.status, 400);
    assert.deepEqual(r.body, { verified: false, error: 'Invalid or expired OTP' });
  }
});

test('20 parallel wrong guesses never exceed 5 attempts on one challenge', async (t) => {
  const { createMemoryStore } = await import('../src/store.js');
  const store = createMemoryStore();
  const { base, lastCode } = await startServer(t, { store });
  const send = await sendFor(base, 'brute@example.com');
  const challenge_id = send.body.challenge_id;
  const correct = lastCode();
  const wrong = correct === '100000' ? '100001' : '100000';

  const results = await Promise.all(
    Array.from({ length: 20 }, () => verifyFor(base, { email: 'brute@example.com', code: wrong, challenge_id })),
  );
  for (const r of results) {
    assert.equal(r.status, 400);
    assert.deepEqual(r.body, { verified: false, error: 'Invalid or expired OTP' });
  }
  // Only 5 attempts were applied to the challenge; the other 15 found nothing and counted nothing.
  const failure = await store.getFailure('auth@company.com:brute@example.com');
  assert.equal(failure.count, 5);

  // Challenge is destroyed after 5 attempts, so even the real code fails now
  const after = await verifyFor(base, { email: 'brute@example.com', code: correct, challenge_id });
  assert.equal(after.body.verified, false);
});

test('a challenge allows up to 5 attempts, then is destroyed', async (t) => {
  const { base, lastCode } = await startServer(t);
  const send = await sendFor(base, 'five@example.com');
  const challenge_id = send.body.challenge_id;
  const correct = lastCode();
  const wrong = correct === '100000' ? '100001' : '100000';

  for (let i = 0; i < 4; i++) {
    const r = await verifyFor(base, { email: 'five@example.com', code: wrong, challenge_id });
    assert.equal(r.status, 400);
    assert.equal(r.body.attempts_left, undefined, 'attempts_left must not be exposed');
  }
  // 5th attempt (correct) still works because only 4 wrong attempts were used
  const ok = await verifyFor(base, { email: 'five@example.com', code: correct, challenge_id });
  assert.equal(ok.body.verified, true);

  // New challenge: 5 wrong attempts destroy it
  const send2 = await sendFor(base, 'five@example.com');
  const code2 = lastCode();
  const wrong2 = code2 === '100000' ? '100001' : '100000';
  for (let i = 0; i < 5; i++) {
    await verifyFor(base, { email: 'five@example.com', code: wrong2, challenge_id: send2.body.challenge_id });
  }
  const dead = await verifyFor(base, { email: 'five@example.com', code: code2, challenge_id: send2.body.challenge_id });
  assert.deepEqual(dead.body, { verified: false, error: 'Invalid or expired OTP' });
});

test('missing, expired, and wrong codes return one identical status and body', async (t) => {
  const { base, lastCode, advance } = await startServer(t);

  // Missing (unknown challenge)
  const missing = await verifyFor(base, { email: 'same@example.com', code: '123456', challenge_id: 'Z'.repeat(22) });

  // Wrong
  const s1 = await sendFor(base, 'same@example.com');
  const c1 = lastCode();
  const wrong = await verifyFor(base, {
    email: 'same@example.com',
    code: c1 === '100000' ? '100001' : '100000',
    challenge_id: s1.body.challenge_id,
  });

  // Expired
  const s2 = await sendFor(base, 'same@example.com');
  const c2 = lastCode();
  advance(5 * 60 * 1000 + 1);
  const expired = await verifyFor(base, { email: 'same@example.com', code: c2, challenge_id: s2.body.challenge_id });

  for (const r of [missing, wrong, expired]) {
    assert.equal(r.status, 400);
    assert.deepEqual(r.body, { verified: false, error: 'Invalid or expired OTP' });
  }
});

test('/otp/verify requires a well-formed challenge_id', async (t) => {
  const { base } = await startServer(t);
  const noId = await verifyFor(base, { email: 'x@example.com', code: '123456' });
  assert.equal(noId.status, 400);
  assert.match(noId.body.error, /challenge_id/);
  const badId = await verifyFor(base, { email: 'x@example.com', code: '123456', challenge_id: 'bad id!' });
  assert.equal(badId.status, 400);
  assert.match(badId.body.error, /challenge_id/);
});

test('guesses with an unknown challenge_id never count toward a recipient lockout', async (t) => {
  const { createMemoryStore } = await import('../src/store.js');
  const store = createMemoryStore();
  const { base, lastCode } = await startServer(t, {
    store,
    lockout: { windowMs: 24 * 60 * 60 * 1000, maxFailures: 3 },
  });
  const send = await sendFor(base, 'victim@example.com');
  const code = lastCode();

  // Attacker guesses with random challenge ids against the victim's address
  for (let i = 0; i < 10; i++) {
    const fake = `fake${String(i).padStart(18, '0')}`;
    const r = await verifyFor(base, { email: 'victim@example.com', code: '123456', challenge_id: fake });
    assert.equal(r.status, 400);
  }
  assert.equal(await store.getFailure('auth@company.com:victim@example.com'), null);

  // Victim still verifies normally
  const ok = await verifyFor(base, { email: 'victim@example.com', code, challenge_id: send.body.challenge_id });
  assert.equal(ok.body.verified, true);
});

test('stored HMAC is bound to purpose and tenant', async (t) => {
  const { base, lastCode } = await startServer(t);

  // Purpose binding
  const s = await sendFor(base, 'bind@example.com', { purpose: 'password_reset' });
  const code = lastCode();
  const wrongPurpose = await verifyFor(base, {
    email: 'bind@example.com',
    code,
    challenge_id: s.body.challenge_id,
    purpose: 'login',
  });
  assert.equal(wrongPurpose.body.verified, false);
  const rightPurpose = await verifyFor(base, {
    email: 'bind@example.com',
    code,
    challenge_id: s.body.challenge_id,
    purpose: 'password_reset',
  });
  assert.equal(rightPurpose.body.verified, true);

  // Invalid purpose rejected on send
  const badPurpose = await sendFor(base, 'bind@example.com', { purpose: 'Bad Purpose!' });
  assert.equal(badPurpose.status, 400);

  // Tenant binding: sent with an API key, verifying without that key fails
  const signup = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'tenant@company.com', password: 'StrongPassword123!' }),
  });
  const cookie = extractCookies(signup);
  const { apiKey } = await (
    await fetch(`${base}/api/keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: 'Tenant Key' }),
    })
  ).json();
  const ts = await sendFor(base, 'tenantuser@example.com', {}, { 'x-api-key': apiKey });
  const tcode = lastCode();
  const noTenant = await verifyFor(base, {
    email: 'tenantuser@example.com',
    code: tcode,
    challenge_id: ts.body.challenge_id,
  });
  assert.equal(noTenant.body.verified, false);
  const withTenant = await verifyFor(
    base,
    { email: 'tenantuser@example.com', code: tcode, challenge_id: ts.body.challenge_id },
    { 'x-api-key': apiKey },
  );
  assert.equal(withTenant.body.verified, true);
});

test('global IP rate limiter blocks the 101st request from the same IP', async (t) => {
  const { base } = await startServer(t, {
    sendLimit: { windowMs: 60_000, limit: 200 },
    globalLimit: { windowMs: 15 * 60 * 1000, limit: 100 },
  });
  for (let i = 0; i < 100; i++) {
    const res = await fetch(`${base}/otp/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: `u${i}@example.com`, smtp_user: 'auth@company.com', code: '123456' }),
    });
    assert.equal(res.status, 400);
  }
  const blocked = await fetch(`${base}/otp/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'over@example.com', smtp_user: 'auth@company.com', code: '123456' }),
  });
  assert.equal(blocked.status, 429);
});

test('SaaS auth: signup, login, /auth/me, refresh rotation, replay revocation, and logout', async (t) => {
  const { base } = await startServer(t);

  // Protected route without JWT returns 401
  assert.equal((await fetch(`${base}/auth/me`)).status, 401);

  // Weak password rejected
  const weak = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'alice@company.com', password: 'short' }),
  });
  assert.equal(weak.status, 400);

  // Signup
  const signupRes = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'alice@company.com', password: 'StrongPassword123!' }),
  });
  assert.equal(signupRes.status, 201);
  const cookies1 = extractCookies(signupRes);
  assert.match(cookies1, /otp_access=/);
  assert.match(cookies1, /otp_refresh=/);

  // Duplicate signup rejected with 409
  const dup = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'alice@company.com', password: 'StrongPassword123!' }),
  });
  assert.equal(dup.status, 409);

  // /auth/me succeeds with cookie
  const me = await fetch(`${base}/auth/me`, { headers: { cookie: cookies1 } });
  assert.equal(me.status, 200);
  assert.equal((await me.json()).user.email, 'alice@company.com');

  // Refresh rotates refresh token (one-time use)
  const refreshRes = await fetch(`${base}/auth/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookies1 },
    body: '{}',
  });
  assert.equal(refreshRes.status, 200);
  const cookies2 = extractCookies(refreshRes);
  assert.notEqual(cookies1, cookies2);

  // Replaying old refresh token is rejected AND revokes all user sessions (including cookies2)
  const replay = await fetch(`${base}/auth/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookies1 },
    body: '{}',
  });
  assert.equal(replay.status, 401);
  const revokedNext = await fetch(`${base}/auth/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookies2 },
    body: '{}',
  });
  assert.equal(revokedNext.status, 401);

  // Login works again
  const loginRes = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'alice@company.com', password: 'StrongPassword123!' }),
  });
  assert.equal(loginRes.status, 200);
  const cookies3 = extractCookies(loginRes);

  // Logout revokes session
  const logoutRes = await fetch(`${base}/auth/logout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookies3 },
    body: '{}',
  });
  assert.equal(logoutRes.status, 200);
  const afterLogout = await fetch(`${base}/auth/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookies3 },
    body: '{}',
  });
  assert.equal(afterLogout.status, 401);
});

test('SaaS dogfood email verification via OTP marks account email_verified', async (t) => {
  const { base, lastCode } = await startServer(t, {
    systemSmtp: { user: 'verify@otpservice.dev', pass: SMTP_PASS },
  });
  const signup = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'bob@company.com', password: 'StrongPassword123!' }),
  });
  const cookie = extractCookies(signup);

  const sendRes = await fetch(`${base}/auth/verify-email/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: '{}',
  });
  assert.equal(sendRes.status, 200);
  const { challenge_id: verifyChallengeId } = await sendRes.json();
  const code = lastCode();

  const confirm = await fetch(`${base}/auth/verify-email/confirm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ code, challenge_id: verifyChallengeId }),
  });
  assert.equal(confirm.status, 200);
  const me = await (await fetch(`${base}/auth/me`, { headers: { cookie } })).json();
  assert.equal(me.user.email_verified, true);
});

test('multi-tenant isolation: API keys, saved sender configs, and logs are strictly scoped per user', async (t) => {
  const { base } = await startServer(t);

  // Signup User A & User B
  const resA = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'usera@company.com', password: 'StrongPassword123!' }),
  });
  const cookieA = extractCookies(resA);

  const resB = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'userb@company.com', password: 'StrongPassword123!' }),
  });
  const cookieB = extractCookies(resB);

  // User A saves encrypted sender config & creates an API key
  const saveSenderA = await fetch(`${base}/api/senders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookieA },
    body: JSON.stringify({ email: 'no-reply@companya.com', smtp_pass: SMTP_PASS }),
  });
  assert.equal(saveSenderA.status, 201);
  const senderA = (await saveSenderA.json()).sender;
  assert.equal(senderA.appPasswordEncrypted, undefined, 'encrypted password never returned');

  const keyResA = await fetch(`${base}/api/keys`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookieA },
    body: JSON.stringify({ name: 'Prod Backend' }),
  });
  assert.equal(keyResA.status, 201);
  const { apiKey: keyA } = await keyResA.json();
  assert.match(keyA, /^otp_live_/);

  // User A sends OTP using ONLY X-API-Key (omitting smtp_pass — decrypted from saved sender config!)
  const sendA = await fetch(`${base}/otp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': keyA },
    body: JSON.stringify({
      email: 'customer@example.com',
      smtp_user: 'no-reply@companya.com',
      app_name: 'CompanyA',
    }),
  });
  assert.equal(sendA.status, 200);

  // User A sees 1 log in their dashboard
  const logsA = await (await fetch(`${base}/api/dashboard/logs`, { headers: { cookie: cookieA } })).json();
  assert.equal(logsA.total, 1);
  const logIdA = logsA.logs[0].id;

  // User B sees 0 logs and CANNOT inspect User A's log ID or delete User A's sender
  const logsB = await (await fetch(`${base}/api/dashboard/logs`, { headers: { cookie: cookieB } })).json();
  assert.equal(logsB.total, 0);

  const detailByB = await fetch(`${base}/api/dashboard/logs/${logIdA}`, { headers: { cookie: cookieB } });
  assert.equal(detailByB.status, 404);

  const sendersB = await (await fetch(`${base}/api/senders`, { headers: { cookie: cookieB } })).json();
  assert.equal(sendersB.senders.length, 0);

  const delSenderByB = await fetch(`${base}/api/senders/${senderA.id}`, {
    method: 'DELETE',
    headers: { cookie: cookieB },
  });
  assert.equal(delSenderByB.status, 404);

  // Invalid API key rejected with 401
  const badKey = await fetch(`${base}/otp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'otp_live_invalid' },
    body: JSON.stringify({ email: 'x@example.com', smtp_user: 'no-reply@companya.com' }),
  });
  assert.equal(badKey.status, 401);
});

test('auth endpoints enforce 15 attempts per 15 min per IP/email', async (t) => {
  const { base } = await startServer(t, {
    authLimit: { windowMs: 15 * 60 * 1000, limit: 3 },
  });
  for (let i = 0; i < 3; i++) {
    const r = await fetch(`${base}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'nobody@company.com', password: 'WrongPassword123!' }),
    });
    assert.equal(r.status, 401);
  }
  const blocked = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'nobody@company.com', password: 'WrongPassword123!' }),
  });
  assert.equal(blocked.status, 429);
});

test('audit logs record auth lifecycle events (signup, login, logout)', async (t) => {
  const { createMemoryStore } = await import('../src/store.js');
  const store = createMemoryStore();
  const { base } = await startServer(t, { store });

  const s = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'audit@company.com', password: 'StrongPassword123!' }),
  });
  const cookie = extractCookies(s);
  await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'audit@company.com', password: 'StrongPassword123!' }),
  });
  await fetch(`${base}/auth/logout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: '{}',
  });

  const logs = await store.listAuditLogs(null);
  const actions = logs.map((l) => l.action);
  assert.ok(actions.includes('auth.signup'));
  assert.ok(actions.includes('auth.login'));
  assert.ok(actions.includes('auth.logout'));
});

test('requireEmailVerificationForSenders blocks saving senders until verified', async (t) => {
  const { base, lastCode } = await startServer(t, {
    requireEmailVerificationForSenders: true,
    systemSmtp: { user: 'verify@otpservice.dev', pass: SMTP_PASS },
  });
  const s = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'gate@company.com', password: 'StrongPassword123!' }),
  });
  const cookie = extractCookies(s);

  const blocked = await fetch(`${base}/api/senders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ email: 'auth@company.com', smtp_pass: SMTP_PASS }),
  });
  assert.equal(blocked.status, 403);

  const vSend = await fetch(`${base}/auth/verify-email/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: '{}',
  });
  const { challenge_id: vChallengeId } = await vSend.json();
  await fetch(`${base}/auth/verify-email/confirm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ code: lastCode(), challenge_id: vChallengeId }),
  });

  const allowed = await fetch(`${base}/api/senders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ email: 'auth@company.com', smtp_pass: SMTP_PASS }),
  });
  assert.equal(allowed.status, 201);
});

test('revoked API key is immediately rejected on /otp/send', async (t) => {
  const { base } = await startServer(t);
  const s = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'revoke@company.com', password: 'StrongPassword123!' }),
  });
  const cookie = extractCookies(s);
  const k = await (
    await fetch(`${base}/api/keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: 'Temp Key' }),
    })
  ).json();

  const del = await fetch(`${base}/api/keys/${k.key.id}`, {
    method: 'DELETE',
    headers: { cookie },
  });
  assert.equal(del.status, 200);

  const res = await fetch(`${base}/otp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': k.apiKey },
    body: JSON.stringify({ email: 'u@example.com', smtp_user: 'auth@company.com', smtp_pass: SMTP_PASS }),
  });
  assert.equal(res.status, 401);
});

test('normalizeEmailForLimit lowercases all addresses and strips dots/+suffix only for gmail', () => {
  assert.equal(normalizeEmailForLimit('A.B.C+tag@Gmail.com'), 'abc@gmail.com');
  assert.equal(normalizeEmailForLimit('a.b+123@googlemail.com'), 'ab@gmail.com');
  assert.equal(normalizeEmailForLimit('User.Name+dev@Company.com'), 'user.name+dev@company.com');
});

test('cross-sender per-recipient limit blocks mail bombing across multiple senders', async (t) => {
  const { base } = await startServer(t, {
    sendLimit: { windowMs: 60_000, limit: 10 },
    recipientSendLimit: { windowMs: 60_000, limit: 2 },
  });

  const s1 = await sendFor(base, 'target@company.com', { smtp_user: 'sender1@app1.com' });
  const s2 = await sendFor(base, 'target@company.com', { smtp_user: 'sender2@app2.com' });
  const s3 = await sendFor(base, 'target@company.com', { smtp_user: 'sender3@app3.com' });

  assert.equal(s1.status, 200);
  assert.equal(s2.status, 200);
  assert.equal(s3.status, 429);
  assert.match(s3.body.error, /Too many OTP requests/);

  // Another recipient is unaffected
  const other = await sendFor(base, 'other@company.com', { smtp_user: 'sender3@app3.com' });
  assert.equal(other.status, 200);
});

test('gmail dot/+suffix aliases share limit keys while sending to the original address', async (t) => {
  const { base, sent } = await startServer(t, {
    sendLimit: { windowMs: 60_000, limit: 2 },
    recipientSendLimit: { windowMs: 60_000, limit: 10 },
  });

  const r1 = await sendFor(base, 'Alice.Smith+signup@gmail.com');
  const r2 = await sendFor(base, 'alicesmith+login@googlemail.com');
  const r3 = await sendFor(base, 'a.l.i.c.e.smith@gmail.com');

  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r3.status, 429);

  // Delivered emails preserve the exact original recipient addresses
  assert.equal(sent.length, 2);
  assert.equal(sent[0].to, 'Alice.Smith+signup@gmail.com');
  assert.equal(sent[1].to, 'alicesmith+login@googlemail.com');
});

test('global daily send cap limits total sends across all senders and recipients', async (t) => {
  const { base } = await startServer(t, {
    sendLimit: { windowMs: 60_000, limit: 10 },
    recipientSendLimit: { windowMs: 60_000, limit: 10 },
    globalDailyLimit: { windowMs: 24 * 60 * 60 * 1000, limit: 2 },
  });

  assert.equal((await sendFor(base, 'one@example.com', { smtp_user: 'a@corp1.com' })).status, 200);
  assert.equal((await sendFor(base, 'two@example.com', { smtp_user: 'b@corp2.com' })).status, 200);
  const capped = await sendFor(base, 'three@example.com', { smtp_user: 'c@corp3.com' });
  assert.equal(capped.status, 429);
  assert.match(capped.body.error, /Daily OTP send limit reached/i);
});

test('OAuth providers endpoint reports configuration and redirects unconfigured providers cleanly', async (t) => {
  const { base } = await startServer(t, { enableAuth: true });
  const prov = await fetch(`${base}/auth/providers`).then((r) => r.json());
  assert.deepEqual(prov, {
    authEnabled: true,
    email: true,
    google: false,
    github: false,
    turnstile: { enabled: false, siteKey: '' },
  });

  const gRes = await fetch(`${base}/auth/google`, { redirect: 'manual' });
  assert.equal(gRes.status, 302);
  assert.equal(gRes.headers.get('location'), '/login?error=google_not_configured');

  const ghRes = await fetch(`${base}/auth/github`, { redirect: 'manual' });
  assert.equal(ghRes.status, 302);
  assert.equal(ghRes.headers.get('location'), '/login?error=github_not_configured');
});

test('Google OAuth PKCE flow validates state, requires verified email, and issues auth cookies', async (t) => {
  let googleEmailVerified = true;
  const mockFetch = async (url, opts) => {
    if (String(url).startsWith('https://oauth2.googleapis.com/token')) {
      assert.match(String(opts.body), /code_verifier=/);
      return { ok: true, json: async () => ({ access_token: 'g_tok_123' }) };
    }
    if (String(url).startsWith('https://openidconnect.googleapis.com/v1/userinfo')) {
      return {
        ok: true,
        json: async () => ({ email: 'Founder@Acme.com', email_verified: googleEmailVerified }),
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const { base } = await startServer(t, {
    enableAuth: true,
    baseUrl: 'https://dotpost.example.com',
    oauth: { googleClientId: 'gid-123', googleClientSecret: 'gsec-456' },
    oauthFetch: mockFetch,
  });

  const prov = await fetch(`${base}/auth/providers`).then((r) => r.json());
  assert.equal(prov.google, true);
  assert.equal(prov.github, false);

  // Start Google OAuth
  const startRes = await fetch(`${base}/auth/google`, { redirect: 'manual' });
  assert.equal(startRes.status, 302);
  const authUrl = new URL(startRes.headers.get('location'));
  assert.equal(authUrl.origin, 'https://accounts.google.com');
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authUrl.searchParams.get('redirect_uri'), 'https://dotpost.example.com/auth/google/callback');
  const stateParam = authUrl.searchParams.get('state');
  const stateCookie = extractCookies(startRes);

  // CSRF state mismatch rejected
  const badState = await fetch(`${base}/auth/google/callback?code=abc&state=tampered`, {
    headers: { Cookie: stateCookie },
    redirect: 'manual',
  });
  assert.equal(badState.status, 302);
  assert.equal(badState.headers.get('location'), '/login?error=oauth_state_invalid');

  // Unverified Google email rejected
  googleEmailVerified = false;
  const unverified = await fetch(`${base}/auth/google/callback?code=abc&state=${encodeURIComponent(stateParam)}`, {
    headers: { Cookie: stateCookie },
    redirect: 'manual',
  });
  assert.equal(unverified.status, 302);
  assert.equal(unverified.headers.get('location'), '/login?error=oauth_email_unverified');

  // Valid verified Google login creates user & issues session cookies
  googleEmailVerified = true;
  const okRes = await fetch(`${base}/auth/google/callback?code=abc&state=${encodeURIComponent(stateParam)}`, {
    headers: { Cookie: stateCookie },
    redirect: 'manual',
  });
  assert.equal(okRes.status, 302);
  assert.equal(okRes.headers.get('location'), '/dashboard');
  const sessionCookies = extractCookies(okRes);
  assert.match(sessionCookies, /otp_access=/);
  assert.match(sessionCookies, /otp_refresh=/);

  const meRes = await fetch(`${base}/auth/me`, { headers: { Cookie: sessionCookies } });
  assert.equal(meRes.status, 200);
  const me = await meRes.json();
  assert.equal(me.user.email, 'founder@acme.com');
  assert.equal(me.user.email_verified, true);
});

test('GitHub OAuth flow validates state, selects verified primary email, and issues auth cookies', async (t) => {
  let ghEmails = [
    { email: 'unverified@dev.io', primary: false, verified: false },
    { email: 'dev@github-corp.io', primary: true, verified: true },
  ];
  const mockFetch = async (url) => {
    if (String(url).startsWith('https://github.com/login/oauth/access_token')) {
      return { ok: true, json: async () => ({ access_token: 'gh_tok_789' }) };
    }
    if (String(url).startsWith('https://api.github.com/user/emails')) {
      return { ok: true, json: async () => ghEmails };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const { base } = await startServer(t, {
    enableAuth: true,
    baseUrl: 'https://dotpost.example.com',
    oauth: { githubClientId: 'ghid-1', githubClientSecret: 'ghsec-2' },
    oauthFetch: mockFetch,
  });

  const startRes = await fetch(`${base}/auth/github`, { redirect: 'manual' });
  assert.equal(startRes.status, 302);
  const authUrl = new URL(startRes.headers.get('location'));
  assert.equal(authUrl.origin, 'https://github.com');
  assert.equal(authUrl.searchParams.get('redirect_uri'), 'https://dotpost.example.com/auth/github/callback');
  const stateParam = authUrl.searchParams.get('state');
  const stateCookie = extractCookies(startRes);

  // Reject when GitHub returns only unverified emails
  ghEmails = [{ email: 'nope@dev.io', primary: true, verified: false }];
  const unverified = await fetch(`${base}/auth/github/callback?code=gh1&state=${encodeURIComponent(stateParam)}`, {
    headers: { Cookie: stateCookie },
    redirect: 'manual',
  });
  assert.equal(unverified.status, 302);
  assert.equal(unverified.headers.get('location'), '/login?error=oauth_email_unverified');

  // Succeed with verified primary email
  ghEmails = [{ email: 'dev@github-corp.io', primary: true, verified: true }];
  const okRes = await fetch(`${base}/auth/github/callback?code=gh2&state=${encodeURIComponent(stateParam)}`, {
    headers: { Cookie: stateCookie },
    redirect: 'manual',
  });
  assert.equal(okRes.status, 302);
  assert.equal(okRes.headers.get('location'), '/dashboard');
  const sessionCookies = extractCookies(okRes);

  const meRes = await fetch(`${base}/auth/me`, { headers: { Cookie: sessionCookies } });
  assert.equal(meRes.status, 200);
  const me = await meRes.json();
  assert.equal(me.user.email, 'dev@github-corp.io');
  assert.equal(me.user.email_verified, true);
});

test('personal @gmail.com default daily limit is extra cautious (25) and saving requires explicit risk consent', async (t) => {
  assert.equal(DEFAULT_PERSONAL_GMAIL_DAILY_LIMIT, 25);

  const { createMemoryStore } = await import('../src/store.js');
  const store = createMemoryStore();
  const { base } = await startServer(t, {
    store,
    enableAuth: true,
    requireBusinessGmail: false,
    personalGmailDailyLimit: 25,
  });

  const signup = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'owner@company.com', password: 'StrongPassword123!' }),
  });
  const cookie = extractCookies(signup);

  // Dashboard status exposes live personal Gmail policy for /keys UI
  const statusRes = await fetch(`${base}/api/dashboard/status`, { headers: { cookie } });
  assert.equal(statusRes.status, 200);
  const statusData = await statusRes.json();
  assert.deepEqual(statusData.policy, {
    requireBusinessGmail: false,
    personalGmailDailyLimit: 25,
  });

  // Saving a personal @gmail.com sender without explicit consent is rejected
  const rejected = await fetch(`${base}/api/senders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ email: 'personal.demo@gmail.com', smtp_pass: SMTP_PASS }),
  });
  assert.equal(rejected.status, 400);
  const rejectedBody = await rejected.json();
  assert.equal(rejectedBody.code, 'PERSONAL_GMAIL_CONSENT_REQUIRED');

  // Explicit false is also rejected
  const rejectedFalse = await fetch(`${base}/api/senders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      email: 'personal.demo@gmail.com',
      smtp_pass: SMTP_PASS,
      acknowledge_personal_gmail_risk: false,
    }),
  });
  assert.equal(rejectedFalse.status, 400);
  assert.equal((await rejectedFalse.json()).code, 'PERSONAL_GMAIL_CONSENT_REQUIRED');

  // Explicit true succeeds and records consent in audit log
  const accepted = await fetch(`${base}/api/senders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      email: 'personal.demo@gmail.com',
      smtp_pass: SMTP_PASS,
      acknowledge_personal_gmail_risk: true,
    }),
  });
  assert.equal(accepted.status, 201);
  const audits = await store.listAuditLogs(null);
  const upsertAudit = audits.find((a) => a.action === 'sender.upsert');
  assert.equal(upsertAudit?.metadata?.personalGmailRiskAcknowledged, true);

  // Business domains do not require the personal Gmail risk checkbox
  const biz = await fetch(`${base}/api/senders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ email: 'no-reply@company.com', smtp_pass: SMTP_PASS }),
  });
  assert.equal(biz.status, 201);
});
