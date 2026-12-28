import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_CUSTOM_HTML,
  DEFAULT_TEMPLATE,
  TEMPLATE_CATALOG,
  TEMPLATE_LIST,
  loadTemplate,
  renderEmail,
  sanitizeCustomHtml,
  validateTemplate,
} from '../src/email-template.js';

test('renderEmail fills {app}, escapes HTML and always includes the code', () => {
  const email = renderEmail(
    { appName: 'Acme', subject: '{app} code', message: 'Hi <b>there</b>\nline 2', footer: '' },
    { code: '123456' },
  );
  assert.equal(email.subject, 'Acme code');
  assert.match(email.html, /Hi &lt;b&gt;there&lt;\/b&gt;<br>line 2/);
  assert.ok(email.html.includes('123456'));
  assert.equal(email.text, 'Hi <b>there</b>\nline 2\n\n123456');
});

test('ships 12 distinct built-in templates that all render valid escaped HTML with the code', () => {
  assert.ok(TEMPLATE_CATALOG.length >= 12);
  assert.equal(TEMPLATE_LIST.length, TEMPLATE_CATALOG.length);
  const seenIds = new Set();
  for (const tpl of TEMPLATE_CATALOG) {
    assert.ok(!seenIds.has(tpl.id), `duplicate template id ${tpl.id}`);
    seenIds.add(tpl.id);
    const email = renderEmail(
      {
        ...DEFAULT_TEMPLATE,
        appName: 'Acme <Inc>',
        message: 'Hello {app}',
        footer: 'Bye',
        templateId: tpl.id,
      },
      { code: '654321', trackingPixelUrl: 'https://otp.example/t/abc.gif' },
    );
    assert.ok(email.html.includes('654321'), `${tpl.id} must include code`);
    assert.ok(!email.html.includes('<Inc>'), `${tpl.id} must escape appName`);
    assert.match(email.html, /https:\/\/otp\.example\/t\/abc\.gif/, `${tpl.id} includes tracking pixel`);
  }
});

test('custom HTML template sanitizes dangerous tags/handlers and requires {code}', () => {
  const dirty =
    '<div onclick="alert(1)"><script>steal()</script><iframe src="x"></iframe>' +
    '<a href="javascript:evil()">Link</a><p>{app}: {message}</p><b>{code}</b><small>{footer}</small></div>';
  const cleaned = sanitizeCustomHtml(dirty);
  assert.ok(!/<script/i.test(cleaned));
  assert.ok(!/<iframe/i.test(cleaned));
  assert.ok(!/onclick=/i.test(cleaned));
  assert.ok(!/javascript:/i.test(cleaned));

  const valid = validateTemplate({ templateId: 'custom', customHtml: dirty });
  assert.ok(valid.template);
  const rendered = renderEmail(valid.template, { code: '777888', appName: 'My<App>' });
  assert.ok(rendered.html.includes('777888'));
  assert.ok(rendered.html.includes('My&lt;App&gt;'));
  assert.ok(!/<script/i.test(rendered.html));

  // Missing {code} is rejected
  const missingCode = validateTemplate({ templateId: 'custom', customHtml: '<p>No code here</p>' });
  assert.match(missingCode.errors.customHtml, /\{code\}/);

  // Unknown templateId is rejected
  const badId = validateTemplate({ templateId: 'does-not-exist' });
  assert.ok(badId.errors.templateId);

  // Starter custom HTML validates cleanly
  assert.ok(validateTemplate({ templateId: 'custom', customHtml: DEFAULT_CUSTOM_HTML }).template);
});

test('sanitizeCustomHtml strips noscript, svg, math, form, style, data URIs and CSS expressions', () => {
  const dirty =
    '<noscript><img src="x"></noscript><svg onload="x()"></svg><math></math>' +
    '<form action="https://evil.test"><input /></form><style>body{background:expression(1)}</style>' +
    '<img src="data:image/svg+xml,<svg/>" /><div style="width:expression(alert(1))">{code}</div>';
  const cleaned = sanitizeCustomHtml(dirty);
  assert.ok(!/<noscript/i.test(cleaned));
  assert.ok(!/<svg/i.test(cleaned));
  assert.ok(!/<math/i.test(cleaned));
  assert.ok(!/<form/i.test(cleaned));
  assert.ok(!/<style/i.test(cleaned));
  assert.ok(!/data:/i.test(cleaned));
  assert.ok(!/expression\s*\(/i.test(cleaned));
  assert.ok(cleaned.includes('{code}'));
});

test('sanitizeCustomHtml blocks malformed tags, encoded javascript: URLs, meta/base/link, event handlers and unsafe CSS', () => {
  // 1. HTML-entity encoded & whitespace-obfuscated javascript: URLs
  const encodedJs =
    '<a href="&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;:alert(1)">A</a>' +
    '<a href="&#x6a;avascript:alert(2)">B</a>' +
    '<a href="java&#x09;script:alert(3)">C</a>' +
    '<a href="//evil.example/phish">D</a>' +
    '<p>{code}</p>';
  const cleanJs = sanitizeCustomHtml(encodedJs);
  assert.ok(!/javascript\s*:/i.test(cleanJs), 'must not keep decoded javascript: URI');
  assert.ok(!/&#106;|&#x6a;/i.test(cleanJs), 'must strip encoded javascript: href');
  assert.ok(!/href="\/\//i.test(cleanJs), 'must reject protocol-relative URLs');
  assert.ok(cleanJs.includes('{code}'));

  // 2. Malformed / nested tags and unquoted event handlers
  const malformed =
    '<scr<script>ipt>alert(1)</scr</script>ipt>' +
    '<img src="https://cdn.example.com/logo.png" onerror=alert(1) />' +
    '<div onfocus=alert(2) onmouseover="alert(3)">Hi {code}</div>' +
    '<svg/onload=alert(4)>';
  const cleanMal = sanitizeCustomHtml(malformed);
  assert.ok(!/<script/i.test(cleanMal));
  assert.ok(!/onerror|onfocus|onmouseover|onload/i.test(cleanMal));
  assert.ok(!/<svg/i.test(cleanMal));
  assert.ok(cleanMal.includes('{code}'));

  // 3. meta, base, link, object, embed
  const headTags =
    '<meta http-equiv="refresh" content="0;url=https://evil.test">' +
    '<base href="https://evil.test/">' +
    '<link rel="stylesheet" href="https://evil.test/x.css">' +
    '<object data="https://evil.test/a.swf"></object>' +
    '<embed src="https://evil.test/b.swf">' +
    '<p>{code}</p>';
  const cleanHead = sanitizeCustomHtml(headTags);
  assert.ok(!/<meta|<base|<link|<object|<embed/i.test(cleanHead));
  assert.ok(cleanHead.includes('{code}'));

  // 4. Disallowed CSS properties (position: fixed overlay, background: url(), z-index)
  const badCss =
    '<div style="position:fixed;top:0;left:0;z-index:9999;background:url(https://evil.test/bg.png);color:#111827">{code}</div>';
  const cleanCss = sanitizeCustomHtml(badCss);
  assert.ok(!/position\s*:/i.test(cleanCss), 'must strip position CSS');
  assert.ok(!/z-index\s*:/i.test(cleanCss), 'must strip z-index CSS');
  assert.ok(!/url\s*\(/i.test(cleanCss), 'must strip CSS url()');
  assert.match(cleanCss, /color\s*:\s*#111827/i, 'safe allowlisted CSS is preserved');

  // 5. Normal starter template still renders cleanly with styling and placeholders intact
  const cleanDefault = sanitizeCustomHtml(DEFAULT_CUSTOM_HTML);
  assert.ok(cleanDefault.includes('{app}'));
  assert.ok(cleanDefault.includes('{message}'));
  assert.ok(cleanDefault.includes('{code}'));
  assert.ok(cleanDefault.includes('{footer}'));
  assert.match(cleanDefault, /font-size:\s*32px/i);
});

test('validateTemplate fills defaults and reports bad fields', () => {
  assert.deepEqual(validateTemplate({}).template, { ...DEFAULT_TEMPLATE });
  assert.equal(validateTemplate({ subject: 'a\r\nb' }).template.subject, 'a b');

  const { errors } = validateTemplate({ appName: '<bad>', subject: ' ', footer: 'x'.repeat(501) });
  assert.ok(errors.appName);
  assert.ok(errors.subject);
  assert.ok(errors.footer);
  assert.ok(validateTemplate({ message: 5 }).errors.message);
});

test('loadTemplate uses defaults when the file is missing and rejects bad files', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'otp-tpl-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'otp.config.json');

  assert.deepEqual(await loadTemplate(file), { ...DEFAULT_TEMPLATE });

  await fs.writeFile(file, JSON.stringify({ appName: 'Shop' }));
  assert.equal((await loadTemplate(file)).appName, 'Shop');

  await fs.writeFile(file, '{ nope');
  await assert.rejects(loadTemplate(file), /not valid JSON/);

  await fs.writeFile(file, JSON.stringify({ appName: '' }));
  await assert.rejects(loadTemplate(file), /invalid values/);
});

test('sanitize-html is upgraded to patched >= 2.19.0 and handles deeply nested HTML safely', async () => {
  const pkgRaw = await fs.readFile(new URL('../node_modules/sanitize-html/package.json', import.meta.url), 'utf8');
  const { version } = JSON.parse(pkgRaw);
  const [maj, min] = version.split('.').map(Number);
  assert.ok(maj > 2 || (maj === 2 && min >= 19), `Expected sanitize-html >= 2.19.0, got ${version}`);

  const depth = 500;
  const deepHtml = '<div><span>'.repeat(depth) + '{code}' + '</span></div>'.repeat(depth);
  const t0 = performance.now();
  const cleaned = sanitizeCustomHtml(deepHtml);
  const elapsedMs = performance.now() - t0;

  assert.ok(cleaned.includes('{code}'));
  assert.ok(elapsedMs < 1000, `Deeply nested HTML sanitization took too long: ${elapsedMs.toFixed(1)}ms`);
  const openTags = (cleaned.match(/<(?:div|span)>/g) || []).length;
  assert.ok(openTags <= 22, `Expected nesting capped by nestingLimit, got ${openTags} open tags`);
});

test('sanitize-html@2.19+ loads cleanly when synchronous require(esm) is disabled (Vercel bytecode loader)', () => {
  const out = execFileSync(
    process.execPath,
    [
      '--no-experimental-require-module',
      '--input-type=module',
      '-e',
      "import { sanitizeCustomHtml } from './src/email-template.js'; console.log(sanitizeCustomHtml('<script>x</script><b>{code}</b>'));",
    ],
    { encoding: 'utf8' },
  ).trim();
  assert.equal(out, '<b>{code}</b>');
});
