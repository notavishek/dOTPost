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

// ---------- Scroll-Scrubbed Journey with OTP Reveal, Smooth Damping & Single-Focus Slides ----------
(() => {
  const track = $('journeyTrack');
  const progressFill = $('jProgressFill');
  const codeMeta = $('jCodeMeta');
  const routes = [
    {
      path: $('jPrimaryPath'),
      fill: $('jPrimaryFill'),
      envelope: $('jEnvelope'),
      nodeSmtp: $('jNodeSmtp'),
      boxPrimary: $('jBoxPrimary'),
    },
    {
      path: $('jPrimaryPathMob'),
      fill: $('jPrimaryFillMob'),
      envelope: $('jEnvelopeMob'),
      nodeSmtp: $('jNodeSmtpMob'),
      boxPrimary: $('jBoxPrimaryMob'),
    },
  ]
    .filter((r) => r.path && r.fill && r.envelope)
    .map((r) => {
      const len = r.path.getTotalLength();
      r.fill.style.strokeDasharray = String(len);
      return { ...r, len };
    });

  if (!track || routes.length === 0) return;

  const slides = Array.from(document.querySelectorAll('.journey-slide'));
  const drums = Array.from(document.querySelectorAll('.j-drum')).map((win) => {
    const strip = win.querySelector('.j-drum-strip');
    const cells = strip ? strip.children.length : 1;
    return { win, strip, cells };
  });
  const isoStack = $('jIsoStack');
  const isoL1 = $('jIsoL1');
  const isoL2 = $('jIsoL2');
  const isoL3 = $('jIsoL3');
  const isoCode = $('jIsoCode');
  const isoStatus = $('jIsoStatus');
  const isoLegendItems = Array.from(document.querySelectorAll('#jIsoLegend .iso-legend-item'));
  const jumpBtns = Array.from(document.querySelectorAll('.journey-jump'));
  const reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const CODE_META = [
    'One-time 6-digit code · Expires in 5 minutes · Never stored in plain text',
    'Clean HTML + plain text · Zero hidden trackers · Domain authenticated',
    'Encrypted TLS delivery · Your own domain reputation · Primary Inbox route',
    'Single-use verified · Replay blocked · Alias flood protection active',
  ];

  let activeSlide = -1;
  let targetP = 0;
  let currentP = 0;
  let rafId = 0;
  let lastFrameTs = 0;

  function setSlide(idx) {
    if (idx === activeSlide) return;
    activeSlide = idx;
    slides.forEach((s, i) => {
      const on = i === idx;
      s.classList.toggle('is-active', on);
      s.setAttribute('aria-hidden', String(!on));
    });
    if (codeMeta) codeMeta.textContent = CODE_META[idx];
    jumpBtns.forEach((b, i) => b.classList.toggle('active', i === idx));
  }

  function applyVisuals(p) {
    const clamped = Math.max(0, Math.min(1, p));
    if (progressFill) {
      progressFill.style.transform = `scaleX(${Math.max(0.02, clamped).toFixed(4)})`;
    }

    const slideIdx = clamped < 0.25 ? 0 : clamped < 0.52 ? 1 : clamped < 0.79 ? 2 : 3;
    setSlide(slideIdx);

    // Mechanical Cipher Drum wheels spin continuously with staggered scroll physics
    // and lock dead-center onto ✓ once each wheel completes its travel.
    drums.forEach((d, i) => {
      if (!d.strip) return;
      const cellH = d.strip.firstElementChild?.getBoundingClientRect().height || 44;
      const startAt = 0.03 + i * 0.024;
      const endAt = 0.77 + i * 0.024;
      const localP = Math.max(0, Math.min(1, (clamped - startAt) / (endAt - startAt)));
      const y = -(localP * (d.cells - 1) * cellH);
      d.strip.style.transform = `translateY(${y.toFixed(2)}px)`;
      d.win.classList.toggle('is-spinning', localP > 0.02 && localP < 0.995);
      d.win.classList.toggle('is-verified', localP >= 0.995);
    });

    // Companion Box: Progressive 3D Card Flip-Out (painter's-order z-index = zero Z-intersection!)
    if (isoStack && isoL1 && isoL2 && isoL3) {
      const isCompact = window.innerWidth < 768;
      const easeOut = (x) => 1 - Math.pow(1 - Math.max(0, Math.min(1, x)), 3);
      const t1 = reducedMotion ? 1 : easeOut((clamped - 0.04) / 0.42);
      const t2 = reducedMotion ? 1 : easeOut((clamped - 0.24) / 0.42);
      const t3 = reducedMotion ? 1 : easeOut((clamped - 0.44) / 0.42);

      const stepY = isCompact ? 56 : 63;
      const stepX = isCompact ? 4 : 22;
      const tiltZ = isCompact ? 1.2 : 2.2;
      const flip1 = Math.sin(t1 * Math.PI) * -22;
      const flip2 = Math.sin(t2 * Math.PI) * 14;
      const flip3 = Math.sin(t3 * Math.PI) * 22;

      isoStack.style.transform = '';

      // Each card uses its own perspective() so z-index strictly prevents any 3D slicing
      isoL1.style.transform = `perspective(900px) translate3d(${(-stepX * t1).toFixed(1)}px, ${(-stepY * t1).toFixed(1)}px, 0px) rotateX(${(6 * t1).toFixed(1)}deg) rotateY(${flip1.toFixed(1)}deg) rotateZ(${(-tiltZ * t1).toFixed(1)}deg)`;
      isoL2.style.transform = `perspective(900px) translate3d(0px, 0px, 0px) rotateX(${(6 * t2).toFixed(1)}deg) rotateY(${flip2.toFixed(1)}deg)`;
      isoL3.style.transform = `perspective(900px) translate3d(${(stepX * t3).toFixed(1)}px, ${(stepY * t3).toFixed(1)}px, 0px) rotateX(${(6 * t3).toFixed(1)}deg) rotateY(${flip3.toFixed(1)}deg) rotateZ(${(tiltZ * t3).toFixed(1)}deg)`;

      const isVerified = slideIdx === 3;
      isoL1.classList.toggle('is-verified', isVerified);
      isoL2.classList.toggle('is-verified', isVerified);
      isoL3.classList.toggle('is-verified', isVerified);
      if (isoCode) {
        isoCode.textContent = isVerified ? 'Verified ✓' : slideIdx === 0 ? '••••••' : '482-917';
      }
      if (isoStatus) {
        const labels = [
          '01 · Locking code',
          '02 · Flipping out layers',
          '03 · Direct TLS route',
          '04 · All 3 layers verified ✓',
        ];
        isoStatus.textContent = labels[slideIdx];
        isoStatus.classList.toggle('is-verified', isVerified);
      }
      // Highlight matching legend row for current scroll stage
      const activeLayerKey = slideIdx === 0 ? 'vault' : slideIdx === 1 ? 'inbox' : slideIdx === 2 ? 'tls' : '';
      isoLegendItems.forEach((item) => {
        item.classList.toggle('is-active', !isVerified && item.dataset.layer === activeLayerKey);
        item.classList.toggle('is-done', isVerified);
      });
    }

    // Smoothly damped gliding envelope + subtle banking tilt on both desktop & mobile routes
    for (const r of routes) {
      const dist = clamped * r.len;
      const pt = r.path.getPointAtLength(dist);
      const ahead = r.path.getPointAtLength(Math.min(r.len, dist + 2));
      const behind = r.path.getPointAtLength(Math.max(0, dist - 2));
      const rawDeg = (Math.atan2(ahead.y - behind.y, ahead.x - behind.x) * 180) / Math.PI;
      const tilt = Math.max(-9, Math.min(9, rawDeg * 0.6));

      r.envelope.setAttribute(
        'transform',
        `translate(${pt.x.toFixed(2)}, ${pt.y.toFixed(2)}) rotate(${tilt.toFixed(2)})`,
      );
      r.fill.style.strokeDashoffset = ((1 - clamped) * r.len).toFixed(2);
      r.nodeSmtp?.classList.toggle('is-active', clamped >= 0.5);
      r.boxPrimary?.classList.toggle('is-delivered', clamped >= 0.93);
    }
  }

  function readScrollTarget() {
    const rect = track.getBoundingClientRect();
    const scrollable = Math.max(1, track.offsetHeight - window.innerHeight);
    return Math.max(0, Math.min(1, -rect.top / scrollable));
  }

  function tick(ts) {
    const dt = lastFrameTs ? Math.min(0.05, (ts - lastFrameTs) / 1000) : 1 / 60;
    lastFrameTs = ts;
    const alpha = 1 - Math.exp(-11 * dt);
    currentP += (targetP - currentP) * alpha;

    if (Math.abs(targetP - currentP) < 0.00035) {
      currentP = targetP;
      applyVisuals(currentP);
      rafId = 0;
      lastFrameTs = 0;
      return;
    }

    applyVisuals(currentP);
    rafId = requestAnimationFrame(tick);
  }

  function scheduleSmoothUpdate() {
    if (reducedMotion) return;
    targetP = readScrollTarget();
    if (!rafId) {
      lastFrameTs = 0;
      rafId = requestAnimationFrame(tick);
    }
  }

  const stickyEl = track.querySelector('.journey-sticky');

  jumpBtns.forEach((btn, idx) => {
    btn.addEventListener('click', () => {
      const frac = Number(btn.dataset.jump);
      const isStatic = stickyEl && getComputedStyle(stickyEl).position !== 'sticky';
      if (reducedMotion || isStatic) {
        targetP = frac;
        if (reducedMotion) {
          currentP = targetP;
          applyVisuals(currentP);
        } else if (!rafId) {
          lastFrameTs = 0;
          rafId = requestAnimationFrame(tick);
        }
        return;
      }
      const scrollable = Math.max(1, track.offsetHeight - window.innerHeight);
      const top = track.getBoundingClientRect().top + window.scrollY + frac * scrollable;
      window.scrollTo({ top, behavior: 'smooth' });
    });
  });

  if (reducedMotion) {
    currentP = targetP = 0.06;
    applyVisuals(currentP);
  } else {
    window.addEventListener('scroll', scheduleSmoothUpdate, { passive: true });
    window.addEventListener('resize', scheduleSmoothUpdate, { passive: true });
    currentP = targetP = readScrollTarget();
    applyVisuals(currentP);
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
          ? `${p.personalGmailDailyLimit} / 24h cap (risk waiver required)`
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
