// dOTPost Setup & Template Studio logic.
// Runs strictly in the browser; never redisplays App Passwords or API keys in plaintext.

const $ = (id) => document.getElementById(id);
const textFields = ['appName', 'subject', 'message', 'footer'];
const PERSONAL_GMAIL_RE = /@(gmail\.com|googlemail\.com)$/i;
const EMAIL_BASIC_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const DEFAULTS = {
  appName: 'MyApp',
  subject: 'Your {app} verification code',
  message: 'Use this code to verify your email for {app}:',
  footer: "This code expires in 5 minutes. If you didn't request it, you can safely ignore this email.",
  templateId: 'minimal-light',
  customHtml: '',
};

const state = {
  defaults: { ...DEFAULTS },
  templates: [],
  defaultCustomHtml: '',
  selectedTemplateId: 'minimal-light',
  mode: 'preset', // 'preset' | 'custom'
  policy: { requireBusinessGmail: false, personalGmailDailyLimit: 80 },
  signedInUser: null,
  lang: 'node',
  senders: [{ id: 1, key: 'default', email: '' }],
  activeSenderIndex: 0,
  nextSenderId: 2,
};

// ---------- helpers ----------
async function api(path, body) {
  const options =
    body === undefined
      ? {}
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  try {
    const res = await fetch(path, options);
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } catch {
    return {
      ok: false,
      status: 0,
      data: { error: 'Could not reach the dOTPost server. Check that the server is running and reload this page.' },
    };
  }
}

function showStudioError(msg) {
  const el = $('studioError');
  if (!el) return;
  if (!msg) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.textContent = msg;
  el.hidden = false;
}

function showErrors(errors = {}) {
  for (const name of [...textFields, 'customHtml', 'tags']) {
    const el = document.querySelector(`[data-error="${name}"]`);
    if (!el) continue;
    const msg = errors[name] || '';
    el.textContent = msg;
    $(name)?.classList.toggle('invalid', Boolean(msg));
  }
}

function sanitizeKey(raw, fallback) {
  const clean = (raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return clean || fallback;
}

function envPrefix(key) {
  return key.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
}

function activeSender() {
  return state.senders[state.activeSenderIndex] || state.senders[0];
}

function parseTagsInput() {
  return $('tags')
    .value.split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 5);
}

function readTemplate() {
  return {
    appName: $('appName').value,
    subject: $('subject').value,
    message: $('message').value,
    footer: $('footer').value,
    templateId: state.mode === 'custom' ? 'custom' : state.selectedTemplateId,
    customHtml: state.mode === 'custom' ? $('customHtml').value : '',
  };
}

async function copyText(text, button) {
  try {
    await navigator.clipboard.writeText(text);
    const original = button.textContent;
    button.textContent = 'Copied';
    button.classList.add('done');
    setTimeout(() => {
      button.textContent = original;
      button.classList.remove('done');
    }, 1500);
  } catch {
    window.prompt('Copy this text:', text);
  }
}

// ---------- Multi-sender UI (never redisplays App Passwords) ----------
function renderSenders() {
  const container = $('sendersList');
  container.innerHTML = '';
  const multi = state.senders.length > 1;

  state.senders.forEach((sender, idx) => {
    const box = document.createElement('div');
    box.className =
      'sender-box' + (multi ? ' multi' : '') + (idx === state.activeSenderIndex && multi ? ' active-sender' : '');

    if (multi) {
      const head = document.createElement('div');
      head.className = 'sender-head';

      const keyWrap = document.createElement('div');
      keyWrap.className = 'sender-key-wrap';
      const keyLabel = document.createElement('span');
      keyLabel.className = 'muted small';
      keyLabel.textContent = 'Alias:';
      const keyInput = document.createElement('input');
      keyInput.type = 'text';
      keyInput.className = 'sender-key-input';
      keyInput.value = sender.key;
      keyInput.placeholder = `sender${idx + 1}`;
      keyInput.maxLength = 24;
      keyInput.setAttribute('aria-label', `Sender ${idx + 1} alias`);
      keyInput.addEventListener('input', () => {
        sender.key = keyInput.value;
        renderConnect();
      });
      keyWrap.append(keyLabel, keyInput);

      const headBtns = document.createElement('div');
      headBtns.className = 'sender-head-btns';

      const previewBtn = document.createElement('button');
      previewBtn.type = 'button';
      previewBtn.className = 'ghost tiny-btn';
      previewBtn.textContent = idx === state.activeSenderIndex ? 'Previewing' : 'Preview sender';
      previewBtn.disabled = idx === state.activeSenderIndex;
      previewBtn.addEventListener('click', () => {
        state.activeSenderIndex = idx;
        renderSenders();
        schedulePreview();
        renderConnect();
      });

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'ghost tiny-btn danger-text';
      removeBtn.textContent = 'Remove';
      removeBtn.addEventListener('click', () => {
        state.senders.splice(idx, 1);
        if (state.activeSenderIndex >= state.senders.length) {
          state.activeSenderIndex = Math.max(0, state.senders.length - 1);
        }
        renderSenders();
        updateGmailCaution();
        schedulePreview();
        renderConnect();
      });

      headBtns.append(previewBtn, removeBtn);
      head.append(keyWrap, headBtns);
      box.appendChild(head);
    }

    const emailId = `senderEmail_${sender.id}`;
    const emailLabel = document.createElement('label');
    emailLabel.htmlFor = emailId;
    emailLabel.textContent = multi
      ? 'Sender email (Google Workspace recommended)'
      : 'Sender email (Google Workspace recommended)';
    const emailInput = document.createElement('input');
    emailInput.id = emailId;
    emailInput.type = 'email';
    emailInput.autocomplete = 'email';
    emailInput.placeholder = idx === 0 ? 'no-reply@yourdomain.com' : 'support@yourdomain.com';
    emailInput.value = sender.email;
    emailInput.addEventListener('input', () => {
      sender.email = emailInput.value;
      state.activeSenderIndex = idx;
      const val = emailInput.value.trim();
      if (val.includes('@') && $('dnsDomainInput') && !$('dnsDomainInput').dataset.userEdited) {
        $('dnsDomainInput').value = val.split('@').pop();
      }
      updateGmailCaution();
      schedulePreview();
      renderConnect();
    });

    box.append(emailLabel, emailInput);
    container.appendChild(box);
  });
}

// ---------- Business Gmail caution ----------
function updateGmailCaution() {
  const el = $('gmailCaution');
  const emails = state.senders.map((s) => s.email.trim()).filter(Boolean);
  const personalEmails = emails.filter((e) => PERSONAL_GMAIL_RE.test(e));
  const validBizEmails = emails.filter((e) => EMAIL_BASIC_RE.test(e) && !PERSONAL_GMAIL_RE.test(e));
  const { requireBusinessGmail, personalGmailDailyLimit } = state.policy;

  if (personalEmails.length > 0) {
    if (requireBusinessGmail) {
      el.className = 'banner err';
      el.innerHTML =
        '<strong>Personal @gmail.com is blocked on this server:</strong> This deployment enforces <code>REQUIRE_BUSINESS_GMAIL=true</code>. Use a Google Workspace address on your own domain (for example, <code>no-reply@yourdomain.com</code>).';
    } else {
      const capNote =
        personalGmailDailyLimit > 0
          ? ` This server applies an ${personalGmailDailyLimit} emails/24h safety cap per personal account.`
          : '';
      el.className = 'banner err';
      el.innerHTML = `<strong>Personal Gmail detected:</strong> Personal <code>@gmail.com</code> accounts face stricter external SMTP limits (~100/day, 500/day web ceiling) and 12–24 hour lockouts (<code>550 5.4.5</code>) when exceeded.${capNote} Use Google Workspace on a custom domain for production.`;
    }
    return;
  }

  if (validBizEmails.length > 0) {
    el.className = 'banner ok';
    el.innerHTML =
      '<strong>Business domain detected:</strong> Established Google Workspace mailboxes support up to 2,000 messages per rolling 24 hours (~100/hr external SMTP burst) with custom-domain SPF, DKIM, and DMARC.';
    return;
  }

  const policyNote = requireBusinessGmail
    ? ' This server requires a Google Workspace business domain.'
    : personalGmailDailyLimit > 0
      ? ` Personal <code>@gmail.com</code> senders are capped at ${personalGmailDailyLimit}/24h on this server.`
      : '';
  el.className = 'banner warn';
  el.innerHTML = `<strong>Use Google Workspace for production:</strong> Personal <code>@gmail.com</code> accounts are limited to roughly 100 recipients/day over external SMTP (500/day web ceiling) and face 12–24 hour lockouts (<code>550 5.4.5</code>) on bursts.${policyNote}`;
}

// ---------- #3 Visual Mini-Thumbnail Template Gallery + Keyboard Browsing ----------
function isDarkHex(hex) {
  const m = String(hex || '').trim().match(/^#([0-9a-f]{6})$/i);
  if (!m) return false;
  const n = parseInt(m[1], 16);
  const lum = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  return lum < 0.4;
}

function selectTemplateByIndex(idx, { focus = false } = {}) {
  if (!state.templates.length) return;
  const wrapped = ((idx % state.templates.length) + state.templates.length) % state.templates.length;
  state.selectedTemplateId = state.templates[wrapped].id;
  if (state.mode !== 'preset') setMode('preset');
  renderTemplateGallery();
  if (focus) {
    const activeBtn = $('templateGrid')?.querySelector('.tpl-card.active');
    activeBtn?.focus();
  }
  schedulePreview();
  renderConnect();
}

function renderTemplateGallery() {
  const grid = $('templateGrid');
  grid.innerHTML = '';
  state.templates.forEach((tpl, idx) => {
    const active = state.selectedTemplateId === tpl.id;
    const dark = isDarkHex(tpl.bg);
    const lineColor = dark ? '#E2E8F0' : '#14213D';
    const codeBg = dark ? 'rgba(255,255,255,0.12)' : '#F3F6F8';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tpl-card' + (active ? ' active' : '');
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(active));
    btn.dataset.id = tpl.id;
    btn.innerHTML = `
      <span class="tpl-thumb" style="background:${tpl.bg}">
        <span class="tpl-thumb-bar" style="background:${tpl.accent}"></span>
        <span class="tpl-thumb-line" style="background:${lineColor}"></span>
        <span class="tpl-thumb-code" style="background:${codeBg};color:${tpl.accent}">482917</span>
      </span>
      <span class="tpl-meta">
        <span class="tpl-name"></span>
        <span class="tpl-cat"></span>
      </span>
    `;
    btn.querySelector('.tpl-name').textContent = tpl.name;
    btn.querySelector('.tpl-cat').textContent = tpl.category;
    btn.addEventListener('click', () => selectTemplateByIndex(idx));
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        e.preventDefault();
        selectTemplateByIndex(idx + 1, { focus: true });
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        e.preventDefault();
        selectTemplateByIndex(idx - 1, { focus: true });
      }
    });
    grid.appendChild(btn);
  });
}

function setMode(mode) {
  state.mode = mode;
  $('modePreset').classList.toggle('active', mode === 'preset');
  $('modeCustom').classList.toggle('active', mode === 'custom');
  $('modePreset').setAttribute('aria-selected', String(mode === 'preset'));
  $('modeCustom').setAttribute('aria-selected', String(mode === 'custom'));
  $('presetPanel').hidden = mode !== 'preset';
  $('customPanel').hidden = mode !== 'custom';
  if (mode === 'custom' && !$('customHtml').value.trim()) {
    $('customHtml').value = state.defaultCustomHtml;
  }
  schedulePreview();
  renderConnect();
}

// ---------- Preview ----------
let previewTimer;
function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(updatePreview, 180);
}

async function updatePreview() {
  const template = readTemplate();
  const res = await api('/api/preview', { template });
  if (!res.ok) {
    if (res.data?.errors) {
      showErrors({ ...res.data.errors });
      showStudioError('');
    } else {
      showStudioError(res.data?.error || 'Could not render email preview. Check your input and try again.');
    }
    return;
  }
  showStudioError('');
  showErrors({});
  const name = template.appName.trim() || 'MyApp';
  const from = activeSender()?.email.trim() || 'no-reply@yourdomain.com';
  $('pvFrom').textContent = `${name} <${from}>`;
  $('pvSubject').textContent = res.data.subject;
  const activeMeta = state.templates.find((t) => t.id === state.selectedTemplateId);
  $('pvTemplateBadge').textContent =
    state.mode === 'custom' ? 'Custom HTML' : activeMeta?.name || 'Clean Minimal';
  $('pvBody').srcdoc = `<!doctype html><html><body style="margin:0;background:#fff">${res.data.html}</body></html>`;

  const deliv = res.data.deliverability;
  if (deliv) {
    $('pvDeliverability').hidden = false;
    $('pvDeliverabilityGrade').textContent = `Grade ${deliv.grade} (${deliv.score}/100)`;
    $('pvDeliverabilityGrade').className =
      'deliverability-grade' + (deliv.score < 60 ? ' err' : deliv.score < 85 ? ' warn' : '');
    $('pvDeliverabilityText').textContent =
      deliv.warnings?.length > 0
        ? `Deliverability X-Ray: ${deliv.warnings.length} ${deliv.warnings.length === 1 ? 'warning' : 'warnings'}`
        : 'Deliverability X-Ray: all inbox checks passed';

    // #4 Populate expandable X-Ray audit checklist
    const xrayList = $('pvXrayList');
    if (xrayList) {
      const subj = String(res.data.subject || '').trim();
      const lettersOnly = subj.replace(/[^A-Za-z]/g, '');
      const isAllCaps = lettersOnly.length >= 6 && lettersOnly === lettersOnly.toUpperCase();
      const hasSpamWarn = (deliv.warnings || []).some((w) => /spam|exclamation|dollar|ACT NOW|URGENT/i.test(w));
      const checks = [
        { label: 'Plain-text multipart fallback included', ok: Boolean(res.data.text && res.data.text.trim()) },
        { label: 'No open-tracking pixel (TRACK_OPENS=false)', ok: !deliv.hasTrackingPixel },
        { label: 'No spam-trigger phrases or $$$ / !!!', ok: !hasSpamWarn },
        { label: 'Sentence-case subject (no ALL CAPS)', ok: !isAllCaps },
        { label: `Minimal link count (${deliv.linkCount ?? 0} links)`, ok: (deliv.linkCount ?? 0) <= 2 },
        { label: state.mode === 'custom' ? 'Custom HTML allowlist sanitized' : 'Inline-CSS client-safe template', ok: true },
      ];
      xrayList.innerHTML = '';
      for (const item of checks) {
        const li = document.createElement('li');
        li.className = 'xray-item';
        const label = document.createElement('span');
        label.textContent = item.label;
        const st = document.createElement('span');
        st.className = `xray-status ${item.ok ? 'pass' : 'warn'}`;
        st.textContent = item.ok ? 'PASS' : 'WARN';
        li.append(label, st);
        xrayList.appendChild(li);
      }
      if (deliv.warnings?.length > 0 && $('pvXrayBody')?.hidden) {
        $('pvXrayBody').hidden = false;
        $('pvXrayToggle')?.setAttribute('aria-expanded', 'true');
        if ($('pvXrayCaret')) $('pvXrayCaret').textContent = 'Hide';
      }
    }
  }
}

// ---------- Snippets (never redisplays App Password or API key) ----------
function serviceUrl() {
  return ($('serviceUrl').value.trim() || window.location.origin).replace(/\/+$/, '');
}

function normalizedSenders() {
  const seen = new Set();
  return state.senders.map((s, idx) => {
    let key = sanitizeKey(s.key, idx === 0 ? 'default' : `sender${idx + 1}`);
    while (seen.has(key)) key = `${key}_${idx + 1}`;
    seen.add(key);
    const email = s.email.trim() || (idx === 0 ? 'no-reply@yourdomain.com' : `${key}@yourdomain.com`);
    return { key, prefix: envPrefix(key), email };
  });
}

function customSendFields() {
  const fields = {};
  for (const key of ['subject', 'message', 'footer']) {
    const val = $(key).value.trim();
    if (val !== state.defaults[key]) fields[key] = val;
  }
  if (state.mode === 'custom') {
    fields.template_id = 'custom';
    fields.custom_html = $('customHtml').value.trim();
  } else if (state.selectedTemplateId && state.selectedTemplateId !== state.defaults.templateId) {
    fields.template_id = state.selectedTemplateId;
  }
  const tags = parseTagsInput();
  if (tags.length > 0) fields.tags = tags;
  return fields;
}

function hasApiKeyInput() {
  return Boolean(($('apiKeyInput')?.value || '').trim());
}

function envText() {
  const url = serviceUrl();
  const list = normalizedSenders();
  const lines = [`OTP_URL=${url}`];
  if (hasApiKeyInput() || state.signedInUser) {
    lines.push('OTP_API_KEY=otp_live_replace_with_your_api_key');
  }
  if (list.length === 1) {
    lines.push(`SMTP_USER=${list[0].email}`);
    lines.push('SMTP_PASS=your-16-letter-app-password');
    return lines.join('\n');
  }
  for (const s of list) {
    lines.push(`SMTP_${s.prefix}_USER=${s.email}`);
    lines.push(`SMTP_${s.prefix}_PASS=your-16-letter-app-password`);
  }
  return lines.join('\n');
}

const shSingleQuote = (s) => `'${s.replaceAll("'", "'\\''")}'`;
const psSingleQuote = (s) => `'${s.replaceAll("'", "''")}'`;

function snippet(lang) {
  if (lang === 'env') return envText();
  const url = serviceUrl();
  const list = normalizedSenders();
  const multi = list.length > 1;
  const active = list[state.activeSenderIndex] || list[0];
  const appName = $('appName').value.trim() || 'MyApp';
  const custom = customSendFields();
  const customEntries = Object.entries(custom);
  const useApiKey = Boolean(hasApiKeyInput() || state.signedInUser);

  switch (lang) {
    case 'python': {
      const extraLines = customEntries
        .map(([k, v]) => `        ${JSON.stringify(k)}: ${JSON.stringify(v)},`)
        .join('\n');
      const pyKeyVar = useApiKey ? '\nOTP_API_KEY = os.environ["OTP_API_KEY"]' : '';
      const pyHeaders = useApiKey ? 'headers={"X-API-Key": OTP_API_KEY}, ' : '';
      if (!multi) {
        return `# otp.py (pip install requests)
import os
import requests

OTP_URL = os.environ.get("OTP_URL", ${JSON.stringify(url)})${pyKeyVar}
SMTP_USER = os.environ["SMTP_USER"]
SMTP_PASS = os.environ["SMTP_PASS"]

def send_otp(email, smtp_user=SMTP_USER, smtp_pass=SMTP_PASS):
    return requests.post(OTP_URL + "/otp/send", ${pyHeaders}json={
        "email": email,
        "smtp_user": smtp_user,
        "smtp_pass": smtp_pass,
        "app_name": ${JSON.stringify(appName)},${extraLines ? `\n${extraLines}` : ''}
    }, timeout=60).json()

def verify_otp(email, code, challenge_id, smtp_user=SMTP_USER):
    return requests.post(OTP_URL + "/otp/verify", ${pyHeaders}json={
        "email": email,
        "smtp_user": smtp_user,
        "code": code,
        "challenge_id": challenge_id,
    }, timeout=60).json().get("verified") is True`;
      }
      const sendersDict = list
        .map(
          (s) =>
            `    ${JSON.stringify(s.key)}: {"user": os.environ["SMTP_${s.prefix}_USER"], "pass": os.environ["SMTP_${s.prefix}_PASS"]},`,
        )
        .join('\n');
      const firstKey = JSON.stringify(list[0].key);
      return `# otp.py — multi-sender helper (pip install requests)
import os
import requests

OTP_URL = os.environ.get("OTP_URL", ${JSON.stringify(url)})${pyKeyVar}
SENDERS = {
${sendersDict}
}

def send_otp(email, sender=${firstKey}):
    creds = SENDERS[sender]
    return requests.post(OTP_URL + "/otp/send", ${pyHeaders}json={
        "email": email,
        "smtp_user": creds["user"],
        "smtp_pass": creds["pass"],
        "app_name": ${JSON.stringify(appName)},${extraLines ? `\n${extraLines}` : ''}
    }, timeout=60).json()

def verify_otp(email, code, challenge_id, sender=${firstKey}):
    creds = SENDERS[sender]
    return requests.post(OTP_URL + "/otp/verify", ${pyHeaders}json={
        "email": email,
        "smtp_user": creds["user"],
        "code": code,
        "challenge_id": challenge_id,
    }, timeout=60).json().get("verified") is True`;
    }
    case 'curl': {
      const sendPayload = JSON.stringify({
        email: 'user@example.com',
        smtp_user: active.email,
        smtp_pass: 'YOUR_APP_PASSWORD',
        app_name: appName,
        ...custom,
      });
      const verifyPayload = JSON.stringify({
        email: 'user@example.com',
        smtp_user: active.email,
        code: '123456',
        challenge_id: 'CHALLENGE_ID_FROM_SEND',
      });
      const keyHeader = useApiKey ? ' \\\n  -H "X-API-Key: $OTP_API_KEY"' : '';
      return `# 1. Request a 6-digit code
curl -X POST ${url}/otp/send \\
  -H "Content-Type: application/json"${keyHeader} \\
  -d ${shSingleQuote(sendPayload)}

# 2. Verify using the returned challenge_id
curl -X POST ${url}/otp/verify \\
  -H "Content-Type: application/json"${keyHeader} \\
  -d ${shSingleQuote(verifyPayload)}`;
    }
    case 'powershell': {
      const sendPayload = JSON.stringify({
        email: 'user@example.com',
        smtp_user: active.email,
        smtp_pass: 'YOUR_APP_PASSWORD',
        app_name: appName,
        ...custom,
      });
      const verifyPayload = JSON.stringify({
        email: 'user@example.com',
        smtp_user: active.email,
        code: '123456',
        challenge_id: 'CHALLENGE_ID_FROM_SEND',
      });
      const psHeader = useApiKey ? " `\n  -Headers @{ 'X-API-Key' = $env:OTP_API_KEY }" : '';
      return `# 1. Request a 6-digit code
Invoke-RestMethod -Method Post -Uri ${url}/otp/send \`
  -ContentType 'application/json'${psHeader} \`
  -Body ${psSingleQuote(sendPayload)}

# 2. Verify using the returned challenge_id
Invoke-RestMethod -Method Post -Uri ${url}/otp/verify \`
  -ContentType 'application/json'${psHeader} \`
  -Body ${psSingleQuote(verifyPayload)}`;
    }
    default: {
      const extraLines = customEntries
        .map(([k, v]) => `      ${k}: ${JSON.stringify(v)},`)
        .join('\n');
      const nodeKeyVar = useApiKey ? '\nconst OTP_API_KEY = process.env.OTP_API_KEY;' : '';
      const nodeHeaders = useApiKey
        ? "{ 'Content-Type': 'application/json', 'X-API-Key': OTP_API_KEY }"
        : "{ 'Content-Type': 'application/json' }";
      if (!multi) {
        return `// otp.js (Node 18+, zero extra packages)
const OTP_URL = process.env.OTP_URL || ${JSON.stringify(url)};${nodeKeyVar}
const DEFAULT_SENDER = {
  user: process.env.SMTP_USER,
  pass: process.env.SMTP_PASS,
};

export async function sendOtp(email, sender = DEFAULT_SENDER) {
  const res = await fetch(OTP_URL + '/otp/send', {
    method: 'POST',
    headers: ${nodeHeaders},
    body: JSON.stringify({
      email,
      smtp_user: sender.user,
      smtp_pass: sender.pass,
      app_name: ${JSON.stringify(appName)},${extraLines ? `\n${extraLines}` : ''}
    }),
    signal: AbortSignal.timeout(60_000),
  });
  return res.json();
}

export async function verifyOtp(email, code, challengeId, sender = DEFAULT_SENDER) {
  const res = await fetch(OTP_URL + '/otp/verify', {
    method: 'POST',
    headers: ${nodeHeaders},
    body: JSON.stringify({ email, smtp_user: sender.user, code, challenge_id: challengeId }),
    signal: AbortSignal.timeout(60_000),
  });
  const data = await res.json();
  return data.verified === true;
}`;
      }
      const sendersObj = list
        .map(
          (s) =>
            `  ${JSON.stringify(s.key)}: { user: process.env.SMTP_${s.prefix}_USER, pass: process.env.SMTP_${s.prefix}_PASS },`,
        )
        .join('\n');
      const firstKey = JSON.stringify(list[0].key);
      return `// otp.js — multi-sender helper (Node 18+, zero extra packages)
const OTP_URL = process.env.OTP_URL || ${JSON.stringify(url)};${nodeKeyVar}
const SENDERS = {
${sendersObj}
};

export async function sendOtp(email, senderKey = ${firstKey}) {
  const sender = SENDERS[senderKey];
  if (!sender) throw new Error(\`Unknown sender: \${senderKey}\`);
  const res = await fetch(OTP_URL + '/otp/send', {
    method: 'POST',
    headers: ${nodeHeaders},
    body: JSON.stringify({
      email,
      smtp_user: sender.user,
      smtp_pass: sender.pass,
      app_name: ${JSON.stringify(appName)},${extraLines ? `\n${extraLines}` : ''}
    }),
    signal: AbortSignal.timeout(60_000),
  });
  return res.json();
}

export async function verifyOtp(email, code, challengeId, senderKey = ${firstKey}) {
  const sender = SENDERS[senderKey];
  if (!sender) throw new Error(\`Unknown sender: \${senderKey}\`);
  const res = await fetch(OTP_URL + '/otp/verify', {
    method: 'POST',
    headers: ${nodeHeaders},
    body: JSON.stringify({ email, smtp_user: sender.user, code, challenge_id: challengeId }),
    signal: AbortSignal.timeout(60_000),
  });
  const data = await res.json();
  return data.verified === true;
}`;
    }
  }
}

function renderConnect() {
  $('snippet').textContent = snippet(state.lang);
  const copyBtn = $('copySnippet');
  if (copyBtn && !copyBtn.classList.contains('done')) {
    copyBtn.textContent = state.lang === 'env' ? 'Copy .env' : 'Copy snippet';
  }
}

// ---------- Events ----------
$('addSenderBtn').addEventListener('click', () => {
  const n = state.nextSenderId++;
  state.senders.push({ id: n, key: `sender${n}`, email: '' });
  state.activeSenderIndex = state.senders.length - 1;
  renderSenders();
  updateGmailCaution();
  schedulePreview();
  renderConnect();
});

for (const f of textFields) {
  $(f).addEventListener('input', () => {
    schedulePreview();
    renderConnect();
  });
}
$('customHtml').addEventListener('input', () => {
  schedulePreview();
  renderConnect();
});
$('tags').addEventListener('input', renderConnect);
$('serviceUrl').addEventListener('input', renderConnect);
$('apiKeyInput')?.addEventListener('input', renderConnect);

$('modePreset').addEventListener('click', () => setMode('preset'));
$('modeCustom').addEventListener('click', () => setMode('custom'));
$('loadStarterHtml').addEventListener('click', () => {
  $('customHtml').value = state.defaultCustomHtml;
  updatePreview();
  renderConnect();
});

$('copySnippet').addEventListener('click', (e) => copyText(snippet(state.lang), e.currentTarget));

$('resetTemplate').addEventListener('click', () => {
  for (const f of textFields) $(f).value = state.defaults[f];
  $('tags').value = '';
  state.selectedTemplateId = state.defaults.templateId || 'minimal-light';
  $('customHtml').value = state.defaultCustomHtml;
  setMode('preset');
  renderTemplateGallery();
  updatePreview();
  renderConnect();
});

document.querySelectorAll('.tab').forEach((tab) =>
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => {
      const isSelected = t === tab;
      t.classList.toggle('active', isSelected);
      t.setAttribute('aria-selected', String(isSelected));
    });
    state.lang = tab.dataset.lang;
    renderConnect();
  }),
);

// ---------- Active nav scroll-spy (Overview <-> Templates) ----------
function setActiveHomeNav(section) {
  $('navOverviewLink')?.classList.toggle('active', section === 'overview');
  $('navTemplatesLink')?.classList.toggle('active', section === 'templates');
}

function syncHomeNavFromScroll() {
  const studio = $('studio');
  if (!studio) return;
  const inStudio = studio.getBoundingClientRect().top <= 140;
  setActiveHomeNav(inStudio ? 'templates' : 'overview');
}

$('navOverviewLink')?.addEventListener('click', (e) => {
  if (window.location.pathname === '/') {
    e.preventDefault();
    if (window.location.hash) window.history.replaceState({}, '', '/');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    setActiveHomeNav('overview');
  }
});

$('navTemplatesLink')?.addEventListener('click', () => setActiveHomeNav('templates'));
window.addEventListener('hashchange', () => {
  if (window.location.hash === '#studio' || window.location.hash === '#connect') {
    setActiveHomeNav('templates');
  } else {
    syncHomeNavFromScroll();
  }
});
window.addEventListener('scroll', syncHomeNavFromScroll, { passive: true });

$('topLogoutBtn')?.addEventListener('click', async () => {
  const btn = $('topLogoutBtn');
  btn.disabled = true;
  try {
    await api(state.signedInUser ? '/auth/logout' : '/api/dashboard/logout', {});
  } finally {
    window.location.reload();
  }
});

// ---------- #3 Preview Viewport & Dark Inbox + Surprise Me ----------
$('surpriseTplBtn')?.addEventListener('click', () => {
  if (state.templates.length < 2) return;
  const curIdx = state.templates.findIndex((t) => t.id === state.selectedTemplateId);
  const offset = 1 + Math.floor(Math.random() * (state.templates.length - 1));
  selectTemplateByIndex((curIdx < 0 ? 0 : curIdx) + offset);
});

$('pvDesktopBtn')?.addEventListener('click', () => {
  $('pvFrame')?.classList.remove('mobile-mode');
  $('pvDesktopBtn').classList.add('active');
  $('pvDesktopBtn').setAttribute('aria-pressed', 'true');
  $('pvMobileBtn').classList.remove('active');
  $('pvMobileBtn').setAttribute('aria-pressed', 'false');
});

$('pvMobileBtn')?.addEventListener('click', () => {
  $('pvFrame')?.classList.add('mobile-mode');
  $('pvMobileBtn').classList.add('active');
  $('pvMobileBtn').setAttribute('aria-pressed', 'true');
  $('pvDesktopBtn').classList.remove('active');
  $('pvDesktopBtn').setAttribute('aria-pressed', 'false');
});

$('pvDarkBtn')?.addEventListener('click', (e) => {
  const frame = $('pvFrame');
  if (!frame) return;
  const isDark = frame.classList.toggle('dark-inbox');
  e.currentTarget.setAttribute('aria-pressed', String(isDark));
  e.currentTarget.textContent = isDark ? 'Light inbox' : 'Dark inbox';
});

// ---------- #4 Deliverability X-Ray Toggle ----------
$('pvXrayToggle')?.addEventListener('click', () => {
  const body = $('pvXrayBody');
  if (!body) return;
  const opening = body.hidden;
  body.hidden = !opening;
  $('pvXrayToggle').setAttribute('aria-expanded', String(opening));
  if ($('pvXrayCaret')) $('pvXrayCaret').textContent = opening ? 'Hide' : 'Inspect';
});

// ---------- #2 Live Sender Domain DNS Inspector (POST /api/deliverability/check) ----------
$('dnsDomainInput')?.addEventListener('input', () => {
  $('dnsDomainInput').dataset.userEdited = '1';
});

$('dnsForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const domain = ($('dnsDomainInput')?.value || '').trim();
  const errEl = $('dnsError');
  const resWrap = $('dnsResult');
  errEl.hidden = true;
  if (!domain) {
    errEl.textContent = 'Enter a domain or sender email (for example, yourdomain.com).';
    errEl.hidden = false;
    return;
  }

  const btn = $('dnsCheckBtn');
  btn.disabled = true;
  btn.textContent = 'Checking…';
  try {
    const res = await api('/api/deliverability/check', { domain });
    if (!res.ok || !res.data?.dns) {
      resWrap.hidden = true;
      errEl.textContent = res.data?.error || 'Could not inspect DNS records. Check the domain and try again.';
      errEl.hidden = false;
      return;
    }
    const dns = res.data.dns;
    if (!dns.valid) {
      resWrap.hidden = true;
      errEl.textContent = dns.error || 'Enter a valid domain name (for example, yourdomain.com).';
      errEl.hidden = false;
      return;
    }
    resWrap.hidden = false;
    $('dnsDomainLabel').textContent = `${dns.domain} — Inbox readiness`;
    $('dnsScoreVal').textContent = `${dns.score} / 100`;
    const fill = $('dnsMeterFill');
    fill.style.width = `${Math.max(4, dns.score)}%`;
    fill.className = 'dns-meter-fill' + (dns.score < 50 ? ' err' : dns.score < 90 ? ' warn' : '');
    $('dnsSummary').textContent =
      dns.warnings?.length > 0
        ? dns.warnings[0]
        : 'SPF, DKIM, and DMARC are all configured for Google Workspace primary-inbox delivery.';

    const cardsEl = $('dnsCards');
    cardsEl.innerHTML = '';
    const items = [
      {
        title: 'SPF',
        status: dns.spf.found ? (dns.spf.includesGoogle ? 'ok' : 'warn') : 'err',
        badge: dns.spf.found ? (dns.spf.includesGoogle ? 'Pass' : 'Check') : 'Missing',
        detail: dns.spf.record || 'No v=spf1 TXT record found on root domain.',
        fix: !dns.spf.includesGoogle ? dns.recommended?.spf : null,
        fixLabel: 'Copy SPF TXT',
      },
      {
        title: 'DKIM (google)',
        status: dns.dkim.found ? 'ok' : 'err',
        badge: dns.dkim.found ? 'Pass' : 'Missing',
        detail: dns.dkim.found
          ? `Active TXT record at ${dns.dkim.selector}._domainkey.${dns.domain}`
          : `No TXT record detected at ${dns.dkim.selector}._domainkey.${dns.domain}. Enable in Google Admin Console.`,
        fix: null,
      },
      {
        title: 'DMARC',
        status: dns.dmarc.found ? (dns.dmarc.policy && dns.dmarc.policy !== 'none' ? 'ok' : 'warn') : 'err',
        badge: dns.dmarc.found ? (dns.dmarc.policy === 'none' ? 'p=none' : 'Pass') : 'Missing',
        detail: dns.dmarc.record || `No TXT record found at _dmarc.${dns.domain}.`,
        fix: !dns.dmarc.found ? dns.recommended?.dmarc : null,
        fixLabel: 'Copy DMARC TXT',
      },
    ];

    for (const item of items) {
      const card = document.createElement('div');
      card.className = 'dns-card';
      const head = document.createElement('div');
      head.className = 'dns-card-head';
      const title = document.createElement('span');
      title.textContent = item.title;
      const badge = document.createElement('span');
      badge.className = `dns-badge ${item.status}`;
      badge.textContent = item.badge;
      head.append(title, badge);

      const rec = document.createElement('p');
      rec.className = 'dns-record';
      rec.textContent = item.detail;

      card.append(head, rec);
      if (item.fix) {
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'secondary tiny-btn';
        copyBtn.textContent = item.fixLabel;
        copyBtn.addEventListener('click', () => copyText(item.fix, copyBtn));
        card.appendChild(copyBtn);
      }
      cardsEl.appendChild(card);
    }
  } finally {
    btn.disabled = false;
    btn.textContent = 'Inspect DNS';
  }
});

// ---------- #1 Interactive Hero OTP Playground ----------
(() => {
  const sendBtn = $('pgSendBtn');
  if (!sendBtn) return;
  const wrongBtn = $('pgWrongBtn');
  const autofillBtn = $('pgAutofillBtn');
  const useCodeBtn = $('pgUseCodeBtn');
  const toastEl = $('pgToast');
  const codeDisplay = $('pgCodeDisplay');
  const timerEl = $('pgTimer');
  const attemptsEl = $('pgAttempts');
  const hintEl = $('pgHint');
  const feedbackEl = $('pgFeedback');
  const boxesWrap = $('pgOtpBoxes');
  const boxes = Array.from(boxesWrap.querySelectorAll('.otp-box'));

  let activeCode = '';
  let attempts = 0;
  let remainingSec = 300;
  let timerId = null;
  let clearWrongTimerId = null;

  const nowTime = () => new Date().toTimeString().slice(0, 8);

  function setStep(num, cls, timeText, labelText) {
    const step = $(`pgStep${num}`);
    if (!step) return;
    step.className = `pg-step${cls ? ` ${cls}` : ''}`;
    if (timeText !== undefined) $(`pgTime${num}`).textContent = timeText;
    if (labelText !== undefined && num === 3) $('pgStep3Label').textContent = labelText;
  }

  function showPgFeedback(msg, ok) {
    feedbackEl.hidden = false;
    feedbackEl.textContent = msg;
    feedbackEl.className = `pg-feedback ${ok ? 'ok' : 'err'}`;
  }

  function startSandbox() {
    activeCode = String(Math.floor(100000 + Math.random() * 900000));
    attempts = 0;
    remainingSec = 300;
    clearInterval(timerId);
    clearTimeout(clearWrongTimerId);

    codeDisplay.textContent = activeCode;
    timerEl.textContent = '05:00';
    toastEl.hidden = false;
    feedbackEl.hidden = true;
    attemptsEl.textContent = '0 / 5 attempts';
    hintEl.textContent = 'Enter the 6-digit code below (or test wrong guesses & auto-fill).';
    wrongBtn.disabled = false;
    autofillBtn.disabled = false;

    boxes.forEach((b) => {
      b.disabled = false;
      b.value = '';
      b.className = 'otp-box';
    });
    boxes[0].focus();

    setStep(1, 'active', nowTime());
    setStep(2, '', '…');
    setStep(3, '', '—', 'Pending verification');

    setTimeout(() => setStep(2, 'active', nowTime()), 360);

    timerId = setInterval(() => {
      remainingSec = Math.max(0, remainingSec - 1);
      const m = String(Math.floor(remainingSec / 60)).padStart(2, '0');
      const s = String(remainingSec % 60).padStart(2, '0');
      timerEl.textContent = `${m}:${s}`;
      if (remainingSec === 0) {
        clearInterval(timerId);
        boxes.forEach((b) => (b.disabled = true));
        setStep(3, 'err', nowTime(), 'Expired');
        showPgFeedback('Invalid or expired OTP — 5-minute TTL elapsed.', false);
      }
    }, 1000);
  }

  function evaluateBoxes() {
    const val = boxes.map((b) => b.value).join('');
    if (val.length < 6) return;
    clearTimeout(clearWrongTimerId);
    if (val === activeCode) {
      clearInterval(timerId);
      boxes.forEach((b) => {
        b.disabled = true;
        b.className = 'otp-box is-ok';
      });
      wrongBtn.disabled = true;
      autofillBtn.disabled = true;
      showPgFeedback('Verified! Challenge consumed atomically (single-use).', true);
      setStep(3, 'ok', nowTime(), 'Verified');
    } else {
      attempts += 1;
      attemptsEl.textContent = `${attempts} / 5 attempts`;
      boxesWrap.classList.remove('shake');
      void boxesWrap.offsetWidth;
      boxesWrap.classList.add('shake');
      boxes.forEach((b) => (b.className = 'otp-box is-err'));
      if (attempts >= 5) {
        clearInterval(timerId);
        boxes.forEach((b) => (b.disabled = true));
        wrongBtn.disabled = true;
        autofillBtn.disabled = true;
        showPgFeedback('Invalid or expired OTP — challenge destroyed after 5 failed attempts.', false);
        setStep(3, 'err', nowTime(), 'Exhausted');
      } else {
        showPgFeedback('Invalid or expired OTP — generic 400 error (no remaining guesses leaked).', false);
        clearWrongTimerId = setTimeout(() => {
          boxes.forEach((b) => {
            b.value = '';
            b.className = 'otp-box';
          });
          boxes[0].focus();
        }, 420);
      }
    }
  }

  boxes.forEach((box, idx) => {
    box.addEventListener('input', () => {
      box.value = box.value.replace(/\D/g, '').slice(0, 1);
      if (box.value && idx < 5) boxes[idx + 1].focus();
      evaluateBoxes();
    });
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Backspace' && !box.value && idx > 0) boxes[idx - 1].focus();
    });
    box.addEventListener('paste', (e) => {
      const digits = (e.clipboardData?.getData('text') || '').replace(/\D/g, '').slice(0, 6);
      if (digits.length > 1) {
        e.preventDefault();
        boxes.forEach((b, i) => (b.value = digits[i] || ''));
        evaluateBoxes();
      }
    });
  });

  const fillCorrect = () => {
    if (!activeCode) return;
    boxes.forEach((b, i) => (b.value = activeCode[i]));
    evaluateBoxes();
  };

  sendBtn.addEventListener('click', startSandbox);
  autofillBtn.addEventListener('click', fillCorrect);
  useCodeBtn.addEventListener('click', fillCorrect);
  wrongBtn.addEventListener('click', () => {
    if (!activeCode) return;
    const wrong = activeCode === '000000' ? '111111' : '000000';
    boxes.forEach((b, i) => (b.value = wrong[i]));
    evaluateBoxes();
  });
})();

// ---------- Init ----------
(async () => {
  if (window.location.hash === '#studio' || window.location.hash === '#connect') {
    setActiveHomeNav('templates');
  } else {
    syncHomeNavFromScroll();
  }
  const [res, dashRes] = await Promise.all([api('/api/state'), api('/api/dashboard/status')]);
  if (!res.ok) {
    showStudioError(res.data?.error || 'Could not load template defaults from /api/state.');
  }
  if (dashRes.ok) {
    const canViewLogs = Boolean(
      dashRes.data.enabled && (!dashRes.data.requiresAuth || dashRes.data.authenticated),
    );
    if ($('navLogsLink')) $('navLogsLink').hidden = !canViewLogs;
    if ($('heroLogsBtn')) $('heroLogsBtn').hidden = !canViewLogs;
    if (dashRes.data.user) {
      state.signedInUser = dashRes.data.user.email;
      if ($('topUserPill')) {
        $('topUserPill').textContent = dashRes.data.user.email;
        $('topUserPill').hidden = false;
      }
      if ($('topLogoutBtn')) $('topLogoutBtn').hidden = false;
      if ($('topSignIn')) $('topSignIn').hidden = true;
      const hint = $('apiKeyHint');
      if (hint) {
        hint.innerHTML = `Signed in as <strong>${dashRes.data.user.email}</strong>. Include <code>X-API-Key</code> in your backend calls (create a key in <a href="/dashboard">/dashboard</a>) so sent codes appear in your account logs.`;
      }
    } else if (dashRes.data.authenticated && dashRes.data.requiresAuth) {
      if ($('topUserPill')) {
        $('topUserPill').textContent = 'Admin';
        $('topUserPill').hidden = false;
      }
      if ($('topLogoutBtn')) $('topLogoutBtn').hidden = false;
      if ($('topSignIn')) $('topSignIn').hidden = true;
    } else if (dashRes.data.authEnabled && $('topSignIn')) {
      $('topSignIn').hidden = false;
    }
  }
  if (res.ok && res.data.template) {
    state.defaults = { ...DEFAULTS, ...res.data.template };
    state.templates = Array.isArray(res.data.templates) ? res.data.templates : [];
    state.defaultCustomHtml = res.data.defaultCustomHtml || '';
    if (res.data.policy) {
      state.policy = res.data.policy;
      const limitEl = $('limitPersonalGmail');
      if (limitEl) {
        limitEl.textContent = res.data.policy.requireBusinessGmail
          ? 'Blocked (Google Workspace required)'
          : res.data.policy.personalGmailDailyLimit > 0
            ? `${res.data.policy.personalGmailDailyLimit} / 24h on this server`
            : 'Uncapped in dev (blocked in prod)';
      }
    }
  }
  state.selectedTemplateId = state.defaults.templateId || 'minimal-light';
  for (const f of textFields) $(f).value = state.defaults[f];
  $('customHtml').value = state.defaultCustomHtml;
  $('serviceUrl').value = window.location.origin;

  renderSenders();
  renderTemplateGallery();
  updateGmailCaution();
  await updatePreview();
  renderConnect();
})();
