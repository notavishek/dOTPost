// Client logic for dOTPost /login and /signup pages.
// Supports Email + Google + GitHub OAuth, password visibility toggle,
// and live password strength + constraints meter on sign up.

const $ = (id) => document.getElementById(id);
const mode = document.body.dataset.authPage || 'login';

const OAUTH_ERROR_MESSAGES = {
  auth_disabled: 'User accounts are disabled on this self-hosted instance (ENABLE_AUTH=false).',
  google_not_configured:
    'Google sign-in is not configured yet. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to your .env or Vercel environment variables.',
  github_not_configured:
    'GitHub sign-in is not configured yet. Add GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET to your .env or Vercel environment variables.',
  oauth_cancelled: 'Sign-in was cancelled before completion. Try again or continue with email.',
  oauth_state_invalid: 'Sign-in session expired or did not match. Please try signing in again.',
  oauth_exchange_failed: 'Could not verify credentials with the OAuth provider. Check your client secret and callback URL.',
  oauth_email_unverified: 'Your OAuth account does not have a verified email address. Verify it first or sign up with email.',
  account_suspended: 'This account is suspended. Contact the instance administrator.',
};

const PASSWORD_RULES = [
  { key: 'length', test: (v) => v.length >= 10 },
  { key: 'upper', test: (v) => /[A-Z]/.test(v) },
  { key: 'lower', test: (v) => /[a-z]/.test(v) },
  { key: 'number', test: (v) => /[0-9]/.test(v) },
  { key: 'symbol', test: (v) => /[^A-Za-z0-9]/.test(v) },
];

const providerState = {
  google: true,
  github: true,
  turnstileEnabled: false,
  turnstileSiteKey: '',
  loaded: false,
};

let turnstileWidgetId = null;
let turnstileToken = '';
let turnstileScriptPromise = null;

function loadTurnstileScript() {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (turnstileScriptPromise) return turnstileScriptPromise;
  turnstileScriptPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async = true;
    script.defer = true;
    script.onload = () => resolve(window.turnstile);
    script.onerror = () => reject(new Error('Failed to load Turnstile script'));
    document.head.appendChild(script);
  });
  return turnstileScriptPromise;
}

async function initTurnstileWidget(siteKey) {
  if ((mode !== 'signup' && mode !== 'login') || !siteKey) return;
  const field = $('turnstileField');
  const target = $('turnstileWidget');
  if (!field || !target) return;
  field.hidden = false;
  try {
    const api = await loadTurnstileScript();
    if (!api || typeof api.render !== 'function') return;
    const isDark = document.documentElement.dataset.theme === 'dark';
    turnstileWidgetId = api.render(target, {
      sitekey: siteKey,
      action: mode === 'signup' ? 'signup' : 'login',
      theme: isDark ? 'dark' : 'light',
      callback: (token) => {
        turnstileToken = token || '';
      },
      'expired-callback': () => {
        turnstileToken = '';
      },
      'error-callback': () => {
        turnstileToken = '';
      },
    });
  } catch {
    showError('Could not load human verification challenge. Refresh the page and try again.');
  }
}

function resetTurnstileWidget() {
  turnstileToken = '';
  if (turnstileWidgetId !== null && window.turnstile && typeof window.turnstile.reset === 'function') {
    window.turnstile.reset(turnstileWidgetId);
  }
}

function showError(msg) {
  const el = $('authError');
  if (!el) return;
  if (!msg) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.textContent = msg;
  el.hidden = false;
}

function showOAuthNotice(msg) {
  const el = $('oauthNotice');
  if (!el) return;
  if (!msg) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.textContent = msg;
  el.hidden = false;
}

// ---------- Password visibility toggles ----------
document.querySelectorAll('.pw-toggle').forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = $(btn.dataset.toggleTarget);
    if (!target) return;
    const showing = target.type === 'text';
    target.type = showing ? 'password' : 'text';
    btn.setAttribute('aria-pressed', String(!showing));
    btn.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
    const useEl = btn.querySelector('use');
    if (useEl) {
      useEl.setAttribute('href', `/icons/sprite.svg#icon-${showing ? 'eye' : 'eye-off'}`);
    }
  });
});

// ---------- Password strength & constraints meter (signup) ----------
function evaluatePassword(value) {
  const results = {};
  let metCount = 0;
  for (const rule of PASSWORD_RULES) {
    const ok = rule.test(value);
    results[rule.key] = ok;
    if (ok) metCount += 1;
  }
  let level = 0;
  let label = 'Enter a password';
  if (value.length > 0) {
    if (metCount <= 2) {
      level = 1;
      label = 'Weak';
    } else if (metCount === 3) {
      level = 2;
      label = 'Fair';
    } else if (metCount === 4) {
      level = 3;
      label = 'Good';
    } else {
      level = 4;
      label = 'Strong';
    }
  }
  return { results, metCount, allMet: metCount === PASSWORD_RULES.length, level, label };
}

function updatePasswordMeter({ forceShow = false } = {}) {
  if (mode !== 'signup') return null;
  const val = $('authPassword')?.value || '';
  const box = $('pwStrengthBox');
  if (box) {
    box.hidden = !forceShow && val.length === 0;
  }
  const evalRes = evaluatePassword(val);

  const bars = $('pwMeterBars');
  const labelEl = $('pwStrengthLabel');
  if (bars) bars.dataset.level = String(evalRes.level);
  if (labelEl) {
    labelEl.dataset.level = String(evalRes.level);
    labelEl.textContent = evalRes.label;
  }

  document.querySelectorAll('.pw-rule').forEach((li) => {
    const key = li.dataset.rule;
    li.classList.toggle('met', Boolean(evalRes.results[key]));
  });

  updatePasswordMatch();
  return evalRes;
}

function updatePasswordMatch() {
  if (mode !== 'signup') return true;
  const pw = $('authPassword')?.value || '';
  const confirm = $('authPasswordConfirm')?.value || '';
  const msgEl = $('pwMatchMsg');
  if (!msgEl) return true;
  if (!confirm) {
    msgEl.textContent = '';
    msgEl.className = 'pw-match-msg';
    return false;
  }
  const matches = pw === confirm;
  msgEl.textContent = matches ? 'Passwords match' : 'Passwords do not match';
  msgEl.className = `pw-match-msg ${matches ? 'ok' : 'err'}`;
  return matches;
}

if (mode === 'signup') {
  $('authPassword')?.addEventListener('input', updatePasswordMeter);
  $('authPasswordConfirm')?.addEventListener('input', updatePasswordMatch);
}

// ---------- OAuth provider availability & click handling ----------
async function loadProviders() {
  try {
    const res = await fetch('/auth/providers');
    if (!res.ok) return;
    const data = await res.json();
    providerState.google = Boolean(data.google);
    providerState.github = Boolean(data.github);
    providerState.turnstileEnabled = Boolean(data.turnstile?.enabled && data.turnstile?.siteKey);
    providerState.turnstileSiteKey = data.turnstile?.siteKey || '';
    providerState.loaded = true;
    if (providerState.turnstileEnabled) {
      initTurnstileWidget(providerState.turnstileSiteKey);
    }
  } catch {
    // Keep default links functional if network check fails
  }
}

document.querySelectorAll('.oauth-btn').forEach((btn) => {
  btn.addEventListener('click', (e) => {
    const provider = btn.dataset.provider;
    if (providerState.loaded && !providerState[provider]) {
      e.preventDefault();
      showError('');
      showOAuthNotice(
        provider === 'google'
          ? OAUTH_ERROR_MESSAGES.google_not_configured
          : OAUTH_ERROR_MESSAGES.github_not_configured,
      );
    }
  });
});

// Show OAuth callback errors cleanly (textContent only) + 6-digit OTP password reset flow
let activeResetEmail = '';
let activeResetChallengeId = '';

function setLoginView(view) {
  if (mode !== 'login') return;
  const isLogin = view === 'login';
  const authForm = $('authForm');
  const reqForm = $('resetRequestForm');
  const confirmForm = $('resetConfirmForm');
  const oauthGroup = $('oauthGroup');
  const authDivider = $('authDivider');
  const titleEl = $('authTitle');
  const subEl = $('authSub');

  if (authForm) authForm.hidden = !isLogin;
  if (reqForm) reqForm.hidden = view !== 'request';
  if (confirmForm) confirmForm.hidden = view !== 'confirm';
  if (oauthGroup) oauthGroup.hidden = !isLogin;
  if (authDivider) authDivider.hidden = !isLogin;
  if (isLogin && providerState.turnstileEnabled && !turnstileToken) {
    resetTurnstileWidget();
  }

  if (titleEl && subEl) {
    if (isLogin) {
      titleEl.textContent = 'Sign in to your account';
      subEl.textContent = 'Access saved sender mailboxes, API keys, and scoped message logs.';
    } else if (view === 'request') {
      titleEl.textContent = 'Reset your password';
      subEl.textContent = 'Enter your account email and we will send a 6-digit verification code.';
    } else {
      titleEl.textContent = 'Enter your 6-digit code';
      subEl.textContent = 'Enter the code from your inbox and choose a strong new password.';
    }
  }
}

function showBanner(id, msg, variant) {
  const el = $(id);
  if (!el) return;
  if (!msg) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.className = `banner ${variant} auth-error-banner`;
  el.textContent = msg;
  el.hidden = false;
}

function updateResetPasswordMeter({ forceShow = false } = {}) {
  const val = $('resetNewPassword')?.value || '';
  const box = $('resetPwStrengthBox');
  if (box) box.hidden = !forceShow && val.length === 0;
  const evalRes = evaluatePassword(val);

  const bars = $('resetPwMeterBars');
  const labelEl = $('resetPwStrengthLabel');
  if (bars) bars.dataset.level = String(evalRes.level);
  if (labelEl) {
    labelEl.dataset.level = String(evalRes.level);
    labelEl.textContent = evalRes.label;
  }
  document.querySelectorAll('[data-reset-rule]').forEach((li) => {
    const key = li.dataset.resetRule;
    li.classList.toggle('met', Boolean(evalRes.results[key]));
  });
  updateResetPasswordMatch();
  return evalRes;
}

function updateResetPasswordMatch() {
  const pw = $('resetNewPassword')?.value || '';
  const confirm = $('resetPasswordConfirm')?.value || '';
  const msgEl = $('resetPwMatchMsg');
  if (!msgEl) return true;
  if (!confirm) {
    msgEl.textContent = '';
    msgEl.className = 'pw-match-msg';
    return false;
  }
  const matches = pw === confirm;
  msgEl.textContent = matches ? 'Passwords match' : 'Passwords do not match';
  msgEl.className = `pw-match-msg ${matches ? 'ok' : 'err'}`;
  return matches;
}

(() => {
  const params = new URLSearchParams(window.location.search);
  const code = params.get('error');
  if (code) {
    showError(OAUTH_ERROR_MESSAGES[code] || 'Could not complete sign-in. Try again or continue with email.');
    params.delete('error');
    const cleanUrl = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}`;
    window.history.replaceState({}, '', cleanUrl);
  }
})();

async function sendPasswordResetCode(email, msgBannerId, submitBtn) {
  if (submitBtn) submitBtn.disabled = true;
  try {
    const res = await fetch('/auth/password-reset/request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showBanner(msgBannerId, data.error || 'Could not request password reset code.', 'err');
      return false;
    }
    activeResetEmail = email;
    activeResetChallengeId = data.challenge_id || '';
    showBanner(
      'resetSentInfo',
      data.message || 'If an account exists for that email, a 6-digit password reset code has been sent.',
      'ok',
    );
    showBanner('resetConfirmMsg', '', 'err');
    setLoginView('confirm');
    $('resetCode')?.focus();
    return true;
  } catch {
    showBanner(msgBannerId, 'Could not reach the dOTPost server.', 'err');
    return false;
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

if (mode === 'login') {
  $('resetNewPassword')?.addEventListener('input', () => updateResetPasswordMeter());
  $('resetPasswordConfirm')?.addEventListener('input', updateResetPasswordMatch);

  $('forgotPasswordBtn')?.addEventListener('click', () => {
    showError('');
    showOAuthNotice('');
    showBanner('authSuccess', '', 'ok');
    showBanner('resetRequestMsg', '', 'ok');
    const prefill = $('authEmail')?.value?.trim();
    if (prefill && $('resetEmail')) $('resetEmail').value = prefill;
    setLoginView('request');
    $('resetEmail')?.focus();
  });

  $('backToLoginFromReq')?.addEventListener('click', () => setLoginView('login'));
  $('backToLoginFromConfirm')?.addEventListener('click', () => {
    activeResetChallengeId = '';
    setLoginView('login');
  });

  $('resetRequestForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = $('resetEmail')?.value?.trim() || '';
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      showBanner('resetRequestMsg', 'Enter a valid email address.', 'err');
      return;
    }
    showBanner('resetRequestMsg', '', 'ok');
    await sendPasswordResetCode(email, 'resetRequestMsg', $('resetRequestSubmit'));
  });

  $('resendResetCodeBtn')?.addEventListener('click', async () => {
    if (!activeResetEmail) {
      setLoginView('request');
      return;
    }
    await sendPasswordResetCode(activeResetEmail, 'resetConfirmMsg', $('resendResetCodeBtn'));
  });

  $('resetConfirmForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    showBanner('resetConfirmMsg', '', 'err');
    const code = ($('resetCode')?.value || '').replace(/\D/g, '').trim();
    const password = $('resetNewPassword')?.value || '';
    const confirm = $('resetPasswordConfirm')?.value || '';

    if (!/^\d{6}$/.test(code)) {
      showBanner('resetConfirmMsg', 'Enter the 6-digit code from your inbox.', 'err');
      $('resetCode')?.focus();
      return;
    }
    const evalRes = updateResetPasswordMeter({ forceShow: true });
    if (!evalRes.allMet) {
      showBanner('resetConfirmMsg', 'Your new password must meet all 5 requirements listed above.', 'err');
      $('resetNewPassword')?.focus();
      return;
    }
    if (password !== confirm) {
      updateResetPasswordMatch();
      showBanner('resetConfirmMsg', 'Passwords do not match. Re-enter your confirmation password.', 'err');
      $('resetPasswordConfirm')?.focus();
      return;
    }

    const btn = $('resetConfirmSubmit');
    btn.disabled = true;
    try {
      const res = await fetch('/auth/password-reset/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: activeResetEmail,
          code,
          challenge_id: activeResetChallengeId,
          password,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showBanner('resetConfirmMsg', data.error || 'Invalid or expired password reset code.', 'err');
        return;
      }
      activeResetEmail = '';
      activeResetChallengeId = '';
      if ($('resetCode')) $('resetCode').value = '';
      if ($('resetNewPassword')) $('resetNewPassword').value = '';
      if ($('resetPasswordConfirm')) $('resetPasswordConfirm').value = '';
      updateResetPasswordMeter();
      setLoginView('login');
      showBanner('authSuccess', data.message || 'Password updated. Sign in with your new password.', 'ok');
    } catch {
      showBanner('resetConfirmMsg', 'Could not reach the dOTPost server.', 'err');
    } finally {
      btn.disabled = false;
    }
  });
}

loadProviders();

// ---------- Email + Password submit ----------
$('authForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  showError('');
  showOAuthNotice('');

  const email = $('authEmail').value.trim();
  const password = $('authPassword').value;

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    showError('Enter a valid email address.');
    $('authEmail').focus();
    return;
  }

  if (mode === 'signup') {
    const evalRes = updatePasswordMeter({ forceShow: true });
    if (!evalRes.allMet) {
      showError('Your password must meet all 5 requirements listed above.');
      $('authPassword').focus();
      return;
    }
    const confirm = $('authPasswordConfirm')?.value || '';
    if (password !== confirm) {
      updatePasswordMatch();
      showError('Passwords do not match. Re-enter your confirmation password.');
      $('authPasswordConfirm').focus();
      return;
    }
  } else if (!password) {
    showError('Enter your password.');
    $('authPassword').focus();
    return;
  }

  if (providerState.turnstileEnabled && !turnstileToken) {
    showError('Please complete the human verification challenge.');
    return;
  }

  const btn = $('authSubmit');
  btn.disabled = true;
  const originalLabel = btn.textContent;
  btn.textContent = mode === 'signup' ? 'Creating account…' : 'Signing in…';

  try {
    const endpoint = mode === 'signup' ? '/auth/signup' : '/auth/login';
    const payload = { email, password };
    if (providerState.turnstileEnabled) {
      payload['cf-turnstile-response'] = turnstileToken;
    }
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (providerState.turnstileEnabled) resetTurnstileWidget();
      showError(
        res.status === 429
          ? 'Too many attempts. Wait 15 minutes and try again.'
          : data.error || 'Could not complete authentication. Check your email and password and try again.',
      );
      return;
    }
    window.location.href = '/dashboard';
  } catch {
    if (providerState.turnstileEnabled) resetTurnstileWidget();
    showError('Could not reach the dOTPost server. Check that it is running and try again.');
  } finally {
    btn.disabled = false;
    btn.textContent = originalLabel;
  }
});
