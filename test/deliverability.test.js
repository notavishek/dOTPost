import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from '../src/app.js';
import {
  evaluateSenderHealth,
  isBusinessDomain,
  scoreTemplate,
  validateDnsRecords,
} from '../src/deliverability.js';

const SMTP_PASS = 'abcdefghijklmnop';

test('isBusinessDomain rejects @gmail.com and @googlemail.com unless opted out', () => {
  assert.equal(isBusinessDomain('no-reply@company.com'), true);
  assert.equal(isBusinessDomain('me@gmail.com'), false);
  assert.equal(isBusinessDomain('me@googlemail.com'), false);
  assert.equal(isBusinessDomain('me@gmail.com', { allowPersonal: true }), true);
  assert.equal(isBusinessDomain('not-an-email'), false);
});

test('validateDnsRecords scores SPF, DKIM, and DMARC records accurately', async () => {
  const fullDns = async (host) => {
    if (host === 'company.com') return [['v=spf1 include:_spf.google.com ~all']];
    if (host === '_dmarc.company.com') return [['v=DMARC1; p=quarantine; rua=mailto:dmarc@company.com']];
    if (host === 'google._domainkey.company.com') return [['v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4']];
    return [];
  };
  const ok = await validateDnsRecords('no-reply@company.com', { resolveTxt: fullDns });
  assert.equal(ok.valid, true);
  assert.equal(ok.domain, 'company.com');
  assert.equal(ok.score, 100);
  assert.equal(ok.spf.includesGoogle, true);
  assert.equal(ok.dkim.found, true);
  assert.equal(ok.dmarc.policy, 'quarantine');
  assert.equal(ok.warnings.length, 0);

  const missingDns = await validateDnsRecords('bare.example', { resolveTxt: async () => [] });
  assert.equal(missingDns.score, 0);
  assert.equal(missingDns.warnings.length, 3);
});

test('scoreTemplate penalizes spam words, ALL CAPS subjects, tracking pixels, and excess links', () => {
  const clean = scoreTemplate({
    subject: 'Your Acme verification code',
    html: '<p>Your code is 123456</p>',
    text: 'Your code is 123456',
  });
  assert.equal(clean.score, 100);
  assert.equal(clean.grade, 'A');

  const spammy = scoreTemplate({
    subject: 'ACT NOW!!! FREE MONEY $$$',
    html: '<a href="https://a.com">1</a><a href="https://b.com">2</a><a href="https://c.com">3</a><img src="https://x/t/0123456789abcdef01234567.gif" width="1" height="1" />',
    text: '',
  });
  assert.ok(spammy.score < 50);
  assert.equal(spammy.hasTrackingPixel, true);
  assert.ok(spammy.warnings.length >= 4);
});

test('evaluateSenderHealth triggers auto-pause when failure rate crosses threshold', () => {
  assert.equal(evaluateSenderHealth({ count: 5, failed: 5 }, { failRateThreshold: 0.5, minSamples: 10 }).paused, false);
  const paused = evaluateSenderHealth({ count: 10, failed: 6 }, { failRateThreshold: 0.5, minSamples: 10 });
  assert.equal(paused.paused, true);
  assert.equal(paused.failRate, 0.6);
});

test('TRACK_OPENS defaults to false and omits tracking pixel from sent HTML', async (t) => {
  const sent = [];
  const app = createApp({
    createTransport: () => ({
      sendMail: async (m) => sent.push(m),
      close() {},
    }),
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const res = await fetch(`${base}/otp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'u@example.com',
      smtp_user: 'auth@company.com',
      smtp_pass: SMTP_PASS,
    }),
  });
  assert.equal(res.status, 200);
  assert.ok(!/\/t\/[0-9a-f]{24}\.gif/.test(sent[0].html), 'no tracking pixel by default');
});

test('/api/deliverability/check and sender auto-pause work end-to-end', async (t) => {
  const originalError = console.error;
  console.error = () => {};
  t.after(() => (console.error = originalError));

  let shouldFail = true;
  const app = createApp({
    senderFailRateThreshold: 0.5,
    senderFailMinSamples: 2,
    sendLimit: { windowMs: 60_000, limit: 20 },
    resolveTxt: async (host) =>
      host === 'company.com' ? [['v=spf1 include:_spf.google.com ~all']] : [],
    createTransport: () => ({
      sendMail: async () => {
        if (shouldFail) throw new Error('550 Bounce');
      },
      close() {},
    }),
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const checkRes = await fetch(`${base}/api/deliverability/check`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      domain: 'company.com',
      template: { appName: 'Acme', subject: 'Your {app} verification code' },
    }),
  });
  assert.equal(checkRes.status, 200);
  const checkBody = await checkRes.json();
  assert.equal(checkBody.dns.spf.includesGoogle, true);
  assert.equal(checkBody.templateScore.grade, 'A');

  // 2 failed sends trigger auto-pause on the 3rd send
  await fetch(`${base}/otp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'a@example.com', smtp_user: 'bad@company.com', smtp_pass: SMTP_PASS }),
  });
  await fetch(`${base}/otp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'b@example.com', smtp_user: 'bad@company.com', smtp_pass: SMTP_PASS }),
  });
  shouldFail = false;
  const paused = await fetch(`${base}/otp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'c@example.com', smtp_user: 'bad@company.com', smtp_pass: SMTP_PASS }),
  });
  assert.equal(paused.status, 429);
  assert.equal((await paused.json()).code, 'SENDER_PAUSED');
});
