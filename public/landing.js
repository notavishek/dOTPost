// dOTPost — Informative Landing Page logic (/).
// Powers: session-aware navbar, Interactive OTP Sandbox (#1),
// Scroll-Scrubbed dOTPost Journey animation (strictly on /), and section reveals.

const $ = (id) => document.getElementById(id);

const state = {
  signedInUser: null,
};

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
    return { ok: false, status: 0, data: {} };
  }
}

$('topLogoutBtn')?.addEventListener('click', async () => {
  const btn = $('topLogoutBtn');
  btn.disabled = true;
  try {
    await api(state.signedInUser ? '/auth/logout' : '/api/dashboard/logout', {});
  } finally {
    window.location.reload();
  }
});

$('copyCloneBtn')?.addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  const text = $('cloneCmd')?.textContent || '';
  try {
    await navigator.clipboard.writeText(text);
    const orig = btn.textContent;
    btn.textContent = 'Copied';
    setTimeout(() => (btn.textContent = orig), 1500);
  } catch {
    window.prompt('Copy commands:', text);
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

// ---------- Scroll-Scrubbed Informative dOTPost Journey (strictly on /) ----------
(() => {
  const track = $('journeyTrack');
  const primaryPath = $('jPrimaryPath');
  const primaryFill = $('jPrimaryFill');
  const envelope = $('jEnvelope');
  if (!track || !primaryPath || !primaryFill || !envelope) return;

  const pathLen = primaryPath.getTotalLength();
  primaryFill.style.strokeDasharray = String(pathLen);

  const digits = Array.from(document.querySelectorAll('.j-digit'));
  const stamps = [$('jStampSpf'), $('jStampDkim'), $('jStampDmarc'), $('jStampPixel')];
  const jumpBtns = Array.from(document.querySelectorAll('.journey-jump'));

  const PHASES = [
    {
      tag: 'Step 1 of 4 — Generate & sign',
      title: 'A 6-digit code is generated and bound with HMAC-SHA256.',
      copy: 'Plaintext OTPs are never written to Redis, Postgres, or logs. dOTPost binds a salted HMAC-SHA256 digest to a 128-bit challenge_id, sender, recipient, purpose, and 5-minute TTL.',
      meta: 'challenge_id: ch_9k2mN7xPqR4v · TTL 300s · 0 plaintext stored',
      techLabel: 'Cryptographic binding & abuse guards',
      techCode: `digest = HMAC_SHA256(OTP_SECRET, [
  "otp-v2", challenge_id,
  smtp_user, recipient, purpose, tenant, code
])
limits = 5/15m sender · 10/15m cross-sender · 1,000/24h global`,
      proofs: [
        'Plaintext code is discarded immediately after SMTP send',
        'Gmail dots and +suffix aliases share the same rate-limit key',
        'Dashboard previews redact digits to •••••• automatically',
      ],
    },
    {
      tag: 'Step 2 of 4 — Authenticate & seal',
      title: 'Sealed in a clean multipart email with SPF, DKIM & DMARC.',
      copy: 'Every email renders inline CSS plus a plain-text fallback. Custom HTML is filtered through a strict allowlist that strips scripts, forms, and phishing links.',
      meta: 'multipart/alternative · sanitize-html allowlist · TRACK_OPENS=false',
      techLabel: 'Primary-inbox email payload',
      techCode: `From: MyApp <no-reply@yourdomain.com>
Content-Type: multipart/alternative
  ├─ text/plain (always included)
  └─ text/html  (sanitized inline CSS, 0 tracking pixels)`,
      proofs: [
        'SPF + DKIM + DMARC align cleanly with your custom domain',
        'Open-tracking pixels stay disabled by default (no marketing signal)',
        '12 client-safe templates tested for Gmail, Outlook, and Apple Mail',
      ],
    },
    {
      tag: 'Step 3 of 4 — Gmail SMTP 587 handoff',
      title: 'Delivered over STARTTLS 587 directly toward Primary Inbox.',
      copy: 'dOTPost connects over IPv4 port 587 with required STARTTLS using your encrypted Google Workspace App Password, bypassing shared-IP reputation problems.',
      meta: 'smtp.gmail.com:587 STARTTLS · IPv4 · 250 2.0.0 OK',
      techLabel: 'SMTP handoff transcript',
      techCode: `-> EHLO dotpost.asf.run
-> STARTTLS (TLS 1.3 verified)
-> AUTH LOGIN (AES-256-GCM decrypted in memory)
<- 250 2.0.0 OK — Accepted by Gmail (never mislabeled "Delivered")`,
      proofs: [
        'Google Workspace supports up to 2,000 sends/24h per mailbox',
        'Personal @gmail.com blocked by default in production to avoid lockouts',
        'App passwords are encrypted at rest with AES-256-GCM and never redisplayed',
      ],
    },
    {
      tag: 'Step 4 of 4 — Atomic single-use verify',
      title: 'Verified once via Redis Lua and immediately destroyed.',
      copy: 'POST /otp/verify checks the HMAC, counts up to 5 attempts, and deletes the challenge in one atomic Upstash Redis Lua script — blocking race attacks and replays.',
      meta: 'POST /otp/verify -> 200 { "verified": true } · challenge consumed',
      techLabel: 'Atomic Upstash Redis Lua EVAL',
      techCode: `if rec.hashHex == candidateHash then
  redis.call("DEL", KEYS[1]) -- single-use atomic consume
  return { "ok", raw }
end
-- Missing, expired, and wrong return identical 400 error`,
      proofs: [
        '20 parallel verify requests: at most 1 succeeds, 19 rejected',
        'Unknown challenge_id never counts toward a recipient lockout',
        '15 failed verifications in 24h lock the sender:recipient pair',
      ],
    },
  ];

  let lastPhase = -1;
  const reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function renderPhaseDetails(idx) {
    if (idx === lastPhase) return;
    lastPhase = idx;
    const p = PHASES[idx];
    $('jPhaseTag').textContent = p.tag;
    $('journeyTitle').textContent = p.title;
    $('jPhaseCopy').textContent = p.copy;
    $('jCodeMeta').textContent = p.meta;
    $('jTechLabel').textContent = p.techLabel;
    $('jTechCode').textContent = p.techCode;
    const list = $('jProofList');
    list.innerHTML = '';
    for (const item of p.proofs) {
      const li = document.createElement('li');
      li.textContent = item;
      list.appendChild(li);
    }
    jumpBtns.forEach((b, i) => b.classList.toggle('active', i === idx));
  }

  function renderProgress(rawP) {
    const p = Math.max(0, Math.min(1, rawP));
    const pct = Math.round(p * 100);
    $('jProgressFill').style.width = `${Math.max(4, pct)}%`;
    $('jPctPill').textContent = `${pct}%`;

    const phaseIdx = p < 0.25 ? 0 : p < 0.55 ? 1 : p < 0.82 ? 2 : 3;
    renderPhaseDetails(phaseIdx);

    digits.forEach((d, i) => {
      const revealed = p >= i * 0.03;
      d.classList.toggle('revealed', revealed);
      d.classList.toggle('verified', phaseIdx === 3);
    });

    stamps.forEach((s, i) => {
      const on = p >= 0.22 + i * 0.07;
      s.classList.toggle('stamped', on);
    });

    const travelT = Math.max(0, Math.min(1, (p - 0.42) / 0.4));
    const pt = primaryPath.getPointAtLength(travelT * pathLen);
    envelope.setAttribute('transform', `translate(${(pt.x - 18).toFixed(1)}, ${(pt.y - 18).toFixed(1)})`);
    primaryFill.style.strokeDashoffset = String((1 - travelT) * pathLen);

    $('jNodeSmtp')?.setAttribute('stroke', travelT >= 0.52 ? '#1F4FD8' : '#B8C2CF');
    $('jBoxPrimary')?.setAttribute('stroke', travelT >= 0.96 ? '#17764A' : '#B8C2CF');
    $('jBoxPrimary')?.setAttribute('stroke-width', travelT >= 0.96 ? '2.5' : '2');
  }

  let rafPending = false;
  function onScroll() {
    if (reducedMotion) return;
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      const rect = track.getBoundingClientRect();
      const scrollable = Math.max(1, track.offsetHeight - window.innerHeight);
      renderProgress(-rect.top / scrollable);
    });
  }

  jumpBtns.forEach((btn, idx) => {
    btn.addEventListener('click', () => {
      if (reducedMotion) {
        renderProgress([0.08, 0.38, 0.68, 0.98][idx]);
        return;
      }
      const frac = Number(btn.dataset.jump);
      const scrollable = Math.max(1, track.offsetHeight - window.innerHeight);
      const top = track.getBoundingClientRect().top + window.scrollY + frac * scrollable;
      window.scrollTo({ top, behavior: 'smooth' });
    });
  });

  if (reducedMotion) {
    renderProgress(0.98);
  } else {
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    renderProgress(0);
  }
})();

// ---------- Subtle Section Reveal (strictly on /) ----------
(() => {
  const reveals = document.querySelectorAll('.reveal');
  if (!reveals.length) return;
  const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduced || typeof IntersectionObserver === 'undefined') {
    reveals.forEach((el) => el.classList.add('visible'));
    return;
  }
  const obs = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add('visible');
          obs.unobserve(entry.target);
        }
      });
    },
    { threshold: 0.1 },
  );
  reveals.forEach((el) => obs.observe(el));
})();

// ---------- Init (Session-aware Navbar + Live Policy Ledger) ----------
(async () => {
  const [stateRes, dashRes] = await Promise.all([api('/api/state'), api('/api/dashboard/status')]);

  if (stateRes.ok && stateRes.data?.policy) {
    const p = stateRes.data.policy;
    const limitEl = $('limitPersonalGmail');
    if (limitEl) {
      limitEl.textContent = p.requireBusinessGmail
        ? 'Blocked (Google Workspace required)'
        : p.personalGmailDailyLimit > 0
          ? `${p.personalGmailDailyLimit} / 24h on this server`
          : 'Uncapped in dev (blocked in prod)';
    }
  }

  if (dashRes.ok) {
    const canViewLogs = Boolean(
      dashRes.data.enabled && (!dashRes.data.requiresAuth || dashRes.data.authenticated),
    );
    if ($('navLogsLink')) $('navLogsLink').hidden = !canViewLogs;
    if ($('heroLogsBtn')) $('heroLogsBtn').hidden = !canViewLogs;

    if (dashRes.data.user) {
      state.signedInUser = dashRes.data.user.email;
      if ($('navKeysLink')) $('navKeysLink').hidden = false;
      if ($('topUserPill')) {
        $('topUserPill').textContent = dashRes.data.user.email;
        $('topUserPill').hidden = false;
      }
      if ($('topLogoutBtn')) $('topLogoutBtn').hidden = false;
      if ($('topSignIn')) $('topSignIn').hidden = true;
      if ($('topGetStarted')) $('topGetStarted').hidden = true;
      if ($('heroSignupBtn')) $('heroSignupBtn').hidden = true;
    } else if (dashRes.data.authenticated && dashRes.data.requiresAuth) {
      if ($('topUserPill')) {
        $('topUserPill').textContent = 'Admin';
        $('topUserPill').hidden = false;
      }
      if ($('topLogoutBtn')) $('topLogoutBtn').hidden = false;
      if ($('topSignIn')) $('topSignIn').hidden = true;
      if ($('topGetStarted')) $('topGetStarted').hidden = true;
      if ($('heroSignupBtn')) $('heroSignupBtn').hidden = true;
    } else if (dashRes.data.authEnabled) {
      if ($('topSignIn')) $('topSignIn').hidden = false;
      if ($('topGetStarted')) $('topGetStarted').hidden = false;
      if ($('heroSignupBtn')) $('heroSignupBtn').hidden = false;
    }
  }
})();
