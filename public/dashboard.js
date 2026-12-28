// dOTPost Dashboard — Unified top-nav shell, dense message logs, and chronological Delivery trace.

const $ = (id) => document.getElementById(id);

const PAGE_SIZE = 50;
const state = {
  section: 'loading', // 'disabled' | 'login' | 'messages' | 'directory' | 'workspace'
  mode: 'self-hosted', // 'self-hosted' | 'saas'
  user: null,
  authEnabled: false,
  adminPasswordEnabled: false,
  activeSender: '',
  activeDays: 'all', // '1' | '3' | '7' | 'all'
  senders: [],
  offset: 0,
  total: 0,
  filteredTotal: 0,
  requiresAuth: false,
  pollTimer: null,
  closeModalTimer: null,
  lastFocusedEl: null,
  pendingTestChallenge: null,
};

function svgIcon(name) {
  return `<svg class="icon" aria-hidden="true"><use href="/icons/sprite.svg#icon-${name}"></use></svg>`;
}

function isPersonalGmail(email) {
  const domain = String(email || '').trim().toLowerCase().split('@')[1] || '';
  return domain === 'gmail.com' || domain === 'googlemail.com';
}

function displayStatusLabel(status) {
  // Never label SMTP acceptance as "Delivered".
  if (status === 'Sent') return 'Accepted by Gmail';
  return status || 'Accepted by Gmail';
}

function badgeClass(status) {
  switch (status) {
    case 'Loaded by proxy':
      return 'ev-badge ev-proxy';
    case 'First opening':
      return 'ev-badge ev-first';
    case 'Opened':
      return 'ev-badge ev-opened';
    case 'Verified':
      return 'ev-badge ev-verified';
    case 'Failed':
      return 'ev-badge ev-failed';
    case 'Locked':
      return 'ev-badge ev-locked';
    case 'Expired':
      return 'ev-badge ev-expired';
    default:
      return 'ev-badge ev-sent';
  }
}

function formatTimestamp(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function getEmailFromUrl() {
  const params = new URLSearchParams(window.location.search);
  return (params.get('email') || '').trim();
}

function setUrlEmail(email, { replace = false } = {}) {
  const url = new URL(window.location.href);
  if (email) url.searchParams.set('email', email);
  else url.searchParams.delete('email');
  if (replace) window.history.replaceState({}, '', url);
  else window.history.pushState({}, '', url);
}

function showDashError(msg) {
  if (!msg) {
    $('dashError').hidden = true;
    $('dashErrorText').textContent = '';
    return;
  }
  $('dashErrorText').textContent = msg;
  $('dashError').hidden = false;
}

function isAdminLoginMode() {
  return new URLSearchParams(window.location.search).get('admin') === '1';
}

function redirectOrShowLogin() {
  if (state.authEnabled && !isAdminLoginMode()) {
    window.location.replace('/login');
    return;
  }
  showSection('login');
  if (state.adminPasswordEnabled) $('dashPass')?.focus();
}

function showSection(section) {
  state.section = section;
  $('bootLoading').hidden = true;
  $('disabledView').hidden = section !== 'disabled';
  $('loginView').hidden = section !== 'login';

  const authed = section === 'messages' || section === 'directory';
  $('dashShell').hidden = !authed;
  $('messagesView').hidden = section !== 'messages';
  $('directoryView').hidden = section !== 'directory';

  $('navMessages').classList.toggle('active', section === 'messages');
  $('navMailboxes').classList.toggle('active', section === 'directory');
  if ($('navKeysLink')) $('navKeysLink').hidden = !state.user;

  if (section === 'directory') {
    $('dashHeading').textContent = 'Sender mailboxes';
    $('dashSub').textContent = 'Each sender email tracks its own isolated message counts and logs.';
    $('clearSenderBtn').hidden = true;
    $('activeSenderBadge').hidden = true;
  }

  $('logoutBtn').hidden = !authed || !state.requiresAuth;
  $('navLogin').hidden = !state.authEnabled || Boolean(state.user);
  const showAdminOnly = !state.authEnabled || isAdminLoginMode();
  $('saasAuthLinks').hidden = showAdminOnly || !state.authEnabled;
  const adminBox = $('adminLoginBox');
  adminBox.hidden = !state.adminPasswordEnabled || !showAdminOnly;
  if (!adminBox.hidden) {
    adminBox.classList.add('standalone');
    adminBox.open = true;
    if ($('loginViewSub')) {
      $('loginViewSub').textContent = 'Enter your configured DASHBOARD_PASSWORD to access instance logs.';
    }
  }

  const modePill = $('navModePill');
  if (modePill) {
    if (state.user) modePill.textContent = state.user.email;
    else if (section === 'disabled') modePill.textContent = 'Logs disabled';
    else if (section === 'login') modePill.textContent = 'Sign in required';
    else modePill.textContent = 'Self-hosted';
  }
}

async function fetchJson(url, body, method) {
  const opts =
    body === undefined && !method
      ? {}
      : {
          method: method || 'POST',
          headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
          body: body !== undefined ? JSON.stringify(body) : undefined,
        };
  try {
    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, headers: res.headers, data };
  } catch {
    return {
      ok: false,
      status: 0,
      headers: null,
      data: { error: 'Could not reach the dOTPost server. Check that it is running and retry.' },
    };
  }
}

function handleApiFailure(res, context) {
  if (res.status === 401) {
    stopPolling();
    showDashError('');
    redirectOrShowLogin();
    return true;
  }
  if (res.status === 429) {
    stopPolling();
    $('autoRefresh').checked = false;
    const retryAfter = res.headers?.get('retry-after');
    const waitHint = retryAfter ? ` Wait ${retryAfter}s, then select Retry.` : ' Wait a moment, then select Retry.';
    showDashError(`Rate limit reached while ${context}. Auto-refresh paused.${waitHint}`);
    return true;
  }
  if (!res.ok) {
    showDashError(res.data?.error || `Could not complete request while ${context}. Select Retry to try again.`);
    return true;
  }
  showDashError('');
  return false;
}

function setSenderBadge(el, email) {
  if (!email) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  if (isPersonalGmail(email)) {
    el.className = 'sender-type-badge personal';
    el.textContent = 'Personal Gmail';
  } else {
    el.className = 'sender-type-badge business';
    el.textContent = 'Business Gmail';
  }
}

function renderLoadingSkeletons() {
  const tbody = $('logsBody');
  tbody.innerHTML = '';
  $('logsTableWrap').hidden = false;
  $('emptyState').hidden = true;
  for (let i = 0; i < 4; i++) {
    const tr = document.createElement('tr');
    tr.className = 'skeleton-row';
    tr.innerHTML = `
      <td><span class="skeleton skeleton-w-sm"></span></td>
      <td><span class="skeleton skeleton-w-md"></span></td>
      <td><span class="skeleton skeleton-w-lg"></span></td>
      <td><span class="skeleton skeleton-w-md"></span></td>
      <td><span class="skeleton skeleton-w-md"></span></td>
      <td><span class="skeleton skeleton-w-sm"></span></td>
      <td><span class="skeleton skeleton-w-sm"></span></td>
    `;
    tbody.appendChild(tr);
  }
}

// ---------- Two-step destructive confirmation helper ----------
function createConfirmAction({ idleLabel, confirmLabel, onConfirm }) {
  const wrap = document.createElement('span');
  wrap.className = 'confirm-group';

  const renderIdle = () => {
    wrap.innerHTML = '';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ghost tiny-btn';
    btn.textContent = idleLabel;
    btn.addEventListener('click', renderConfirm);
    wrap.appendChild(btn);
  };

  const renderConfirm = () => {
    wrap.innerHTML = '';
    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = 'danger tiny-btn';
    okBtn.textContent = confirmLabel;
    okBtn.addEventListener('click', async () => {
      okBtn.disabled = true;
      await onConfirm();
    });
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'ghost tiny-btn';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', renderIdle);
    wrap.append(okBtn, cancelBtn);
    okBtn.focus();
  };

  renderIdle();
  return wrap;
}

// ---------- SaaS Senders & API Keys ----------
async function loadSaasResources() {
  if (!state.user) return;
  const [sendersRes, keysRes] = await Promise.all([
    fetchJson('/api/senders'),
    fetchJson('/api/keys'),
  ]);

  const sendersList = $('savedSendersList');
  sendersList.innerHTML = '';
  const testSelect = $('testSenderSelect');
  testSelect.innerHTML = '';
  const savedSenders = sendersRes.ok ? sendersRes.data.senders || [] : [];
  $('quickTestForm').hidden = savedSenders.length === 0;
  for (const s of savedSenders) {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = s.email;
    const confirmDel = createConfirmAction({
      idleLabel: 'Delete',
      confirmLabel: 'Confirm delete',
      onConfirm: async () => {
        const delRes = await fetchJson(`/api/senders/${encodeURIComponent(s.id)}`, undefined, 'DELETE');
        if (!delRes.ok) {
          $('senderFormMsg').textContent = delRes.data?.error || 'Could not delete sender. Try again.';
          return;
        }
        await loadSaasResources();
      },
    });
    li.append(span, confirmDel);
    sendersList.appendChild(li);

    const opt = document.createElement('option');
    opt.value = s.email;
    opt.textContent = s.email;
    testSelect.appendChild(opt);
  }

  const keysList = $('apiKeysList');
  keysList.innerHTML = '';
  if (keysRes.ok) {
    for (const k of keysRes.data.keys || []) {
      const li = document.createElement('li');
      const span = document.createElement('span');
      span.textContent = `${k.name} (${k.prefix}…)`;
      const confirmRevoke = createConfirmAction({
        idleLabel: 'Revoke',
        confirmLabel: 'Confirm revoke',
        onConfirm: async () => {
          const revRes = await fetchJson(`/api/keys/${encodeURIComponent(k.id)}`, undefined, 'DELETE');
          if (!revRes.ok) {
            $('keyFormMsg').textContent = revRes.data?.error || 'Could not revoke API key. Try again.';
            return;
          }
          await loadSaasResources();
        },
      });
      li.append(span, confirmRevoke);
      keysList.appendChild(li);
    }
  }
}

// ---------- Section 1: Recent Messages ----------
function updateSenderSwitcher(senders = [], totalAll = 0) {
  const sel = $('senderSwitcher');
  sel.innerHTML = '';

  const allOpt = document.createElement('option');
  allOpt.value = '';
  allOpt.textContent = `All senders (${totalAll})`;
  sel.appendChild(allOpt);

  const list =
    state.activeSender && !senders.some((s) => s.email.toLowerCase() === state.activeSender.toLowerCase())
      ? [{ email: state.activeSender, count: 0 }, ...senders]
      : senders;

  for (const s of list) {
    const opt = document.createElement('option');
    opt.value = s.email;
    opt.textContent = `${s.email} (${s.count})`;
    sel.appendChild(opt);
  }
  const match = list.find((s) => s.email.toLowerCase() === state.activeSender.toLowerCase());
  sel.value = state.activeSender ? (match ? match.email : state.activeSender) : '';
}

async function loadMessages({ showSkeleton = false } = {}) {
  if (showSkeleton) renderLoadingSkeletons();
  const params = new URLSearchParams({
    limit: String(PAGE_SIZE),
    offset: String(state.offset),
    status: $('statusFilter').value,
    search: $('searchInput').value.trim(),
  });
  if (state.activeSender) params.set('from', state.activeSender);
  if (state.activeDays && state.activeDays !== 'all') params.set('days', state.activeDays);
  const tagVal = $('tagInput').value.trim();
  if (tagVal) params.set('tag', tagVal);

  const res = await fetchJson(`/api/dashboard/logs?${params}`);
  if (handleApiFailure(res, 'loading message logs')) return;

  const { total, filteredTotal, senders, stats, logs } = res.data;
  state.senders = senders || [];
  state.total = stats?.total ?? total ?? 0;
  state.filteredTotal = filteredTotal;

  updateSenderSwitcher(state.senders, total);

  if (state.activeSender) {
    $('dashHeading').textContent = state.activeSender;
    $('dashSub').textContent = 'Filtered to one sender mailbox. Select any row to inspect its delivery trace.';
    $('clearSenderBtn').hidden = false;
    setSenderBadge($('activeSenderBadge'), state.activeSender);
    document.title = `${state.activeSender} — dOTPost`;
  } else {
    $('dashHeading').textContent = 'Message logs';
    $('dashSub').textContent = 'Select any row to inspect its delivery trace and redacted email preview.';
    $('clearSenderBtn').hidden = true;
    $('activeSenderBadge').hidden = true;
    document.title = 'dOTPost — Message Logs';
  }

  $('statTotal').textContent = String(stats?.total ?? 0);
  $('statSent').textContent = String(stats?.sent ?? 0);
  $('statOpened').textContent = String(stats?.opened ?? 0);
  $('statVerified').textContent = String(stats?.verified ?? 0);
  $('statFailed').textContent = String((stats?.failed ?? 0) + (stats?.locked ?? 0));

  renderActivityPanel(stats, logs, total);

  $('logCount').textContent =
    filteredTotal === state.total
      ? `${state.total} ${state.total === 1 ? 'message' : 'messages'}`
      : `${filteredTotal} of ${state.total} messages`;

  const tbody = $('logsBody');
  tbody.innerHTML = '';
  $('logsTableWrap').hidden = logs.length === 0;
  $('emptyState').hidden = logs.length > 0;

  if (logs.length === 0 && $('emptyStateText')) {
    $('emptyStateText').innerHTML = state.user
      ? 'No messages logged for your account with these filters. Send a code with your <code>X-API-Key</code> header or send a live test from <a href="/keys">Senders &amp; Keys</a>.'
      : 'No messages logged with these filters. Send a code via <code>POST /otp/send</code> or reset your filters.';
  }

  for (const row of logs) {
    const tr = document.createElement('tr');
    tr.className = 'log-row';
    tr.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      openDetail(row.id, tr);
    });

    const tdEvent = document.createElement('td');
    tdEvent.dataset.label = 'Status';
    const badge = document.createElement('span');
    badge.className = badgeClass(row.status);
    badge.textContent = displayStatusLabel(row.status);
    tdEvent.appendChild(badge);

    const tdDate = document.createElement('td');
    tdDate.dataset.label = 'Date';
    tdDate.className = 'cell-email';
    tdDate.textContent = formatTimestamp(row.createdAt);
    tdDate.title = tdDate.textContent;

    const tdSubj = document.createElement('td');
    tdSubj.dataset.label = 'Subject';
    const subjBtn = document.createElement('button');
    subjBtn.type = 'button';
    subjBtn.className = 'subj-btn';
    subjBtn.textContent = row.subject;
    subjBtn.title = row.subject;
    subjBtn.addEventListener('click', () => openDetail(row.id, subjBtn));
    tdSubj.appendChild(subjBtn);

    const tdTo = document.createElement('td');
    tdTo.dataset.label = 'Recipient';
    tdTo.className = 'cell-email';
    tdTo.textContent = row.to;
    tdTo.title = row.to;

    const tdFrom = document.createElement('td');
    tdFrom.dataset.label = 'Sender';
    tdFrom.className = 'cell-email';
    tdFrom.textContent = row.from;
    tdFrom.title = row.from;

    const tdTags = document.createElement('td');
    tdTags.dataset.label = 'Tags';
    if (Array.isArray(row.tags) && row.tags.length > 0) {
      const group = document.createElement('span');
      group.className = 'tag-group';
      for (const t of row.tags) {
        const span = document.createElement('span');
        span.className = 'tag-pill';
        span.textContent = t;
        group.appendChild(span);
      }
      tdTags.appendChild(group);
    } else {
      tdTags.className = 'muted';
      tdTags.textContent = 'None';
    }

    const tdEye = document.createElement('td');
    tdEye.dataset.label = 'Trace';
    tdEye.className = 'col-eye';
    const eyeBtn = document.createElement('button');
    eyeBtn.type = 'button';
    eyeBtn.className = 'eye-btn';
    eyeBtn.title = 'View delivery trace';
    eyeBtn.setAttribute('aria-label', `View delivery trace for ${row.subject}`);
    eyeBtn.innerHTML = svgIcon('eye');
    eyeBtn.addEventListener('click', () => openDetail(row.id, eyeBtn));
    tdEye.appendChild(eyeBtn);

    tr.append(tdEvent, tdDate, tdSubj, tdTo, tdFrom, tdTags, tdEye);
    tbody.appendChild(tr);
  }

  const pager = $('pager');
  if (filteredTotal > PAGE_SIZE) {
    pager.hidden = false;
    const start = state.offset + 1;
    const end = Math.min(state.offset + logs.length, filteredTotal);
    $('pageInfo').textContent = `Showing ${start}–${end} of ${filteredTotal}`;
    $('prevBtn').disabled = state.offset === 0;
    $('nextBtn').disabled = state.offset + PAGE_SIZE >= filteredTotal;
  } else {
    pager.hidden = true;
  }
}

// ---------- Section 2: Sender Mailboxes Directory ----------
function renderDirectory() {
  const q = $('dirSearch').value.trim().toLowerCase();
  const list = q
    ? state.senders.filter(
        (s) =>
          s.email.toLowerCase().includes(q) ||
          (Array.isArray(s.apps) && s.apps.some((a) => a.toLowerCase().includes(q))),
      )
    : state.senders;

  const grid = $('senderGrid');
  grid.innerHTML = '';

  const count = state.senders.length;
  $('dirSub').textContent =
    count === 0
      ? 'Each sender email has its own isolated message count and log view.'
      : `${count} active sender ${count === 1 ? 'mailbox' : 'mailboxes'}. Select one to filter logs.`;

  $('dirEmpty').hidden = count > 0;
  grid.hidden = count === 0;
  if ($('dirEmptyMsg')) {
    $('dirEmptyMsg').innerHTML = state.user
      ? 'Send an OTP with your <code>X-API-Key</code> header (or run a quick test in <a href="/keys">Senders &amp; Keys</a>) and its mailbox will appear here.'
      : 'Once a backend sends an OTP through <code>POST /otp/send</code>, its <code>smtp_user</code> mailbox appears here.';
  }
  if (count === 0) return;

  if (list.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'logs-empty';
    const p = document.createElement('p');
    p.textContent = `No sender mailboxes match "${$('dirSearch').value.trim()}".`;
    empty.appendChild(p);
    grid.appendChild(empty);
    return;
  }

  for (const s of list) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'mailbox-row';
    row.addEventListener('click', () => openMessages({ sender: s.email }));

    const idWrap = document.createElement('div');
    idWrap.className = 'mailbox-id';

    const emailWrap = document.createElement('div');
    emailWrap.className = 'mailbox-email';
    const emailText = document.createElement('span');
    emailText.textContent = s.email;
    emailText.title = s.email;
    const badge = document.createElement('span');
    setSenderBadge(badge, s.email);
    emailWrap.append(emailText, badge);

    const meta = document.createElement('div');
    meta.className = 'mailbox-meta';
    const parts = [];
    if (Array.isArray(s.apps) && s.apps.length > 0) parts.push(s.apps.join(' · '));
    parts.push(`Last activity: ${formatTimestamp(s.lastActivityAt)}`);
    meta.textContent = parts.join(' — ');

    idWrap.append(emailWrap, meta);

    const counts = document.createElement('div');
    counts.className = 'mailbox-counts';
    const items = [
      ['Total', s.count ?? 0, ''],
      ['Accepted', s.sent ?? 0, ''],
      ['Verified', s.verified ?? 0, 'ok'],
      ['Failed', (s.failed ?? 0) + (s.locked ?? 0), 'err'],
    ];
    for (const [label, val, cls] of items) {
      const box = document.createElement('span');
      box.textContent = label;
      const v = document.createElement('strong');
      if (cls) v.className = cls;
      v.textContent = String(val);
      box.appendChild(v);
      counts.appendChild(box);
    }

    const cta = document.createElement('span');
    cta.className = 'mailbox-cta';
    cta.textContent = 'View logs →';

    row.append(idWrap, counts, cta);
    grid.appendChild(row);
  }
}

async function loadDirectory() {
  const res = await fetchJson('/api/dashboard/logs?limit=1');
  if (handleApiFailure(res, 'loading sender mailboxes')) return;
  state.senders = res.data.senders || [];
  renderDirectory();
}

// ---------- #11 Proportional Status Breakdown & 24h–7d Activity Sparkline ----------
function renderActivityPanel(stats = {}, logs = [], totalAllTime = 0) {
  const panel = $('activityPanel');
  if (!panel) return;
  const total = Number(stats.total) || 0;
  const hasAnyLogs = total > 0 || Number(totalAllTime) > 0;
  panel.hidden = !hasAnyLogs && state.activeDays === 'all';
  if (panel.hidden) return;

  const verifiedCount = Number(stats.verified) || 0;
  const failedCount = (Number(stats.failed) || 0) + (Number(stats.locked) || 0);
  const pendingCount = Math.max(0, total - verifiedCount - failedCount);
  const currentFilter = $('statusFilter')?.value || 'all';

  if ($('segResetBtn')) $('segResetBtn').hidden = currentFilter === 'all';

  document.querySelectorAll('.range-pill').forEach((btn) => {
    const active = btn.dataset.days === state.activeDays;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });

  const segments = [
    { key: 'Verified', label: 'Verified', count: verifiedCount, cls: 'seg-verified' },
    { key: 'Sent', label: 'Accepted', count: pendingCount, cls: 'seg-sent' },
    { key: 'Failed', label: 'Failed', count: failedCount, cls: 'seg-failed' },
  ];

  const barEl = $('statusBar');
  const legendEl = $('statusLegend');
  barEl.innerHTML = '';
  legendEl.innerHTML = '';

  const toggleStatus = (statusKey) => {
    $('statusFilter').value = currentFilter === statusKey ? 'all' : statusKey;
    state.offset = 0;
    loadMessages();
  };

  for (const seg of segments) {
    const pct = total > 0 ? Math.round((seg.count / total) * 100) : 0;
    if (seg.count > 0) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `status-seg ${seg.cls}`;
      btn.style.width = `${(seg.count / total) * 100}%`;
      btn.title = `${seg.label}: ${seg.count} (${pct}%) — click to filter`;
      btn.setAttribute('aria-label', `Filter by ${seg.label} (${seg.count})`);
      btn.addEventListener('click', () => toggleStatus(seg.key));
      barEl.appendChild(btn);
    }

    const lBtn = document.createElement('button');
    lBtn.type = 'button';
    lBtn.className = 'legend-btn' + (currentFilter === seg.key ? ' active' : '');
    const sw = document.createElement('span');
    sw.className = `legend-swatch ${seg.cls}`;
    const txt = document.createElement('span');
    txt.textContent = `${seg.label} ${seg.count} (${pct}%)`;
    lBtn.append(sw, txt);
    lBtn.addEventListener('click', () => toggleStatus(seg.key));
    legendEl.appendChild(lBtn);
  }

  const summaryEl = $('statusSummary');
  if (summaryEl) {
    const verifyPct = total > 0 ? Math.round((verifiedCount / total) * 100) : 0;
    const failPct = total > 0 ? Math.round((failedCount / total) * 100) : 0;
    const rangeLabel =
      state.activeDays === '1'
        ? 'Last 24 hours'
        : state.activeDays === '3'
          ? 'Last 3 days'
          : state.activeDays === '7'
            ? 'Last 7 days'
            : 'All time';
    summaryEl.innerHTML = '';
    const items = [
      ['Verify rate ', `${verifyPct}%`, verifyPct >= 50 ? 'ok' : ''],
      ['Fail rate ', `${failPct}%`, failPct > 0 ? 'err' : ''],
      ['Window ', rangeLabel, ''],
    ];
    for (const [label, val, cls] of items) {
      const span = document.createElement('span');
      span.textContent = label;
      const strong = document.createElement('strong');
      if (cls) strong.className = cls;
      strong.textContent = val;
      span.appendChild(strong);
      summaryEl.appendChild(span);
    }
  }

  // Build activity buckets matching selected range (24h, 3d, 7d / All)
  const nowMs = Date.now();
  const hourMs = 60 * 60 * 1000;
  const dayMs = 24 * hourMs;
  const rangeKey = state.activeDays;
  const titleEl = $('sparkRangeTitle');
  const axisEl = $('sparkAxis');

  let bucketCount = 7;
  let bucketMs = dayMs;
  let axisLabels = ['6d ago', '3d ago', 'Today'];
  let formatWhen = (stepsAgo) => (stepsAgo === 0 ? 'Today' : stepsAgo === 1 ? 'Yesterday' : `${stepsAgo}d ago`);

  if (rangeKey === '1') {
    if (titleEl) titleEl.textContent = 'Last 24 hours';
    bucketCount = 24;
    bucketMs = hourMs;
    axisLabels = ['24h ago', '12h ago', 'Now'];
    formatWhen = (stepsAgo) => (stepsAgo === 0 ? 'Last hour' : `${stepsAgo}h ago`);
  } else if (rangeKey === '3') {
    if (titleEl) titleEl.textContent = 'Last 3 days';
    bucketCount = 24;
    bucketMs = 3 * hourMs;
    axisLabels = ['3d ago', '36h ago', 'Now'];
    formatWhen = (stepsAgo) => (stepsAgo === 0 ? 'Last 3h' : `${stepsAgo * 3}h ago`);
  } else {
    if (titleEl) titleEl.textContent = rangeKey === '7' ? 'Last 7 days' : 'Activity (7d)';
    bucketCount = 7;
    bucketMs = dayMs;
    axisLabels = ['6d ago', '3d ago', 'Today'];
  }

  if (axisEl) {
    axisEl.innerHTML = axisLabels.map((l) => `<span>${l}</span>`).join('');
  }

  const buckets = Array.from({ length: bucketCount }, (_, idx) => ({
    stepsAgo: bucketCount - 1 - idx,
    total: 0,
    verified: 0,
    failed: 0,
  }));
  for (const row of logs) {
    const age = nowMs - (Number(row.createdAt) || 0);
    if (age < 0 || age >= bucketCount * bucketMs) continue;
    const ago = Math.floor(age / bucketMs);
    const b = buckets[bucketCount - 1 - ago];
    if (!b) continue;
    b.total += 1;
    if (row.status === 'Verified') b.verified += 1;
    else if (row.status === 'Failed' || row.status === 'Locked') b.failed += 1;
  }

  const maxBucket = Math.max(1, ...buckets.map((b) => b.total));
  const sparkWrap = $('sparkBars');
  const tooltip = $('sparkTooltip');
  sparkWrap.innerHTML = '';
  for (const b of buckets) {
    const bar = document.createElement('button');
    bar.type = 'button';
    const pctH = b.total === 0 ? 10 : Math.max(18, Math.round((b.total / maxBucket) * 100));
    bar.className =
      'spark-bar' + (b.failed > 0 && b.failed >= b.total / 2 ? ' has-fail' : b.total > 0 ? ' has-data' : '');
    bar.style.height = `${pctH}%`;
    const when = formatWhen(b.stepsAgo);
    const info = `${when} — ${b.total} logged · ${b.verified} verified · ${b.failed} failed`;
    bar.setAttribute('aria-label', info);
    bar.addEventListener('mouseenter', () => {
      if (tooltip) tooltip.textContent = info;
    });
    bar.addEventListener('focus', () => {
      if (tooltip) tooltip.textContent = info;
    });
    sparkWrap.appendChild(bar);
  }
}

// ---------- Signature Element: Delivery Trace ----------
function formatElapsed(fromTs, toTs) {
  if (!fromTs || !toTs || toTs < fromTs) return '';
  const ms = toTs - fromTs;
  if (ms < 1000) return `+${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `+${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const m = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `+${m}m ${rem}s`;
}

function buildDeliveryTraceSteps(log) {
  const events = Array.isArray(log.events) ? log.events : [];
  const findEvent = (types) => events.find((e) => types.includes(e.type));

  const sentEv = findEvent(['Sent']);
  const failEv = findEvent(['Failed']);
  const verifiedEv = findEvent(['Verified']);
  const expiredEv = findEvent(['Expired']);
  const lockedEv = findEvent(['Locked']);

  // Step 1: Requested
  const step1 = {
    num: '1',
    state: 'done',
    label: 'Requested',
    time: formatTimestamp(log.createdAt),
    detail: `POST /otp/send for ${log.to} using template ${log.templateId || 'minimal-light'}.`,
  };

  // Step 2: Accepted by Gmail (NEVER labeled "Delivered")
  const step2At = failEv?.at || sentEv?.at || log.createdAt;
  let step2;
  if (failEv || log.status === 'Failed') {
    step2 = {
      num: '2',
      state: 'error',
      label: 'Rejected by Gmail',
      latency: formatElapsed(log.createdAt, step2At),
      time: formatTimestamp(step2At),
      detail: log.error || failEv?.detail || 'Gmail SMTP did not accept this message.',
    };
  } else {
    step2 = {
      num: '2',
      state: 'done',
      label: 'Accepted by Gmail',
      latency: formatElapsed(log.createdAt, step2At),
      time: formatTimestamp(step2At),
      detail: `Accepted by Gmail SMTP (port 587 STARTTLS) from ${log.from}. SMTP acceptance confirms handoff, not inbox placement.`,
    };
  }

  // Step 3: Verified / Expired / Locked / Failed / Pending
  let step3;
  if (verifiedEv || log.status === 'Verified') {
    step3 = {
      num: '3',
      state: 'success',
      label: 'Verified',
      latency: formatElapsed(step2At, verifiedEv?.at),
      time: formatTimestamp(verifiedEv?.at),
      detail: 'Recipient submitted the matching 6-digit code via POST /otp/verify.',
    };
  } else if (lockedEv || log.status === 'Locked') {
    step3 = {
      num: '3',
      state: 'error',
      label: 'Locked',
      latency: formatElapsed(step2At, lockedEv?.at),
      time: formatTimestamp(lockedEv?.at),
      detail: lockedEv?.detail || 'Locked after repeated failed verification attempts.',
    };
  } else if (expiredEv || log.status === 'Expired') {
    step3 = {
      num: '3',
      state: 'error',
      label: 'Expired',
      latency: formatElapsed(step2At, expiredEv?.at),
      time: formatTimestamp(expiredEv?.at),
      detail: 'Challenge expired after the 5-minute TTL before verification.',
    };
  } else if (failEv || log.status === 'Failed') {
    step3 = {
      num: '3',
      state: 'error',
      label: 'Failed',
      latency: '',
      time: formatTimestamp(failEv?.at || log.createdAt),
      detail: 'No OTP challenge was stored because SMTP handoff failed.',
    };
  } else {
    step3 = {
      num: '3',
      state: 'pending',
      label: 'Pending verification',
      latency: '',
      time: '—',
      detail: 'Waiting for recipient verification via POST /otp/verify (5-minute TTL).',
    };
  }

  return [step1, step2, step3];
}

async function openDetail(id, triggerEl) {
  state.lastFocusedEl = triggerEl || document.activeElement;
  const res = await fetchJson(`/api/dashboard/logs/${encodeURIComponent(id)}`);
  if (handleApiFailure(res, 'loading message trace')) return;
  const log = res.data.log;
  if (!log) return;

  $('detailTitle').textContent = log.subject;
  const badge = $('detailBadge');
  badge.className = badgeClass(log.status);
  badge.textContent = displayStatusLabel(log.status);

  // Render chronological 3-step Delivery Trace
  const traceEl = $('deliveryTrace');
  traceEl.innerHTML = '';
  for (const step of buildDeliveryTraceSteps(log)) {
    const li = document.createElement('li');
    li.className = `trace-step ${step.state}`;

    const node = document.createElement('span');
    node.className = 'trace-node';
    node.textContent = step.num;

    const body = document.createElement('div');
    body.className = 'trace-body';

    const head = document.createElement('div');
    head.className = 'trace-head';
    const labelWrap = document.createElement('span');
    labelWrap.className = 'trace-label-wrap';
    const label = document.createElement('span');
    label.className = 'trace-label';
    label.textContent = step.label;
    labelWrap.appendChild(label);
    if (step.latency) {
      const lat = document.createElement('span');
      lat.className = 'trace-latency';
      lat.textContent = step.latency;
      labelWrap.appendChild(lat);
    }
    const time = document.createElement('span');
    time.className = 'trace-time';
    time.textContent = step.time;
    head.append(labelWrap, time);

    const detail = document.createElement('p');
    detail.className = 'trace-detail';
    detail.textContent = step.detail;

    body.append(head, detail);
    li.append(node, body);
    traceEl.appendChild(li);
  }

  // Optional open-tracking events (only when TRACK_OPENS=true generated them)
  const openEvents = (log.events || []).filter((e) =>
    ['Loaded by proxy', 'First opening', 'Opened'].includes(e.type),
  );
  $('trackingEventsSection').hidden = openEvents.length === 0;
  const tl = $('detailTimeline');
  tl.innerHTML = '';
  for (const ev of openEvents) {
    const li = document.createElement('li');
    const b = document.createElement('span');
    b.className = badgeClass(ev.type);
    b.textContent = ev.type;
    const time = document.createElement('span');
    time.className = 'timeline-time';
    time.textContent = formatTimestamp(ev.at);
    li.append(b, time);
    tl.appendChild(li);
  }

  // Metadata
  const meta = $('detailMeta');
  meta.innerHTML = '';
  const pairs = [
    ['From', log.from],
    ['To', log.to],
    ['App', log.appName || 'OTP Service'],
    ['Template', log.templateId || 'minimal-light'],
    ['Requested', formatTimestamp(log.createdAt)],
    ['Tags', log.tags?.length ? log.tags.join(', ') : 'None'],
  ];
  if (log.error) pairs.push(['Error', log.error]);
  for (const [k, v] of pairs) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    meta.append(dt, dd);
  }

  const hasPreview = Boolean(log.htmlPreview && log.htmlPreview.trim());
  $('detailPreview').hidden = !hasPreview;
  $('detailPreviewEmpty').hidden = hasPreview;
  $('detailPreview').srcdoc = hasPreview
    ? `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;padding:0;width:100%;min-height:100%;background:#fff;box-sizing:border-box}*{box-sizing:border-box}table,img{max-width:100%!important}</style></head><body>${log.htmlPreview}</body></html>`
    : '';
  clearTimeout(state.closeModalTimer);
  const modal = $('detailModal');
  modal.hidden = false;
  requestAnimationFrame(() => modal.classList.add('open'));
  $('closeModal').focus();
}

function closeDetail() {
  const modal = $('detailModal');
  modal.classList.remove('open');
  clearTimeout(state.closeModalTimer);
  const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduced) {
    modal.hidden = true;
  } else {
    state.closeModalTimer = setTimeout(() => {
      if (!modal.classList.contains('open')) modal.hidden = true;
    }, 210);
  }
  if (state.lastFocusedEl && typeof state.lastFocusedEl.focus === 'function') {
    state.lastFocusedEl.focus();
  }
}

function trapModalFocus(e) {
  if (e.key !== 'Tab' || $('detailModal').hidden) return;
  const panel = $('detailPanel');
  const focusables = Array.from(
    panel.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'),
  ).filter((el) => !el.hidden && el.offsetParent !== null);
  if (focusables.length === 0) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (e.shiftKey) {
    if (document.activeElement === first || !panel.contains(document.activeElement)) {
      e.preventDefault();
      last.focus();
    }
  } else if (document.activeElement === last || !panel.contains(document.activeElement)) {
    e.preventDefault();
    first.focus();
  }
}

// ---------- Navigation & Polling ----------
async function openMessages({ sender = state.activeSender, pushUrl = true } = {}) {
  state.activeSender = String(sender || '').trim();
  state.offset = 0;
  if (pushUrl) setUrlEmail(state.activeSender);
  showSection('messages');
  await loadMessages({ showSkeleton: true });
  startPolling();
}

async function openDirectory({ pushUrl = true } = {}) {
  state.offset = 0;
  if (pushUrl) setUrlEmail('');
  document.title = 'dOTPost — Sender Mailboxes';
  showSection('directory');
  await loadDirectory();
  startPolling();
}

async function openWorkspace() {
  stopPolling();
  document.title = 'dOTPost — Senders & API Keys';
  showSection('workspace');
  await loadSaasResources();
}

function startPolling() {
  stopPolling();
  const checked = Boolean($('autoRefresh')?.checked);
  $('liveDot')?.classList.toggle('paused', !checked);
  if (!checked) return;
  state.pollTimer = setInterval(() => {
    // Do not detach rows while inspecting a trace or navigating rows by keyboard.
    if (!$('detailModal').hidden) return;
    if ($('logsBody')?.contains(document.activeElement)) return;
    if (state.section === 'messages') loadMessages();
    else if (state.section === 'directory') loadDirectory();
  }, 10_000);
}

function stopPolling() {
  $('liveDot')?.classList.add('paused');
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

async function enterDashboard() {
  const email = getEmailFromUrl();
  await openMessages({ sender: email, pushUrl: false });
}

// ---------- Event listeners ----------
$('navMessages').addEventListener('click', () => openMessages({ sender: state.activeSender }));
$('navMailboxes').addEventListener('click', () => openDirectory());
$('clearSenderBtn').addEventListener('click', () => openMessages({ sender: '' }));

$('retryBtn').addEventListener('click', () => {
  showDashError('');
  if (state.section === 'messages') loadMessages({ showSkeleton: true });
  else if (state.section === 'directory') loadDirectory();
});

$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('loginError').textContent = '';
  const btn = $('loginBtn');
  btn.disabled = true;
  try {
    const res = await fetchJson('/api/dashboard/login', { password: $('dashPass').value });
    if (!res.ok) {
      $('loginError').textContent =
        res.status === 429
          ? 'Too many sign-in attempts. Wait 15 minutes and try again.'
          : res.data.error || 'Incorrect dashboard password. Check DASHBOARD_PASSWORD and try again.';
      return;
    }
    $('dashPass').value = '';
    await enterDashboard();
  } finally {
    btn.disabled = false;
  }
});

$('logoutBtn').addEventListener('click', async () => {
  stopPolling();
  const wasUser = Boolean(state.user);
  if (wasUser) {
    await fetchJson('/auth/logout', {});
    state.user = null;
  } else {
    await fetchJson('/api/dashboard/logout', {});
  }
  redirectOrShowLogin();
});

$('addSenderForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  $('senderFormMsg').textContent = '';
  const res = await fetchJson('/api/senders', {
    email: $('newSenderEmail').value.trim(),
    smtp_pass: $('newSenderPass').value,
  });
  if (!res.ok) {
    $('senderFormMsg').textContent = res.data.error || 'Could not save sender. Verify the address and 16-letter App Password.';
    return;
  }
  $('newSenderEmail').value = '';
  $('newSenderPass').value = '';
  await loadSaasResources();
});

$('addKeyForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  $('keyFormMsg').textContent = '';
  $('newKeyBanner').hidden = true;
  const res = await fetchJson('/api/keys', { name: $('newKeyName').value.trim() });
  if (!res.ok) {
    $('keyFormMsg').textContent = res.data.error || 'Could not create API key. Check the key name and try again.';
    return;
  }
  $('newKeyName').value = '';
  $('newKeyValue').textContent = res.data.apiKey;
  $('newKeyBanner').hidden = false;
  await loadSaasResources();
});

$('copyNewKeyBtn')?.addEventListener('click', async () => {
  const key = $('newKeyValue').textContent.trim();
  if (!key) return;
  try {
    await navigator.clipboard.writeText(key);
    $('copyNewKeyBtn').textContent = 'Copied';
    setTimeout(() => ($('copyNewKeyBtn').textContent = 'Copy key'), 1500);
  } catch {
    window.prompt('Copy API key:', key);
  }
});

$('dismissKeyBtn')?.addEventListener('click', () => {
  $('newKeyValue').textContent = '';
  $('newKeyBanner').hidden = true;
});

$('quickTestForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('quickTestMsg');
  const btn = $('quickTestBtn');
  const recipient = $('testRecipient').value.trim();
  const sender = $('testSenderSelect').value;
  msg.textContent = 'Sending test code…';
  btn.disabled = true;
  if ($('quickVerifyForm')) $('quickVerifyForm').hidden = true;
  try {
    const res = await fetchJson('/otp/send', {
      email: recipient,
      smtp_user: sender,
      app_name: 'dOTPost Test',
      tags: ['test'],
    });
    if (!res.ok) {
      msg.textContent = res.data.error || 'Could not send test code. Verify sender credentials and retry.';
      return;
    }
    msg.textContent = 'Test code accepted by Gmail. Enter the 6 digits below to watch it verify live.';
    $('testRecipient').value = '';
    if (res.data?.challenge_id && $('quickVerifyForm')) {
      state.pendingTestChallenge = { challengeId: res.data.challenge_id, email: recipient, smtpUser: sender };
      $('quickVerifyTarget').textContent = `Sent to ${recipient}`;
      $('quickVerifyCode').value = '';
      $('quickVerifyMsg').textContent = '';
      $('quickVerifyForm').hidden = false;
      $('quickVerifyCode').focus();
    }
  } finally {
    btn.disabled = false;
  }
});

$('quickVerifyForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.pendingTestChallenge) return;
  const code = ($('quickVerifyCode').value || '').replace(/\D/g, '').trim();
  const msg = $('quickVerifyMsg');
  if (code.length !== 6) {
    msg.textContent = 'Enter all 6 digits from your email.';
    return;
  }
  const btn = $('quickVerifyBtn');
  btn.disabled = true;
  msg.textContent = 'Verifying…';
  try {
    const { challengeId, email, smtpUser } = state.pendingTestChallenge;
    const res = await fetchJson('/otp/verify', {
      email,
      smtp_user: smtpUser,
      code,
      challenge_id: challengeId,
    });
    if (!res.ok || !res.data?.verified) {
      msg.textContent = res.data?.error || 'Invalid or expired OTP.';
      return;
    }
    state.pendingTestChallenge = null;
    msg.innerHTML = 'Verified! <button type="button" class="link inline-link" id="jumpVerifiedTrace">View completed trace in Recent messages</button>';
    $('jumpVerifiedTrace')?.addEventListener('click', () => openMessages({ sender: smtpUser }));
  } finally {
    btn.disabled = false;
  }
});

document.querySelectorAll('.range-pill').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.activeDays = btn.dataset.days || 'all';
    state.offset = 0;
    loadMessages();
  });
});

$('segResetBtn')?.addEventListener('click', () => {
  $('statusFilter').value = 'all';
  state.offset = 0;
  loadMessages();
});

$('senderSwitcher').addEventListener('change', (e) => {
  openMessages({ sender: e.target.value });
});

let searchTimer;
const triggerFilterReload = () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.offset = 0;
    loadMessages();
  }, 200);
};
$('searchInput').addEventListener('input', triggerFilterReload);
$('tagInput').addEventListener('input', triggerFilterReload);

$('statusFilter').addEventListener('change', () => {
  state.offset = 0;
  loadMessages();
});

$('resetFiltersBtn').addEventListener('click', () => {
  $('searchInput').value = '';
  $('tagInput').value = '';
  $('statusFilter').value = 'all';
  state.activeSender = '';
  state.activeDays = 'all';
  state.offset = 0;
  setUrlEmail('');
  loadMessages({ showSkeleton: true });
});

$('refreshBtn').addEventListener('click', () => loadMessages({ showSkeleton: true }));
$('autoRefresh').addEventListener('change', () => {
  if ($('autoRefresh').checked) startPolling();
  else stopPolling();
});

$('dirSearch').addEventListener('input', renderDirectory);
$('dirRefreshBtn').addEventListener('click', loadDirectory);

$('prevBtn').addEventListener('click', () => {
  state.offset = Math.max(0, state.offset - PAGE_SIZE);
  loadMessages();
});
$('nextBtn').addEventListener('click', () => {
  state.offset += PAGE_SIZE;
  loadMessages();
});

$('closeModal').addEventListener('click', closeDetail);
$('detailModal').addEventListener('click', (e) => {
  if (e.target === $('detailModal')) closeDetail();
});
document.addEventListener('keydown', (e) => {
  if ($('detailModal').hidden) return;
  if (e.key === 'Escape') closeDetail();
  else trapModalFocus(e);
});

window.addEventListener('popstate', () => {
  if (state.section === 'messages' || state.section === 'directory') {
    enterDashboard();
  }
});

// ---------- Init ----------
(async () => {
  const res = await fetchJson('/api/dashboard/status');
  if (res.status === 0) {
    showSection('disabled');
    showDashError(res.data.error);
    return;
  }
  if (!res.ok || !res.data.enabled) {
    showSection('disabled');
    return;
  }
  state.mode = res.data.mode || 'self-hosted';
  state.user = res.data.user || null;
  state.authEnabled = Boolean(res.data.authEnabled);
  state.adminPasswordEnabled = Boolean(res.data.adminPasswordEnabled);
  state.requiresAuth = Boolean(res.data.requiresAuth);
  if (state.requiresAuth && !res.data.authenticated) {
    redirectOrShowLogin();
    return;
  }
  await enterDashboard();
})();
