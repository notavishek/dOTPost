// dOTPost — Dedicated Senders & API Keys page (/keys).

const $ = (id) => document.getElementById(id);

const state = {
  user: null,
  pendingTestChallenge: null,
};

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
    return { ok: res.ok, status: res.status, data };
  } catch {
    return {
      ok: false,
      status: 0,
      data: { error: 'Could not reach the dOTPost server. Check that it is running and reload.' },
    };
  }
}

function showKeysError(msg) {
  const el = $('keysError');
  if (!el) return;
  if (!msg) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.textContent = msg;
  el.hidden = false;
}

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

async function loadResources() {
  const [sendersRes, keysRes] = await Promise.all([
    fetchJson('/api/senders'),
    fetchJson('/api/keys'),
  ]);
  if (sendersRes.status === 401 || keysRes.status === 401) {
    window.location.replace('/login');
    return;
  }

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
        await loadResources();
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
          await loadResources();
        },
      });
      li.append(span, confirmRevoke);
      keysList.appendChild(li);
    }
  }
}

$('logoutBtn')?.addEventListener('click', async () => {
  await fetchJson('/auth/logout', {});
  window.location.replace('/login');
});

$('addSenderForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  $('senderFormMsg').textContent = '';
  const res = await fetchJson('/api/senders', {
    email: $('newSenderEmail').value.trim(),
    smtp_pass: $('newSenderPass').value,
  });
  if (!res.ok) {
    $('senderFormMsg').textContent =
      res.data.error || 'Could not save sender. Verify the address and 16-letter App Password.';
    return;
  }
  $('newSenderEmail').value = '';
  $('newSenderPass').value = '';
  await loadResources();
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
  await loadResources();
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
  $('quickVerifyForm').hidden = true;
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
    if (res.data?.challenge_id) {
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
    msg.innerHTML = `Verified! <a href="/dashboard?email=${encodeURIComponent(smtpUser)}">Inspect completed delivery trace in Logs →</a>`;
  } finally {
    btn.disabled = false;
  }
});

// ---------- Init ----------
(async () => {
  const res = await fetchJson('/api/dashboard/status');
  $('bootLoading').hidden = true;
  if (res.status === 0) {
    showKeysError(res.data.error);
    return;
  }
  if (!res.ok) {
    showKeysError('Could not check session status. Reload the page to retry.');
    return;
  }
  if (!res.data.authEnabled) {
    $('navModePill').textContent = 'Self-hosted';
    $('selfHostedNotice').hidden = false;
    return;
  }
  if (!res.data.user) {
    if (!res.data.requiresAuth) {
      $('navModePill').textContent = 'Self-hosted';
      $('selfHostedNotice').hidden = false;
      return;
    }
    window.location.replace('/login');
    return;
  }
  state.user = res.data.user;
  $('navModePill').textContent = state.user.email;
  $('logoutBtn').hidden = false;
  $('keysShell').hidden = false;
  await loadResources();
})();
