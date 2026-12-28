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

// ---------- Template gallery ----------
function renderTemplateGallery() {
  const grid = $('templateGrid');
  grid.innerHTML = '';
  for (const tpl of state.templates) {
    const active = state.selectedTemplateId === tpl.id;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tpl-card' + (active ? ' active' : '');
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(active));
    btn.dataset.id = tpl.id;
    btn.innerHTML = `
      <span class="tpl-accent" style="background:${tpl.accent}"></span>
      <span class="tpl-meta">
        <span class="tpl-name"></span>
        <span class="tpl-cat"></span>
      </span>
    `;
    btn.querySelector('.tpl-name').textContent = tpl.name;
    btn.querySelector('.tpl-cat').textContent = tpl.category;
    btn.addEventListener('click', () => {
      state.selectedTemplateId = tpl.id;
      renderTemplateGallery();
      schedulePreview();
      renderConnect();
    });
    grid.appendChild(btn);
  }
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
        ? `Deliverability check: ${deliv.warnings[0]}`
        : 'Deliverability check: plain text included, no spam triggers detected.';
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
