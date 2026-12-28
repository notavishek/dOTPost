import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from '../src/app.js';
import { sanitizeCustomHtml, validateTemplate } from '../src/email-template.js';
import { createMemoryStore } from '../src/store.js';

const SMTP_PASS = 'abcdefghijklmnop';

async function startServer(t, overrides = {}) {
  const sent = [];
  let clock = Date.now();
  const store = overrides.store || createMemoryStore({ now: () => clock });
  const app = createApp({
    now: () => clock,
    store,
    otpSecret: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    jwtSecret: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
    encryptionKey: '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff',
    dashboardPassword: 'super-admin-password',
    createTransport: () => ({
      sendMail: async (message) => {
        if (overrides.failSend?.()) throw new Error('550 Bounce');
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
  return { base, sent, store, lastCode, advance: (ms) => (clock += ms) };
}

function extractCookies(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  return raw.map((c) => c.split(';')[0]).join('; ');
}

async function signupUser(base, email) {
  const res = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'StrongPassword123!' }),
  });
  const body = await res.json();
  return { status: res.status, body, cookie: extractCookies(res) };
}

// ---------- 1A: API Keys (closing open relay) ----------
test('1A: requireApiKey blocks unauthenticated /otp/send and /otp/verify, allows user API key and staticApiKey', async (t) => {
  const { base, lastCode } = await startServer(t, {
    requireApiKey: true,
    staticApiKey: 'selfhost_secret_key_1234567890',
  });

  // Unauthenticated send & verify rejected with 401 API_KEY_REQUIRED
  const unauthSend = await fetch(`${base}/otp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'u@example.com', smtp_user: 'auth@acme.com', smtp_pass: SMTP_PASS }),
  });
  assert.equal(unauthSend.status, 401);
  assert.equal((await unauthSend.json()).code, 'API_KEY_REQUIRED');

  const unauthVerify = await fetch(`${base}/otp/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'u@example.com',
      smtp_user: 'auth@acme.com',
      code: '123456',
      challenge_id: 'A'.repeat(22),
    }),
  });
  assert.equal(unauthVerify.status, 401);

  // Self-hosted staticApiKey works
  const staticSend = await fetch(`${base}/otp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'selfhost_secret_key_1234567890' },
    body: JSON.stringify({ email: 'u@example.com', smtp_user: 'auth@acme.com', smtp_pass: SMTP_PASS }),
  });
  assert.equal(staticSend.status, 200);
  const { challenge_id } = await staticSend.json();
  const staticVerify = await fetch(`${base}/otp/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'selfhost_secret_key_1234567890' },
    body: JSON.stringify({ email: 'u@example.com', smtp_user: 'auth@acme.com', code: lastCode(), challenge_id }),
  });
  assert.equal((await staticVerify.json()).verified, true);
});

// ---------- 2A: Verified signup + DNS domain TXT ownership ----------
test('2A: requireVerifiedAccount blocks keys, senders, and sends until email is verified via OTP; DNS TXT verifies sender domain', async (t) => {
  const txtMap = new Map();
  const { base, lastCode } = await startServer(t, {
    requireVerifiedAccount: true,
    systemSmtp: { user: 'verify@otpservice.dev', pass: SMTP_PASS },
    resolveTxt: async (host) => txtMap.get(host) || [],
  });

  const { cookie } = await signupUser(base, 'founder@acme.com');

  // Blocked before email verification
  for (const [path, body] of [
    ['/api/keys', { name: 'Prod' }],
    ['/api/senders', { email: 'auth@acme.com', smtp_pass: SMTP_PASS }],
    ['/otp/send', { email: 'c@example.com', smtp_user: 'auth@acme.com', smtp_pass: SMTP_PASS }],
  ]) {
    const r = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(body),
    });
    assert.equal(r.status, 403, `${path} should block unverified account`);
    assert.equal((await r.json()).code, 'EMAIL_NOT_VERIFIED');
  }

  // Verify account email via OTP
  const verifySend = await fetch(`${base}/auth/verify-email/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: '{}',
  });
  assert.equal(verifySend.status, 200);
  const { challenge_id: verifyChallengeId } = await verifySend.json();
  assert.equal(
    (
      await fetch(`${base}/auth/verify-email/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ code: lastCode(), challenge_id: verifyChallengeId }),
      })
    ).status,
    200,
  );

  // Now creating API keys and saving senders succeeds
  const keyRes = await fetch(`${base}/api/keys`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ name: 'Prod' }),
  });
  assert.equal(keyRes.status, 201);

  const senderRes = await fetch(`${base}/api/senders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ email: 'auth@acme.com', smtp_pass: SMTP_PASS }),
  });
  assert.equal(senderRes.status, 201);
  const { sender } = await senderRes.json();
  assert.ok(sender.verification_record?.host === '_otp-verify.acme.com');
  assert.match(sender.verification_record?.value, /^otp-verify=[0-9a-f]{24}$/);

  // Domain TXT check fails before TXT exists, passes after TXT is added
  const preVerify = await fetch(`${base}/api/senders/${sender.id}/verify-domain`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: '{}',
  });
  assert.equal(preVerify.status, 400);

  txtMap.set(sender.verification_record.host, [[sender.verification_record.value]]);
  const postVerify = await fetch(`${base}/api/senders/${sender.id}/verify-domain`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: '{}',
  });
  assert.equal(postVerify.status, 200);
  const verifiedSender = (await postVerify.json()).sender;
  assert.ok(verifiedSender.verified_at > 0);
});

// ---------- 3A: Per-account tiered quotas, max senders & max API keys ----------
test('3A: enforces per-account hourly/daily quotas (raising after 7 days), max senders, and max API keys', async (t) => {
  const { base, advance } = await startServer(t, {
    sendLimit: { windowMs: 60_000, limit: 100 },
    recipientSendLimit: { windowMs: 60_000, limit: 100 },
    accountQuotas: {
      newDailyLimit: 2,
      establishedDailyLimit: 5,
      establishedAfterDays: 7,
      newHourlyLimit: 2,
      establishedHourlyLimit: 5,
      maxSenders: 2,
      maxApiKeys: 2,
    },
  });

  const { cookie } = await signupUser(base, 'quota@acme.com');

  // Max 2 API keys
  const k1 = await (
    await fetch(`${base}/api/keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: 'K1' }),
    })
  ).json();
  assert.equal(
    (
      await fetch(`${base}/api/keys`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ name: 'K2' }),
      })
    ).status,
    201,
  );
  const k3 = await fetch(`${base}/api/keys`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ name: 'K3' }),
  });
  assert.equal(k3.status, 403);
  assert.equal((await k3.json()).code, 'API_KEY_LIMIT_REACHED');

  // Max 2 saved senders
  for (const email of ['a@acme.com', 'b@acme.com']) {
    assert.equal(
      (
        await fetch(`${base}/api/senders`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie },
          body: JSON.stringify({ email, smtp_pass: SMTP_PASS }),
        })
      ).status,
      201,
    );
  }
  const s3 = await fetch(`${base}/api/senders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ email: 'c@acme.com', smtp_pass: SMTP_PASS }),
  });
  assert.equal(s3.status, 403);
  assert.equal((await s3.json()).code, 'SENDER_LIMIT_REACHED');

  // New account capped at 2 sends
  for (const rcpt of ['u1@example.com', 'u2@example.com']) {
    assert.equal(
      (
        await fetch(`${base}/otp/send`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': k1.apiKey },
          body: JSON.stringify({ email: rcpt, smtp_user: 'a@acme.com', smtp_pass: SMTP_PASS }),
        })
      ).status,
      200,
    );
  }
  const capped = await fetch(`${base}/otp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': k1.apiKey },
    body: JSON.stringify({ email: 'u3@example.com', smtp_user: 'a@acme.com', smtp_pass: SMTP_PASS }),
  });
  assert.equal(capped.status, 429);
  assert.equal((await capped.json()).code, 'ACCOUNT_QUOTA_EXCEEDED');

  // Advance 8 days -> established tier unlocks higher quota (5/day)
  advance(8 * 24 * 60 * 60 * 1000);
  for (const rcpt of ['e1@example.com', 'e2@example.com', 'e3@example.com']) {
    assert.equal(
      (
        await fetch(`${base}/otp/send`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': k1.apiKey },
          body: JSON.stringify({ email: rcpt, smtp_user: 'a@acme.com', smtp_pass: SMTP_PASS }),
        })
      ).status,
      200,
    );
  }
});

// ---------- 4A: Link & phishing restrictions ----------
test('4A: strips <a> and <img> in custom_html by default, rejects URLs in text fields, and restricts enabled links to sender domain', async (t) => {
  // Default: custom_html strips <a> and <img> (preserving text)
  const stripped = sanitizeCustomHtml(
    '<div><a href="https://phish.evil/login">Verify here</a><img src="https://evil.test/x.png" /><p>{code}</p></div>',
  );
  assert.ok(!/<a\b/i.test(stripped), '<a> must be stripped when allowLinks=false');
  assert.ok(!/<img\b/i.test(stripped), '<img> must be stripped when allowLinks=false');
  assert.ok(stripped.includes('Verify here'));
  assert.ok(stripped.includes('{code}'));

  // When allowLinks=true with allowedHost=acme.com, same-domain https links stay, third-party links are stripped
  const scoped = sanitizeCustomHtml(
    '<div><a href="https://app.acme.com/help">Help</a><a href="https://evil.com/phish">Bad</a><p>{code}</p></div>',
    { allowLinks: true, allowedHost: 'acme.com' },
  );
  assert.match(scoped, /href="https:\/\/app\.acme\.com\/help"/);
  assert.ok(!/evil\.com/i.test(scoped), 'third-party link href must be stripped');

  // URLs in subject / message / footer are rejected by default
  const urlInMsg = validateTemplate({ message: 'Click https://evil.test/steal for your code' });
  assert.ok(urlInMsg.errors?.message);
  const urlInFooter = validateTemplate({ footer: 'Visit www.phish.test now' });
  assert.ok(urlInFooter.errors?.footer);
  const urlInSubject = validateTemplate({ subject: 'Login at http://evil.test' });
  assert.ok(urlInSubject.errors?.subject);

  // End-to-end /otp/send rejects phishing URL in message
  const { base } = await startServer(t);
  const phishRes = await fetch(`${base}/otp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'victim@example.com',
      smtp_user: 'auth@acme.com',
      smtp_pass: SMTP_PASS,
      message: 'Sign in at https://phish.evil/login with code:',
    }),
  });
  assert.equal(phishRes.status, 400);
});

// ---------- 5A: Blocked senders, admin account suspension, and auto-suspend ----------
test('5A: blockedSenders, admin suspend/unsuspend (immediate revocation), and auto-suspend on high failure rate', async (t) => {
  let failNow = false;
  const { base, store } = await startServer(t, {
    blockedSenders: ['spammer@bad.com', '@blockeddomain.test'],
    accountAutoSuspendFailRate: 0.75,
    accountAutoSuspendMinSamples: 2,
    sendLimit: { windowMs: 60_000, limit: 50 },
    recipientSendLimit: { windowMs: 60_000, limit: 50 },
    failSend: () => failNow,
  });

  // Self-hosted sender blocklist (exact address + @domain)
  const b1 = await fetch(`${base}/otp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'u@example.com', smtp_user: 'spammer@bad.com', smtp_pass: SMTP_PASS }),
  });
  assert.equal(b1.status, 403);
  assert.equal((await b1.json()).code, 'SENDER_BLOCKED');

  const b2 = await fetch(`${base}/otp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'u@example.com', smtp_user: 'any@blockeddomain.test', smtp_pass: SMTP_PASS }),
  });
  assert.equal(b2.status, 403);
  assert.equal((await b2.json()).code, 'SENDER_BLOCKED');

  // SaaS user signup + API key
  const { body: u1Body, cookie: u1Cookie } = await signupUser(base, 'abuser@acme.com');
  const { apiKey } = await (
    await fetch(`${base}/api/keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: u1Cookie },
      body: JSON.stringify({ name: 'Key' }),
    })
  ).json();

  // Admin logs in via dashboard password and suspends user
  const adminLogin = await fetch(`${base}/api/dashboard/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'super-admin-password' }),
  });
  const adminCookie = extractCookies(adminLogin);

  const sus = await fetch(`${base}/api/admin/users/${u1Body.user.id}/suspend`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: adminCookie },
    body: JSON.stringify({ reason: 'Phishing complaint' }),
  });
  assert.equal(sus.status, 200);
  assert.equal((await sus.json()).user.status, 'suspended');

  // Suspended user's API key, JWT cookie, and login are immediately rejected with 403 ACCOUNT_SUSPENDED
  const keyBlocked = await fetch(`${base}/otp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
    body: JSON.stringify({ email: 'u@example.com', smtp_user: 'auth@acme.com', smtp_pass: SMTP_PASS }),
  });
  assert.equal(keyBlocked.status, 403);
  assert.equal((await keyBlocked.json()).code, 'ACCOUNT_SUSPENDED');

  const meBlocked = await fetch(`${base}/auth/me`, { headers: { cookie: u1Cookie } });
  assert.equal(meBlocked.status, 403);
  assert.equal((await meBlocked.json()).code, 'ACCOUNT_SUSPENDED');

  const loginBlocked = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'abuser@acme.com', password: 'StrongPassword123!' }),
  });
  assert.equal(loginBlocked.status, 403);
  assert.equal((await loginBlocked.json()).code, 'ACCOUNT_SUSPENDED');

  // Admin unsuspends user -> works again
  const unsus = await fetch(`${base}/api/admin/users/${u1Body.user.id}/unsuspend`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: adminCookie },
    body: '{}',
  });
  assert.equal(unsus.status, 200);
  assert.equal((await unsus.json()).user.status, 'active');

  // Auto-suspend after 2 failed sends (100% >= 75%)
  failNow = true;
  await fetch(`${base}/otp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
    body: JSON.stringify({ email: 'x1@example.com', smtp_user: 'auth@acme.com', smtp_pass: SMTP_PASS }),
  });
  await fetch(`${base}/otp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
    body: JSON.stringify({ email: 'x2@example.com', smtp_user: 'auth@acme.com', smtp_pass: SMTP_PASS }),
  });

  failNow = false;
  const afterAuto = await fetch(`${base}/otp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
    body: JSON.stringify({ email: 'x3@example.com', smtp_user: 'auth@acme.com', smtp_pass: SMTP_PASS }),
  });
  assert.equal(afterAuto.status, 403);
  assert.equal((await afterAuto.json()).code, 'ACCOUNT_SUSPENDED');

  const audits = await store.listAuditLogs(u1Body.user.id);
  const actions = audits.map((a) => a.action);
  assert.ok(actions.includes('admin.user_suspended'));
  assert.ok(actions.includes('admin.user_unsuspended'));
  assert.ok(actions.includes('system.account_auto_suspended'));
});
