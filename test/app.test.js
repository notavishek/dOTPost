import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp, MAX_ATTEMPTS, OTP_TTL_MS } from '../src/app.js';
import { createMemoryStore } from '../src/store.js';

// Fake SMTP credentials for testing
const SMTP_USER = 'sender@gmail.com';
const SMTP_PASS = 'abcdefghijklmnop'; // 16-letter app password

async function startServer(t, overrides = {}) {
  const sent = [];
  const transports = [];
  let clock = Date.now();
  const app = createApp({
    now: () => clock,
    createTransport: (options) => {
      transports.push(options);
      return {
        sendMail: async (message) => {
          if (overrides.failSend) throw new Error(overrides.failSend);
          sent.push(message);
        },
        close() {},
      };
    },
    ...overrides,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  // Tracks the latest challenge_id returned by /otp/send per smtp_user:recipient, and
  // auto-injects it into /otp/verify bodies that don't explicitly set challenge_id.
  const challenges = new Map();
  const challengeKey = (smtpUser, email) =>
    `${String(smtpUser || '').toLowerCase()}:${String(email || '').toLowerCase()}`;
  const challengeFor = (smtpUser, email) => challenges.get(challengeKey(smtpUser, email));

  const call = async (path, body, { raw } = {}) => {
    const isGet = body === undefined && raw === undefined;
    const headers = { 'content-type': 'application/json' };
    let payload = body;
    if (path === '/otp/verify' && body && typeof body === 'object' && !('challenge_id' in body)) {
      const cid = challengeFor(body.smtp_user, body.email);
      if (cid) payload = { ...body, challenge_id: cid };
    }
    const res = await fetch(base + path, {
      method: isGet ? 'GET' : 'POST',
      headers,
      body: isGet ? undefined : (raw ?? JSON.stringify(payload)),
    });
    const json = await res.json();
    if (path === '/otp/send' && body && json?.challenge_id) {
      challenges.set(challengeKey(body.smtp_user, body.email), json.challenge_id);
    }
    return { status: res.status, body: json };
  };

  const sendBody = (email, extra = {}) => ({
    email,
    smtp_user: SMTP_USER,
    smtp_pass: SMTP_PASS,
    ...extra,
  });

  const verifyBody = (email, code) => ({
    email,
    smtp_user: SMTP_USER,
    code,
  });

  const lastCode = () => sent.at(-1).text.match(/\b(\d{6})\b/)[1];
  return {
    base,
    sent,
    transports,
    call,
    lastCode,
    sendBody,
    verifyBody,
    challengeFor,
    advance: (ms) => (clock += ms),
  };
}

test('health check is public', async (t) => {
  const { call } = await startServer(t);
  const res = await call('/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { status: 'ok' });
});

test('validates required fields for /otp/send', async (t) => {
  const { call, sent } = await startServer(t);
  // Missing email
  assert.equal((await call('/otp/send', { smtp_user: SMTP_USER, smtp_pass: SMTP_PASS })).status, 400);
  // Missing smtp_user
  assert.equal((await call('/otp/send', { email: 'u@example.com', smtp_pass: SMTP_PASS })).status, 400);
  // Missing smtp_pass
  assert.equal((await call('/otp/send', { email: 'u@example.com', smtp_user: SMTP_USER })).status, 400);
  // Invalid email
  for (const email of ['', 'not-an-email', 'a@b.com\r\nBcc: x@y.com']) {
    assert.equal((await call('/otp/send', { email, smtp_user: SMTP_USER, smtp_pass: SMTP_PASS })).status, 400);
  }
  // Invalid app_name
  for (const app_name of ['<script>', 'a'.repeat(51), 42]) {
    assert.equal((await call('/otp/send', { email: 'u@example.com', smtp_user: SMTP_USER, smtp_pass: SMTP_PASS, app_name })).status, 400);
  }
  // Bad JSON
  const badJson = await call('/otp/send', undefined, { raw: '{"email":' });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.body.error, 'Invalid JSON body');
  // Bad smtp_pass (not 16 letters)
  assert.equal((await call('/otp/send', { email: 'u@example.com', smtp_user: SMTP_USER, smtp_pass: 'short' })).status, 400);
  assert.equal(sent.length, 0);
});

test('validates required fields for /otp/verify', async (t) => {
  const { call } = await startServer(t);
  // Missing fields
  assert.equal((await call('/otp/verify', { email: 'u@example.com', smtp_user: SMTP_USER })).status, 400);
  assert.equal((await call('/otp/verify', { email: 'u@example.com', code: '123456' })).status, 400);
  assert.equal((await call('/otp/verify', { smtp_user: SMTP_USER, code: '123456' })).status, 400);
  // Bad code format
  for (const code of ['12345', 'abcdef', '1234567']) {
    const res = await call('/otp/verify', { email: 'u@example.com', smtp_user: SMTP_USER, code });
    assert.equal(res.status, 400);
  }
});

test('sends a 6-digit OTP and verifies it once', async (t) => {
  const { call, sent, lastCode, sendBody, verifyBody } = await startServer(t);
  const send = await call('/otp/send', sendBody('User@Example.com', { app_name: 'PortfolioSite' }));
  assert.equal(send.status, 200);
  assert.equal(send.body.success, true);
  assert.equal(send.body.message, 'OTP sent');
  assert.match(send.body.challenge_id, /^[A-Za-z0-9_-]{16,64}$/);

  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'User@Example.com');
  assert.deepEqual(sent[0].from, { name: 'PortfolioSite', address: SMTP_USER });
  assert.match(sent[0].subject, /PortfolioSite/);
  assert.match(lastCode(), /^[1-9]\d{5}$/);

  // Email matching is case-insensitive; numeric codes are accepted.
  const verify = await call('/otp/verify', verifyBody('user@example.com', Number(lastCode())));
  assert.equal(verify.status, 200);
  assert.deepEqual(verify.body, { verified: true });

  // Can't reuse the code (generic error never leaks whether an OTP existed)
  const reuse = await call('/otp/verify', verifyBody('user@example.com', lastCode()));
  assert.equal(reuse.status, 400);
  assert.equal(reuse.body.error, 'Invalid or expired OTP');
});

test('OTPs are scoped to smtp_user', async (t) => {
  const { call, lastCode, challengeFor } = await startServer(t);
  await call('/otp/send', { email: 'u@example.com', smtp_user: SMTP_USER, smtp_pass: SMTP_PASS });
  const code = lastCode();
  // Verify the same challenge with a different smtp_user → binding mismatch is rejected
  const other = await call('/otp/verify', {
    email: 'u@example.com',
    smtp_user: 'other@gmail.com',
    code,
    challenge_id: challengeFor(SMTP_USER, 'u@example.com'),
  });
  assert.equal(other.body.error, 'Invalid or expired OTP');
  // Verify with the correct smtp_user → success
  const own = await call('/otp/verify', { email: 'u@example.com', smtp_user: SMTP_USER, code });
  assert.equal(own.body.verified, true);
});

test('resending invalidates the previous challenge', async (t) => {
  const { call, sent, lastCode, sendBody, verifyBody, challengeFor } = await startServer(t);
  await call('/otp/send', sendBody('u@example.com'));
  const first = lastCode();
  const firstChallenge = challengeFor(SMTP_USER, 'u@example.com');
  await call('/otp/send', sendBody('u@example.com'));
  const second = lastCode();
  assert.equal(sent.length, 2);
  assert.notEqual(challengeFor(SMTP_USER, 'u@example.com'), firstChallenge);

  // The first challenge is gone even with its own correct code
  const old = await call('/otp/verify', { ...verifyBody('u@example.com', first), challenge_id: firstChallenge });
  assert.equal(old.status, 400);
  assert.equal(old.body.error, 'Invalid or expired OTP');

  const res = await call('/otp/verify', verifyBody('u@example.com', second));
  assert.equal(res.body.verified, true);
});

test('expired OTPs return the generic error and do not count as a failure', async (t) => {
  const store = createMemoryStore();
  const { call, lastCode, sendBody, verifyBody, advance } = await startServer(t, { store });
  await call('/otp/send', sendBody('u@example.com'));
  advance(OTP_TTL_MS + 1);
  const res = await call('/otp/verify', verifyBody('u@example.com', lastCode()));
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { verified: false, error: 'Invalid or expired OTP' });
  assert.equal(await store.getFailure(`${SMTP_USER}:u@example.com`), null);
});

test('15 wrong guesses across resends lock the smtp_user:recipient pair for 24h', async (t) => {
  const { call, lastCode, sendBody, verifyBody } = await startServer(t, {
    sendLimit: { windowMs: 60_000, limit: 100 },
    recipientSendLimit: { windowMs: 60_000, limit: 100 },
    lockout: { windowMs: 24 * 60 * 60 * 1000, maxFailures: 15 },
  });
  const email = 'brute@example.com';
  const wrongFor = (code) => (code === '100000' ? '100001' : '100000');

  for (let i = 1; i < 15; i++) {
    await call('/otp/send', sendBody(email));
    const res = await call('/otp/verify', verifyBody(email, wrongFor(lastCode())));
    assert.equal(res.status, 400);
  }
  await call('/otp/send', sendBody(email));
  const locked = await call('/otp/verify', verifyBody(email, wrongFor(lastCode())));
  assert.equal(locked.status, 429);

  // Subsequent sends are blocked while locked
  assert.equal((await call('/otp/send', sendBody(email))).status, 429);
});

test('mail failure returns 500 and stores nothing', async (t) => {
  let attemptedCode = '';
  const { call, sendBody, verifyBody } = await startServer(t, {
    failSend: 'SMTP down',
    createTransport: () => ({
      sendMail: async (message) => {
        attemptedCode = message.text.match(/\b(\d{6})\b/)[1];
        throw new Error('SMTP down');
      },
      close() {},
    }),
  });
  const originalError = console.error;
  console.error = () => {};
  t.after(() => (console.error = originalError));

  const send = await call('/otp/send', sendBody('u@example.com'));
  assert.equal(send.status, 500);
  assert.equal(send.body.challenge_id, undefined);
  const verify = await call('/otp/verify', {
    ...verifyBody('u@example.com', attemptedCode),
    challenge_id: 'A'.repeat(22),
  });
  assert.equal(verify.body.error, 'Invalid or expired OTP');
});

test('SMTP auth failure returns 401', async (t) => {
  const { call } = await startServer(t, {
    createTransport: () => ({
      sendMail: async () => { throw new Error('535-5.7.8 Username and Password not accepted'); },
      close() {},
    }),
  });
  const res = await call('/otp/send', {
    email: 'u@example.com',
    smtp_user: 'bad@gmail.com',
    smtp_pass: 'abcdefghijklmnop',
  });
  assert.equal(res.status, 401);
  assert.match(res.body.error, /SMTP authentication failed/);
});

test('send requests are rate limited per recipient', async (t) => {
  const { call, sent, sendBody } = await startServer(t, { sendLimit: { windowMs: 60_000, limit: 2 } });
  assert.equal((await call('/otp/send', sendBody('a@example.com'))).status, 200);
  assert.equal((await call('/otp/send', sendBody('A@example.com'))).status, 200);
  const limited = await call('/otp/send', sendBody('a@example.com'));
  assert.equal(limited.status, 429);
  assert.match(limited.body.error, /Too many OTP requests/);

  // Other recipients are unaffected.
  assert.equal((await call('/otp/send', sendBody('b@example.com'))).status, 200);
  assert.equal(sent.length, 3);
});

test('unknown routes return JSON 404', async (t) => {
  const { call } = await startServer(t);
  const res = await call('/nope');
  assert.equal(res.status, 404);
  assert.deepEqual(res.body, { error: 'Not found' });
});

test('uses the configured email template, with app_name overriding {app}', async (t) => {
  const template = {
    appName: 'Acme',
    subject: 'Login code for {app}',
    message: 'Hello from {app} <team>!',
    footer: 'Bye',
  };
  const { call, sent, lastCode, sendBody, verifyBody } = await startServer(t, { template });

  await call('/otp/send', sendBody('u@example.com'));
  assert.equal(sent[0].subject, 'Login code for OTP Service'); // default app_name
  assert.deepEqual(sent[0].from, { name: 'OTP Service', address: SMTP_USER });

  await call('/otp/send', sendBody('u@example.com', { app_name: 'Shop' }));
  assert.equal(sent[1].subject, 'Login code for Shop');
  assert.equal(sent[1].from.name, 'Shop');

  // Verify works with same smtp_user
  await call('/otp/send', sendBody('v@example.com'));
  assert.equal((await call('/otp/verify', verifyBody('v@example.com', lastCode()))).body.verified, true);
});

test('locks an email after too many wrong codes across resends', async (t) => {
  const { call, sent, lastCode, sendBody, verifyBody, advance } = await startServer(t, {
    lockout: { windowMs: 60_000, maxFailures: 3 },
    sendLimit: { windowMs: 60_000, limit: 100 },
  });
  const email = 'victim@example.com';
  const wrongFor = (code) => (code === '100000' ? '100001' : '100000');

  await call('/otp/send', sendBody(email));
  assert.equal((await call('/otp/verify', verifyBody(email, wrongFor(lastCode())))).status, 400);

  await call('/otp/send', sendBody(email));
  assert.equal((await call('/otp/verify', verifyBody(email, wrongFor(lastCode())))).status, 400);

  // 3rd wrong guess triggers the lockout
  await call('/otp/send', sendBody(email));
  const correct = lastCode();
  const locked = await call('/otp/verify', verifyBody(email, wrongFor(correct)));
  assert.equal(locked.status, 429);
  assert.match(locked.body.error, /Too many failed attempts for this email/);

  // While locked: verify is refused and no email is sent
  assert.equal((await call('/otp/verify', verifyBody(email, correct))).status, 429);
  const sentBefore = sent.length;
  assert.equal((await call('/otp/send', sendBody(email))).status, 429);
  assert.equal(sent.length, sentBefore);

  // Other emails are unaffected.
  assert.equal((await call('/otp/send', sendBody('other@example.com'))).status, 200);

  // After the window ends, the email works again.
  advance(60_001);
  assert.equal((await call('/otp/send', sendBody(email))).status, 200);
  assert.equal((await call('/otp/verify', verifyBody(email, lastCode()))).body.verified, true);
});

test('a successful verify resets the failure count', async (t) => {
  const { call, lastCode, sendBody, verifyBody } = await startServer(t, {
    lockout: { windowMs: 60_000, maxFailures: 3 },
    sendLimit: { windowMs: 60_000, limit: 20 },
  });
  const email = 'u@example.com';
  const wrongFor = (code) => (code === '100000' ? '100001' : '100000');

  await call('/otp/send', sendBody(email));
  await call('/otp/verify', verifyBody(email, wrongFor(lastCode())));
  await call('/otp/send', sendBody(email));
  await call('/otp/verify', verifyBody(email, wrongFor(lastCode())));
  await call('/otp/send', sendBody(email));
  assert.equal((await call('/otp/verify', verifyBody(email, lastCode()))).body.verified, true);

  await call('/otp/send', sendBody(email));
  await call('/otp/verify', verifyBody(email, wrongFor(lastCode())));
  await call('/otp/send', sendBody(email));
  const res = await call('/otp/verify', verifyBody(email, wrongFor(lastCode())));
  assert.equal(res.status, 400, 'count restarted after success, so not locked yet');
});

test('accepts per-request custom subject, message and footer in /otp/send', async (t) => {
  const { call, sent, lastCode, sendBody } = await startServer(t);
  const res = await call(
    '/otp/send',
    sendBody('u@example.com', {
      app_name: 'ShopSite',
      subject: 'Welcome to {app} — code inside',
      message: 'Hi <there>, sign in to {app}:',
      footer: 'Expires soon.',
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(sent[0].subject, 'Welcome to ShopSite — code inside');
  assert.match(sent[0].html, /Hi &lt;there&gt;, sign in to ShopSite:/);
  assert.match(sent[0].html, /Expires soon\./);
  assert.ok(sent[0].html.includes(lastCode()));

  // Rejects invalid custom template fields.
  const emptySubj = await call('/otp/send', sendBody('u@example.com', { subject: '   ' }));
  assert.equal(emptySubj.status, 400);
  assert.ok(emptySubj.body.errors.subject);

  const tooLong = await call('/otp/send', sendBody('u@example.com', { message: 'x'.repeat(1001) }));
  assert.equal(tooLong.status, 400);
  assert.ok(tooLong.body.errors.message);
});

test('serves the hosted developer UI at / with security headers', async (t) => {
  const { base } = await startServer(t);
  const htmlRes = await fetch(base + '/');
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get('content-type') || '', /text\/html/);
  assert.match(htmlRes.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
  assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
  const html = await htmlRes.text();
  assert.match(html, /dOTPost/);

  assert.equal((await fetch(base + '/styles.css')).status, 200);
  assert.equal((await fetch(base + '/setup.js')).status, 200);
  assert.equal((await fetch(base + '/dashboard')).status, 200);
  assert.equal((await fetch(base + '/dashboard.js')).status, 200);
  assert.equal((await fetch(base + '/dashboard.css')).status, 200);
  assert.equal((await fetch(base + '/icons/sprite.svg')).status, 200);
  assert.equal((await fetch(base + '/fonts/ibm-plex/sans/ibm-plex-sans-latin-400-normal.woff2')).status, 200);
  assert.equal((await fetch(base + '/fonts/ibm-plex/mono/ibm-plex-mono-latin-400-normal.woff2')).status, 200);
  assert.equal((await fetch(base + '/login')).status, 200);
  assert.equal((await fetch(base + '/signup')).status, 200);
  assert.equal((await fetch(base + '/auth.js')).status, 200);
});

test('hosted UI /api/state and /api/preview work and enforce JSON posts', async (t) => {
  const { base, call } = await startServer(t);
  const state = await call('/api/state');
  assert.equal(state.status, 200);
  assert.equal(state.body.template.appName, 'MyApp');

  const pv = await call('/api/preview', {
    template: { appName: 'Acme', subject: '{app} code', message: 'Hi <b>', footer: 'Bye' },
  });
  assert.equal(pv.status, 200);
  assert.equal(pv.body.subject, 'Acme code');
  assert.match(pv.body.html, /Hi &lt;b&gt;/);
  assert.match(pv.body.html, /482917/);

  const badPv = await call('/api/preview', { template: { appName: '' } });
  assert.equal(badPv.status, 400);
  assert.ok(badPv.body.errors.appName);

  const nonJson = await fetch(base + '/api/preview', {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: 'x',
  });
  assert.equal(nonJson.status, 415);
});

test('two separate serverless instances share OTPs and lockouts via shared store + otpSecret', async (t) => {
  const sharedStore = createMemoryStore();
  const sharedSecret = 'serverless-shared-secret-key-1234567890';

  const instanceA = await startServer(t, { store: sharedStore, otpSecret: sharedSecret });
  const instanceB = await startServer(t, { store: sharedStore, otpSecret: sharedSecret });

  // Send via Instance A, verify on Instance B
  assert.equal((await instanceA.call('/otp/send', instanceA.sendBody('u@example.com'))).status, 200);
  const code = instanceA.lastCode();

  const ok = await instanceB.call('/otp/verify', {
    ...instanceB.verifyBody('u@example.com', code),
    challenge_id: instanceA.challengeFor(SMTP_USER, 'u@example.com'),
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { verified: true });

  // Reusing on Instance A fails because Instance B atomically consumed it
  const reuse = await instanceA.call('/otp/verify', instanceA.verifyBody('u@example.com', code));
  assert.equal(reuse.status, 400);
  assert.equal(reuse.body.error, 'Invalid or expired OTP');
});

test('supports template_id and sanitized custom_html in /otp/send and /api/preview', async (t) => {
  const { call, sent, lastCode, sendBody } = await startServer(t);

  const dark = await call('/otp/send', sendBody('u@example.com', { template_id: 'dark-mode', app_name: 'NightApp' }));
  assert.equal(dark.status, 200);
  assert.match(sent[0].html, /#0f172a/);
  assert.ok(sent[0].html.includes(lastCode()));

  const custom = await call(
    '/otp/send',
    sendBody('v@example.com', {
      template_id: 'custom',
      custom_html: '<section><script>bad()</script><h1>{app}</h1><p>{code}</p></section>',
      app_name: 'CustomApp',
    }),
  );
  assert.equal(custom.status, 200);
  assert.ok(!/<script/i.test(sent[1].html));
  assert.ok(sent[1].html.includes('CustomApp'));
  assert.ok(sent[1].html.includes(lastCode()));

  // Invalid custom HTML missing {code} is rejected
  const missingCode = await call(
    '/otp/send',
    sendBody('w@example.com', { template_id: 'custom', custom_html: '<p>No code</p>' }),
  );
  assert.equal(missingCode.status, 400);
  assert.match(missingCode.body.error, /\{code\}/);

  // /api/state exposes all 12+ templates
  const state = await call('/api/state');
  assert.ok(state.body.templates.length >= 12);
});

test('enforces personal @gmail.com daily safety guardrail and optional strict business-Gmail mode', async (t) => {
  // Option A default: soft daily limit on @gmail.com, business domain unlimited
  const soft = await startServer(t, {
    personalGmailDailyLimit: 2,
    sendLimit: { windowMs: 60_000, limit: 10 },
  });
  const s1 = await soft.call('/otp/send', soft.sendBody('a@example.com'));
  const s2 = await soft.call('/otp/send', soft.sendBody('b@example.com'));
  const s3 = await soft.call('/otp/send', soft.sendBody('c@example.com'));
  assert.equal(s1.status, 200);
  assert.equal(s2.status, 200);
  assert.equal(s3.status, 429);
  assert.equal(s3.body.code, 'PERSONAL_GMAIL_LIMIT');

  // Business Gmail (custom Workspace domain) is not blocked by personal Gmail daily cap
  const biz = await soft.call('/otp/send', {
    email: 'c@example.com',
    smtp_user: 'no-reply@company.com',
    smtp_pass: SMTP_PASS,
  });
  assert.equal(biz.status, 200);

  // Strict mode hard-blocks personal @gmail.com / @googlemail.com
  const strict = await startServer(t, { requireBusinessGmail: true });
  const blocked = await strict.call('/otp/send', strict.sendBody('a@example.com'));
  assert.equal(blocked.status, 400);
  assert.equal(blocked.body.code, 'BUSINESS_GMAIL_REQUIRED');

  const allowedBiz = await strict.call('/otp/send', {
    email: 'a@example.com',
    smtp_user: 'no-reply@company.com',
    smtp_pass: SMTP_PASS,
  });
  assert.equal(allowedBiz.status, 200);
});

test('dashboard works without login in local mode (dashboardPublic) and protects with DASHBOARD_PASSWORD when set', async (t) => {
  // Local mode: dashboardPublic=true opens directly without sign-in
  const local = await startServer(t, { dashboardPublic: true, enableAuth: false });
  const localStatus = await local.call('/api/dashboard/status');
  assert.equal(localStatus.body.enabled, true);
  assert.equal(localStatus.body.requiresAuth, false);
  assert.equal(localStatus.body.authenticated, true);
  assert.equal((await local.call('/api/dashboard/logs')).status, 200);

  // Disabled on cloud when neither dashboardPublic, dashboardPassword, nor auth is enabled
  const off = await startServer(t, { enableAuth: false });
  assert.equal((await off.call('/api/dashboard/status')).body.enabled, false);
  assert.equal((await off.call('/api/dashboard/logs')).status, 503);

  // Enabled with password and explicit TRACK_OPENS=true for open-tracking test
  const { base, call, sent, lastCode, sendBody, verifyBody } = await startServer(t, {
    dashboardPassword: 'super-secret-dashboard-pass',
    trackOpens: true,
  });
  assert.equal((await call('/api/dashboard/status')).body.enabled, true);
  assert.equal((await call('/api/dashboard/logs')).status, 401);

  // Wrong password rejected
  assert.equal((await call('/api/dashboard/login', { password: 'wrong' })).status, 401);

  // Valid login issues HttpOnly cookie
  const loginRes = await fetch(base + '/api/dashboard/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'super-secret-dashboard-pass' }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];

  // Send OTP with tags
  const send = await call('/otp/send', sendBody('alice@example.com', { app_name: 'Portal', tags: ['login', 'prod'] }));
  assert.equal(send.status, 200);
  const realCode = lastCode();

  // Extract tracking pixel URL from sent email
  const pixelMatch = sent[0].html.match(/\/t\/([0-9a-f]{24})\.gif/);
  assert.ok(pixelMatch, 'sent email should contain open-tracking pixel');
  const logId = pixelMatch[1];

  // Simulate Gmail proxy loading the pixel, then direct open
  const proxyHit = await fetch(`${base}/t/${logId}.gif`, {
    headers: { 'user-agent': 'Mozilla/5.0 (compatible; GoogleImageProxy)' },
  });
  assert.equal(proxyHit.status, 200);
  assert.equal(proxyHit.headers.get('content-type'), 'image/gif');

  await fetch(`${base}/t/${logId}.gif`, { headers: { 'user-agent': 'Mozilla/5.0 Chrome/120' } });

  // Verify the code
  assert.equal((await call('/otp/verify', verifyBody('alice@example.com', realCode))).body.verified, true);

  // Fetch logs via dashboard API
  const logsRes = await fetch(`${base}/api/dashboard/logs?tag=login`, {
    headers: { cookie },
  });
  assert.equal(logsRes.status, 200);
  const logsBody = await logsRes.json();
  assert.equal(logsBody.filteredTotal, 1);
  assert.equal(logsBody.logs[0].status, 'Verified');
  assert.deepEqual(logsBody.logs[0].tags, ['login', 'prod']);

  // Fetch detail — verify timeline and that real OTP code is redacted
  const detailRes = await fetch(`${base}/api/dashboard/logs/${logId}`, {
    headers: { cookie },
  });
  assert.equal(detailRes.status, 200);
  const { log } = await detailRes.json();
  assert.deepEqual(
    log.events.map((e) => e.type),
    ['Sent', 'Loaded by proxy', 'First opening', 'Verified'],
  );
  assert.ok(!log.htmlPreview.includes(realCode), 'log preview must NEVER contain plaintext OTP');
  assert.ok(log.htmlPreview.includes('••••••'));
});

test('multi-sender support: one service handles multiple sender emails and filters dashboard logs by sender', async (t) => {
  const { call, lastCode } = await startServer(t, { dashboardPublic: true });

  // Send from two different Business Gmail senders on the same running instance
  assert.equal(
    (
      await call('/otp/send', {
        email: 'user1@example.com',
        smtp_user: 'no-reply@shop.com',
        smtp_pass: SMTP_PASS,
        app_name: 'ShopApp',
        tags: ['checkout'],
      })
    ).status,
    200,
  );
  const shopCode = lastCode();

  assert.equal(
    (
      await call('/otp/send', {
        email: 'user2@example.com',
        smtp_user: 'auth@portal.com',
        smtp_pass: SMTP_PASS,
        app_name: 'PortalApp',
        tags: ['login'],
      })
    ).status,
    200,
  );

  // Verify only the ShopApp OTP
  assert.equal(
    (await call('/otp/verify', { email: 'user1@example.com', smtp_user: 'no-reply@shop.com', code: shopCode })).body
      .verified,
    true,
  );

  // All senders view
  const all = await call('/api/dashboard/logs');
  assert.equal(all.status, 200);
  assert.equal(all.body.total, 2);
  assert.equal(all.body.senders.length, 2);
  assert.deepEqual(
    all.body.senders.map((s) => s.email).sort(),
    ['auth@portal.com', 'no-reply@shop.com'],
  );

  // Filter by shop sender
  const shopLogs = await call('/api/dashboard/logs?from=no-reply@shop.com');
  assert.equal(shopLogs.status, 200);
  assert.equal(shopLogs.body.filteredTotal, 1);
  assert.equal(shopLogs.body.logs[0].from, 'no-reply@shop.com');
  assert.equal(shopLogs.body.stats.total, 1);
  assert.equal(shopLogs.body.stats.verified, 1);
  assert.equal(shopLogs.body.senders.length, 2, 'sender list still shows all active senders');

  // Filter by portal sender
  const portalLogs = await call('/api/dashboard/logs?from=auth@portal.com');
  assert.equal(portalLogs.status, 200);
  assert.equal(portalLogs.body.filteredTotal, 1);
  assert.equal(portalLogs.body.logs[0].from, 'auth@portal.com');
  assert.equal(portalLogs.body.stats.total, 1);
  assert.equal(portalLogs.body.stats.verified, 0);
});
