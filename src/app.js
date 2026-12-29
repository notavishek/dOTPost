import crypto from 'node:crypto';
import { promises as dns } from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import nodemailer from 'nodemailer';
import { waitUntil as vercelWaitUntil } from '@vercel/functions';
import {
  APP_NAME_RE,
  DEFAULT_CUSTOM_HTML,
  DEFAULT_TEMPLATE,
  TEMPLATE_LIST,
  renderEmail,
  validateTemplate,
} from './email-template.js';
import { createMemoryStore } from './store.js';
import {
  REFRESH_COOKIE_NAME,
  buildAuthCookies,
  clearAuthCookies,
  createAuthService,
  generateApiKey,
  hashPassword,
  readCookie,
  sha256Buf,
  sha256Hex,
  validatePasswordStrength,
  verifyPassword,
} from './auth.js';
import {
  RECOMMENDED_DNS_RECORDS,
  evaluateSenderHealth,
  extractDomain,
  isPersonalGmail,
  scoreTemplate,
  validateDnsRecords,
} from './deliverability.js';

export { isPersonalGmail };
export const OTP_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const MAX_ATTEMPTS = 5; // max verification attempts per challenge
export const DEFAULT_LOCKOUT = { windowMs: 24 * 60 * 60 * 1000, maxFailures: 15 };
export const DEFAULT_PERSONAL_GMAIL_DAILY_LIMIT = 25;
export const DEFAULT_RECIPIENT_SEND_LIMIT = { windowMs: 15 * 60 * 1000, limit: 10 };
export const DEFAULT_GLOBAL_DAILY_LIMIT = { windowMs: 24 * 60 * 60 * 1000, limit: 1000 };
export const DEFAULT_PREVIEW_LIMIT = { windowMs: 15 * 60 * 1000, limit: 60 };
export const DEFAULT_DELIVERABILITY_LIMIT = { windowMs: 15 * 60 * 1000, limit: 30 };
export const DEFAULT_ACCOUNT_QUOTAS = {
  newDailyLimit: 100,
  establishedDailyLimit: 500,
  establishedAfterDays: 7,
  newHourlyLimit: 20,
  establishedHourlyLimit: 100,
  maxSenders: 3,
  maxApiKeys: 5,
};

/**
 * Normalizes email addresses for rate-limit & lockout keys ONLY (never for SMTP delivery):
 * - Lowercases all addresses.
 * - For gmail.com / googlemail.com: strips dots and +suffix from the local part and unifies domain.
 */
export function normalizeEmailForLimit(address) {
  const trimmed = String(address || '').trim().toLowerCase();
  const at = trimmed.lastIndexOf('@');
  if (at <= 0) return trimmed;
  let local = trimmed.slice(0, at);
  let domain = trimmed.slice(at + 1);
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    const plus = local.indexOf('+');
    if (plus !== -1) local = local.slice(0, plus);
    local = local.replace(/\./g, '');
    domain = 'gmail.com';
  }
  return `${local}@${domain}`;
}

const LOCKOUT_ERROR = 'Too many failed attempts for this email. Try again later.';
const GENERIC_VERIFY_ERROR = 'Invalid or expired OTP';
const GENERIC_RESET_CODE_ERROR = 'Invalid or expired password reset code';
const PASSWORD_RESET_REQUEST_MSG =
  'If an account exists for that email, a 6-digit password reset code has been sent.';
const SAMPLE_CODE = '482917';
const DASHBOARD_COOKIE = 'otp_dash';
const DASHBOARD_SESSION_MS = 24 * 60 * 60 * 1000;
const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

// 1x1 transparent GIF (43 bytes) — only used when TRACK_OPENS=true is explicitly set.
const TRANSPARENT_GIF = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64',
);

const readPublicFile = (name) => {
  try {
    return fs.readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');
  } catch {
    return null;
  }
};
const INDEX_HTML = readPublicFile('index.html');
const STUDIO_HTML = readPublicFile('studio.html');
const DASHBOARD_HTML = readPublicFile('dashboard.html');
const KEYS_HTML = readPublicFile('keys.html');
const LOGIN_HTML = readPublicFile('login.html');
const SIGNUP_HTML = readPublicFile('signup.html');

// Deliberately conservative: rejects whitespace, quotes, angle brackets and
// separators so the address can never inject extra headers or recipients.
const EMAIL_RE = /^[^\s@<>"'(),;:\\]+@[^\s@<>"'(),;:\\]+\.[^\s@<>"'(),;:\\]+$/;
const CODE_RE = /^\d{6}$/;
const CHALLENGE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const PURPOSE_RE = /^[a-z0-9_.-]{1,40}$/;
const APP_PASSWORD_RE = /^[a-zA-Z]{16}$/;
const TAG_RE = /^[A-Za-z0-9 _.-]{1,30}$/;
const KEY_NAME_RE = /^[A-Za-z0-9 _.-]{1,50}$/;
const LOG_ID_RE = /^[0-9a-f]{24}$/;
const PROXY_UA_RE = /GoogleImageProxy|YahooMailProxy|AppleMail|MailProxy|Outlook|Barracuda|Proofpoint/i;

const isSmtpAuthError = (err) =>
  /535|Username and Password not accepted|BadCredentials/i.test(err?.message ?? '');

function parseTags(rawTags) {
  if (rawTags === undefined) return { tags: [] };
  if (!Array.isArray(rawTags)) return { error: 'tags must be an array of up to 5 short strings' };
  if (rawTags.length > 5) return { error: 'Use at most 5 tags per email' };
  const tags = [];
  for (const item of rawTags) {
    if (typeof item !== 'string' || !TAG_RE.test(item.trim())) {
      return { error: 'Each tag must be 1–30 characters: letters, digits, spaces, "_", "." or "-"' };
    }
    tags.push(item.trim());
  }
  return { tags };
}

function parseSendTarget(
  body,
  baseTemplate,
  { allowMissingPass = false, allowCustomHtmlLinks = false, allowTextUrls = false } = {},
) {
  const email = typeof body.email === 'string' ? body.email.trim() : '';
  const smtpUser = typeof body.smtp_user === 'string' ? body.smtp_user.trim() : '';
  const smtpPass = typeof body.smtp_pass === 'string' ? body.smtp_pass.replace(/\s+/g, '') : '';
  const appName = body.app_name === undefined ? undefined : body.app_name;

  if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
    return { error: 'A valid recipient email is required' };
  }
  if (!smtpUser || smtpUser.length > 254 || !EMAIL_RE.test(smtpUser)) {
    return { error: 'A valid smtp_user (your Google Workspace / Gmail address) is required' };
  }
  if (!smtpPass) {
    if (!allowMissingPass) {
      return { error: 'smtp_pass (your Google App Password) is required' };
    }
  } else if (!APP_PASSWORD_RE.test(smtpPass)) {
    return {
      error:
        "smtp_pass must be a 16-letter Google App Password (spaces are fine). Your normal Gmail password won't work.",
    };
  }
  if (appName !== undefined) {
    if (typeof appName !== 'string' || !APP_NAME_RE.test(appName)) {
      return {
        error: 'app_name must be 1-50 characters: letters, digits, spaces, "_", "." or "-"',
      };
    }
  }

  const parsedTags = parseTags(body.tags);
  if (parsedTags.error) return { error: parsedTags.error };

  const rawPurpose = body.purpose === undefined ? 'login' : body.purpose;
  if (typeof rawPurpose !== 'string' || !PURPOSE_RE.test(rawPurpose.trim())) {
    return { error: 'purpose must be 1–40 lowercase letters, digits, "_", "." or "-"' };
  }
  const purpose = rawPurpose.trim();

  const resolvedAppName = appName || 'OTP Service';
  const mergedTemplate = {
    ...baseTemplate,
    appName: resolvedAppName,
    ...(body.subject !== undefined ? { subject: body.subject } : {}),
    ...(body.message !== undefined ? { message: body.message } : {}),
    ...(body.footer !== undefined ? { footer: body.footer } : {}),
    ...(body.template_id !== undefined ? { templateId: body.template_id } : {}),
    ...(body.custom_html !== undefined ? { customHtml: body.custom_html } : {}),
  };
  const allowedHost = extractDomain(smtpUser) || '';
  const checked = validateTemplate(mergedTemplate, {
    allowLinks: allowCustomHtmlLinks,
    allowTextUrls,
    allowedHost,
  });
  if (checked.errors) {
    const [field, msg] = Object.entries(checked.errors)[0];
    return { error: `${field}: ${msg}`, errors: checked.errors };
  }

  // Normalize addresses for limit/lockout keys only; SMTP delivery still uses original email/smtpUser.
  const normSender = normalizeEmailForLimit(smtpUser);
  const normRecipient = normalizeEmailForLimit(email);
  const key = `${normSender}:${normRecipient}`;
  return {
    email,
    smtpUser,
    smtpPass,
    normSender,
    normRecipient,
    allowedHost,
    appName: checked.template.appName,
    emailTemplate: checked.template,
    purpose,
    tags: parsedTags.tags,
    trackOpens: body.track_opens !== false,
    key,
  };
}

/**
 * Public (unauthenticated) access to self-hosted dashboard logs is OFF by default.
 * It requires explicit ALLOW_PUBLIC_DASHBOARD=true outside Vercel and NODE_ENV=production,
 * and only when DASHBOARD_PASSWORD is not set.
 */
export function resolveDashboardPublic(env = process.env) {
  if (env.VERCEL || env.NODE_ENV === 'production') return false;
  if (env.DASHBOARD_PASSWORD && env.DASHBOARD_PASSWORD.trim()) return false;
  return env.ALLOW_PUBLIC_DASHBOARD === 'true';
}

/**
 * Validates required production/serverless environment variables and throws (fails cold) if missing.
 * - On Vercel OR NODE_ENV=production: requires OTP_SECRET (32+ chars), DASHBOARD_PASSWORD,
 *   and (unless ENABLE_AUTH=false) JWT_SECRET (32+ chars) and ENCRYPTION_KEY (32+ chars).
 * - On Vercel: also requires Upstash Redis (UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN).
 */
export function assertProductionEnv(env = process.env) {
  const isVercel = Boolean(env.VERCEL);
  const isProd = isVercel || env.NODE_ENV === 'production';
  if (!isProd) return;

  const missing = [];
  if (!env.OTP_SECRET || env.OTP_SECRET.trim().length < 32) {
    missing.push('OTP_SECRET (min 32 chars, e.g. `openssl rand -hex 32`)');
  }
  if (!env.DASHBOARD_PASSWORD || !env.DASHBOARD_PASSWORD.trim()) {
    missing.push('DASHBOARD_PASSWORD');
  }
  if (env.ENABLE_AUTH !== 'false') {
    if (!env.JWT_SECRET || env.JWT_SECRET.trim().length < 32) {
      missing.push('JWT_SECRET (min 32 chars, e.g. `openssl rand -hex 32`)');
    }
    if (!env.ENCRYPTION_KEY || env.ENCRYPTION_KEY.trim().length < 32) {
      missing.push('ENCRYPTION_KEY (min 32 chars, e.g. `openssl rand -hex 32`)');
    }
  }
  if (isVercel) {
    if (!env.UPSTASH_REDIS_REST_URL || !env.UPSTASH_REDIS_REST_URL.trim()) {
      missing.push('UPSTASH_REDIS_REST_URL');
    }
    if (!env.UPSTASH_REDIS_REST_TOKEN || !env.UPSTASH_REDIS_REST_TOKEN.trim()) {
      missing.push('UPSTASH_REDIS_REST_TOKEN');
    }
  }
  if (missing.length > 0) {
    const envLabel = isVercel ? 'Vercel' : 'production (NODE_ENV=production)';
    throw new Error(
      `Refusing to start in ${envLabel}: missing required environment variable(s): ${missing.join(', ')}`,
    );
  }
}

/**
 * Builds the dual-track Express app:
 * - Track A (Open-source self-hosted): zero user accounts required, optional DASHBOARD_PASSWORD
 * - Track B (Vercel SaaS): Argon2id + HS256 JWT + rotating refresh sessions, per-user sender configs,
 *   per-user API keys, and user-scoped dashboards
 *
 * @param {object} [options]
 */
export function createApp({
  template = DEFAULT_TEMPLATE,
  now = Date.now,
  store = createMemoryStore({ now }),
  otpSecret,
  jwtSecret,
  encryptionKey,
  enableAuth = true,
  requireApiKey = false,
  staticApiKey = '',
  requireVerifiedAccount = false,
  accountQuotas = DEFAULT_ACCOUNT_QUOTAS,
  allowCustomHtmlLinks = false,
  allowTextUrls = false,
  blockedSenders = [],
  accountAutoSuspendFailRate = 0,
  accountAutoSuspendMinSamples = 10,
  dashboardPassword = '',
  dashboardPublic = false,
  requireBusinessGmail = false,
  personalGmailDailyLimit = DEFAULT_PERSONAL_GMAIL_DAILY_LIMIT,
  trackOpens = false, // Primary-inbox default: no open-tracking pixel unless explicitly enabled
  senderFailRateThreshold = 0, // e.g. 0.5 pauses sender when >=50% fail over minSamples
  senderFailMinSamples = 10,
  requireEmailVerificationForSenders = false,
  systemSmtp = null, // Optional { user, pass } used to dogfood OTP signup verification
  baseUrl = '',
  oauth = {}, // Optional { googleClientId, googleClientSecret, githubClientId, githubClientSecret }
  oauthFetch = globalThis.fetch,
  turnstile = {}, // Optional { siteKey, secretKey, hostnames }
  turnstileFetch = globalThis.fetch,
  sendLimit = { windowMs: 15 * 60 * 1000, limit: 5 },
  recipientSendLimit = DEFAULT_RECIPIENT_SEND_LIMIT,
  globalDailyLimit = DEFAULT_GLOBAL_DAILY_LIMIT,
  globalLimit = { windowMs: 15 * 60 * 1000, limit: 100 },
  authLimit = { windowMs: 15 * 60 * 1000, limit: 15 },
  dashboardLoginLimit = { windowMs: 15 * 60 * 1000, limit: 15 },
  previewLimit = DEFAULT_PREVIEW_LIMIT,
  deliverabilityLimit = DEFAULT_DELIVERABILITY_LIMIT,
  lockout = DEFAULT_LOCKOUT,
  createTransport = nodemailer.createTransport,
  waitUntil = vercelWaitUntil,
  resolveTxt,
  trustProxy = 1,
} = {}) {
  const hmacKey = otpSecret ? sha256Buf(otpSecret) : crypto.randomBytes(32);
  const resolvedJwtSecret = jwtSecret || otpSecret || hmacKey.toString('hex');
  const resolvedEncryptionKey = encryptionKey || `enc:${resolvedJwtSecret}`;
  const authService = createAuthService({
    store,
    jwtSecret: resolvedJwtSecret,
    encryptionKey: resolvedEncryptionKey,
    now,
  });

  const mergedQuotas = { ...DEFAULT_ACCOUNT_QUOTAS, ...(accountQuotas || {}) };
  const staticApiKeyDigest = staticApiKey ? sha256Buf(staticApiKey) : null;
  const normalizedBlockedSenders = (Array.isArray(blockedSenders) ? blockedSenders : [])
    .map((s) => String(s || '').trim().toLowerCase())
    .filter(Boolean);

  const isSenderBlocked = (senderEmail) => {
    if (normalizedBlockedSenders.length === 0) return false;
    const norm = normalizeEmailForLimit(senderEmail);
    const domain = norm.split('@')[1] || '';
    return normalizedBlockedSenders.some((entry) =>
      entry.startsWith('@') ? `@${domain}` === entry : normalizeEmailForLimit(entry) === norm,
    );
  };

  const domainVerificationRecord = (userId, domain) => {
    const token = crypto
      .createHmac('sha256', hmacKey)
      .update(`domain-verify:${userId}:${domain.toLowerCase()}`)
      .digest('hex')
      .slice(0, 24);
    return {
      host: `_otp-verify.${domain.toLowerCase()}`,
      value: `otp-verify=${token}`,
    };
  };

  const matchesStaticApiKey = (req) => {
    if (!staticApiKeyDigest) return false;
    const headerKey = (req.get('x-api-key') || '').trim();
    const authHeader = (req.get('authorization') || '').trim();
    const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    const candidate = headerKey || bearer;
    if (!candidate) return false;
    return crypto.timingSafeEqual(sha256Buf(candidate), staticApiKeyDigest);
  };

  const requireAdminAuth = async (req, res, next) => {
    if (!dashboardPassDigest) {
      return res.status(503).json({ error: 'Admin password is not configured.' });
    }
    if (isAdminDashboardAuthed(req)) {
      return next();
    }
    const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
    const rl = await store.checkRateLimit(`rl:admin:ip:${ip}`, dashboardLoginLimit);
    if (!rl.allowed) {
      if (rl.retryAfterSec) res.set('Retry-After', String(rl.retryAfterSec));
      return res.status(429).json({ error: 'Too many admin authentication attempts. Try again later.' });
    }
    const headerPass = (req.get('x-admin-password') || '').trim();
    const headerOk =
      Boolean(headerPass) && crypto.timingSafeEqual(sha256Buf(headerPass), dashboardPassDigest);
    if (!headerOk) {
      return res.status(401).json({ error: 'Admin authentication required' });
    }
    next();
  };

  const OAUTH_STATE_COOKIE = 'otp_oauth_state';
  const googleClientId = String(oauth?.googleClientId || '').trim();
  const googleClientSecret = String(oauth?.googleClientSecret || '').trim();
  const githubClientId = String(oauth?.githubClientId || '').trim();
  const githubClientSecret = String(oauth?.githubClientSecret || '').trim();
  const googleOAuthEnabled = Boolean(enableAuth && googleClientId && googleClientSecret);
  const githubOAuthEnabled = Boolean(enableAuth && githubClientId && githubClientSecret);

  let configuredBaseUrl = '';
  if (typeof baseUrl === 'string' && baseUrl.trim()) {
    try {
      const parsed = new URL(baseUrl.trim());
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        configuredBaseUrl = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
      }
    } catch {
      configuredBaseUrl = '';
    }
  }

  const turnstileSiteKey = String(turnstile?.siteKey || '').trim();
  const turnstileSecretKey = String(turnstile?.secretKey || '').trim();
  const turnstileEnabled = Boolean(enableAuth && turnstileSiteKey && turnstileSecretKey);
  const rawTurnstileHosts = Array.isArray(turnstile?.hostnames)
    ? turnstile.hostnames
    : String(turnstile?.hostnames || '').split(',');
  const turnstileHostnames = new Set(
    rawTurnstileHosts.map((h) => String(h || '').trim().toLowerCase()).filter(Boolean),
  );
  if (turnstileHostnames.size === 0 && baseUrl) {
    try {
      const baseHost = new URL(baseUrl).hostname.toLowerCase();
      if (baseHost) turnstileHostnames.add(baseHost);
    } catch {
      // ignore invalid baseUrl
    }
  }

  const verifyTurnstileToken = async (req, token, expectedAction) => {
    if (typeof token !== 'string' || token.length === 0 || token.length > 2048) {
      return { ok: false, missing: true };
    }
    const clientIp = String(req.ip || req.socket?.remoteAddress || '').trim();
    const form = new URLSearchParams({
      secret: turnstileSecretKey,
      response: token,
    });
    if (clientIp) form.set('remoteip', clientIp);

    let data;
    try {
      const r = await turnstileFetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        signal: AbortSignal.timeout(10_000),
        body: form.toString(),
      });
      if (!r.ok) return { ok: false };
      data = await r.json();
    } catch {
      return { ok: false };
    }

    if (!data || data.success !== true) return { ok: false };
    if (expectedAction && data.action !== expectedAction) return { ok: false };
    if (
      turnstileHostnames.size > 0 &&
      !turnstileHostnames.has(String(data.hostname || '').toLowerCase())
    ) {
      return { ok: false };
    }
    return { ok: true };
  };

  const resolveBaseUrl = (req) => {
    if (baseUrl) return String(baseUrl).replace(/\/+$/, '');
    const proto = req.get('x-forwarded-proto')?.split(',')[0]?.trim() || req.protocol || 'http';
    const host = req.get('x-forwarded-host')?.split(',')[0]?.trim() || req.get('host') || 'localhost:3000';
    return `${proto}://${host}`.replace(/\/+$/, '');
  };

  const signOAuthStateCookie = (payload) => {
    const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.createHmac('sha256', hmacKey).update(`oauth:${encoded}`).digest('base64url');
    return `${encoded}.${sig}`;
  };

  const verifyOAuthStateCookie = (raw) => {
    if (!raw || typeof raw !== 'string') return null;
    const dot = raw.indexOf('.');
    if (dot <= 0) return null;
    const encoded = raw.slice(0, dot);
    const sig = raw.slice(dot + 1);
    const expected = crypto.createHmac('sha256', hmacKey).update(`oauth:${encoded}`).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
      if (typeof parsed.exp !== 'number' || now() >= parsed.exp) return null;
      return parsed;
    } catch {
      return null;
    }
  };

  const buildOAuthStateCookie = (req, value, maxAgeSec) => {
    const secure = req.secure || req.get('x-forwarded-proto') === 'https' ? '; Secure' : '';
    return `${OAUTH_STATE_COOKIE}=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/auth; Max-Age=${maxAgeSec}${secure}`;
  };

  const completeOAuthLogin = async (req, res, { provider, email }) => {
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized || normalized.length > 254 || !EMAIL_RE.test(normalized)) {
      return res.redirect('/login?error=oauth_email_unverified');
    }

    let user = await store.getUserByEmail(normalized);
    if (user) {
      if (user.status === 'suspended') {
        await writeAudit(req, 'auth.login_blocked_suspended', user.id, { provider });
        return res.redirect('/login?error=account_suspended');
      }
      if (!user.emailVerified) {
        // Pre-registration takeover protection: completely wipe the unverified account
        // (password, sessions, pre-issued access JWTs via new user ID, API keys, and senders)
        // before creating a clean verified OAuth account.
        const replacedUserId = user.id;
        await store.deleteUser(replacedUserId);
        await writeAudit(req, 'auth.oauth_replaced_unverified', null, {
          email: normalized,
          provider,
          replacedUserId,
        });
        user = null;
      }
    }
    if (!user) {
      const createdAt = now();
      // Unusable random secret so password login cannot be guessed for OAuth-created users.
      const randomSecret = crypto.randomBytes(48).toString('base64url');
      const passwordHash = await hashPassword(randomSecret);
      try {
        user = await store.createUser({
          id: crypto.randomUUID(),
          email: normalized,
          passwordHash,
          emailVerified: true,
          createdAt,
          updatedAt: createdAt,
        });
      } catch (err) {
        if (err.code === 'DUPLICATE_EMAIL') {
          user = await store.getUserByEmail(normalized);
          // Registered again in the meantime: never sign in to an unverified account.
          if (!user?.emailVerified) return res.redirect('/login?error=oauth_exchange_failed');
        } else {
          throw err;
        }
      }
    }

    const { accessToken, refreshToken } = await authService.createSession(user);
    res.setHeader('Set-Cookie', [
      buildOAuthStateCookie(req, '', 0),
      ...buildAuthCookies(req, { accessToken, refreshToken }),
    ]);
    await writeAudit(req, `auth.oauth_${provider}`, user.id, { email: user.email, provider });
    return res.redirect('/dashboard');
  };

  const dashboardPassDigest = dashboardPassword ? sha256Buf(dashboardPassword) : null;
  const adminDashboardEnabled = Boolean(dashboardPassDigest || dashboardPublic);
  const adminDashboardRequiresAuth = Boolean(dashboardPassDigest);

  const hashOtp = (key, code) =>
    crypto.createHmac('sha256', hmacKey).update(`${key}:${code}`).digest();

  const hashChallengeOtp = ({ challengeId, smtpUser, email, purpose, tenantId, code }) =>
    crypto
      .createHmac('sha256', hmacKey)
      .update(
        JSON.stringify([
          'otp-v2',
          challengeId,
          smtpUser.toLowerCase(),
          email.toLowerCase(),
          purpose,
          tenantId || '',
          code,
        ]),
      )
      .digest('hex');

  const signDashboardToken = (exp) => {
    const payload = Buffer.from(JSON.stringify({ exp })).toString('base64url');
    const sig = crypto.createHmac('sha256', hmacKey).update(`dash:${payload}`).digest('base64url');
    return `${payload}.${sig}`;
  };

  const verifyDashboardToken = (token) => {
    if (!token || typeof token !== 'string') return false;
    const dot = token.indexOf('.');
    if (dot <= 0) return false;
    const payload = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expected = crypto.createHmac('sha256', hmacKey).update(`dash:${payload}`).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
    try {
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      return typeof parsed.exp === 'number' && now() < parsed.exp;
    } catch {
      return false;
    }
  };

  const isAdminDashboardAuthed = (req) => {
    if (!adminDashboardEnabled) return false;
    if (!adminDashboardRequiresAuth) return true;
    return verifyDashboardToken(readCookie(req, DASHBOARD_COOKIE));
  };

  const lockedUntil = async (key) => {
    const record = await store.getFailure(key);
    if (!record) return 0;
    return record.count >= lockout.maxFailures ? record.resetAt : 0;
  };

  const sendLocked = (res, until, body) => {
    res.set('Retry-After', String(Math.max(1, Math.ceil((until - now()) / 1000))));
    return res.status(429).json(body);
  };

  const writeAudit = async (req, action, userId = null, metadata = {}) => {
    if (typeof store.addAuditLog !== 'function') return;
    await store
      .addAuditLog({
        id: crypto.randomUUID(),
        userId,
        action,
        ip: req.ip || null,
        metadata,
        createdAt: now(),
      })
      .catch(() => {});
  };

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', trustProxy);
  app.use(express.json({ limit: '30kb' }));

  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    next();
  });

  const uiHeaders = (req, res, next) => {
    const csp = turnstileEnabled
      ? "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; " +
        "img-src 'self' data:; frame-src https://challenges.cloudflare.com; connect-src 'self' https://challenges.cloudflare.com; " +
        "frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
      : "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
        "frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
    res.set({
      'Content-Security-Policy': csp,
    });
    next();
  };

  const noStore = (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  };

  const requireJsonPost = (req, res, next) => {
    if (req.method === 'POST' && !req.is('application/json')) {
      return res.status(415).json({ error: 'Content-Type must be application/json' });
    }
    next();
  };

  const makeSharedIpLimiter = (prefix, opts, message) => async (req, res, next) => {
    if (!opts || !(opts.limit > 0)) return next();
    const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
    const result = await store.checkRateLimit(`${prefix}:${ip}`, opts);
    if (!result.allowed) {
      if (result.retryAfterSec) res.set('Retry-After', String(result.retryAfterSec));
      return res.status(429).json({ error: message });
    }
    next();
  };

  const globalLimiter = makeSharedIpLimiter(
    'rl:otp:ip',
    globalLimit,
    'Too many requests from this IP. Try again later.',
  );

  const authIpLimiter = makeSharedIpLimiter(
    'rl:auth:ip',
    authLimit,
    'Too many authentication attempts. Try again later.',
  );

  const dashboardLoginLimiter = makeSharedIpLimiter(
    'rl:dash:ip',
    dashboardLoginLimit,
    'Too many dashboard login attempts. Try again later.',
  );

  const previewLimiter = makeSharedIpLimiter(
    'rl:preview:ip',
    previewLimit,
    'Too many preview requests from this IP. Try again later.',
  );

  const deliverabilityLimiter = makeSharedIpLimiter(
    'rl:deliverability:ip',
    deliverabilityLimit,
    'Too many deliverability check requests from this IP. Try again later.',
  );

  const checkEmailAuthLimit = async (req, res, email) => {
    if (typeof store.checkAuthLimit !== 'function') return true;
    const result = await store.checkAuthLimit(`email:${email.toLowerCase()}`, authLimit);
    if (!result.allowed) {
      if (result.retryAfterSec) res.set('Retry-After', String(result.retryAfterSec));
      res.status(429).json({ error: 'Too many authentication attempts for this email. Try again later.' });
      return false;
    }
    return true;
  };

  const requireAuthEnabled = (req, res, next) => {
    if (!enableAuth) {
      return res.status(404).json({ error: 'User accounts are disabled on this self-hosted instance' });
    }
    next();
  };

  // Limits shared between accounts must only count mail that was actually sent. Otherwise
  // requests with a wrong password or rejected policy use up another account's allowance.
  // Releases are awaited before responding so serverless hosts cannot freeze the function first.
  const holdLimit = (req, bucketKey) => (req.heldLimits ??= []).push(bucketKey);
  const releaseHeldLimits = async (req) => {
    for (const bucketKey of req.heldLimits?.splice(0) ?? []) {
      if (typeof store.releaseRateLimit === 'function') {
        await store.releaseRateLimit(bucketKey).catch((err) => {
          console.error(`Rate limit release failed: ${err.message}`);
        });
      }
    }
  };

  const enforceGmailPolicy = async (req, res, next) => {
    const { smtpUser } = req.target;
    if (!isPersonalGmail(smtpUser)) return next();

    if (requireBusinessGmail) {
      await releaseHeldLimits(req);
      return res.status(400).json({
        error:
          'Personal @gmail.com addresses are disabled on this server. Use a Google Workspace (business domain) Gmail account.',
        code: 'BUSINESS_GMAIL_REQUIRED',
      });
    }

    if (personalGmailDailyLimit > 0) {
      const gmailKey = req.user?.id ? `${req.user.id}:${req.target.normSender}` : req.target.normSender;
      const daily = await store.checkPersonalDailyLimit(gmailKey, {
        windowMs: 24 * 60 * 60 * 1000,
        limit: personalGmailDailyLimit,
      });
      if (!daily.allowed) {
        if (daily.retryAfterSec) res.set('Retry-After', String(daily.retryAfterSec));
        await releaseHeldLimits(req);
        return res.status(429).json({
          error: `Personal @gmail.com daily safety limit reached (${personalGmailDailyLimit}/24h). Google can still throttle, lock (550 5.4.5), or flag consumer Gmail accounts below this cap due to burst speed, cloud IPs, or bounces. Use Google Workspace for production.`,
          code: 'PERSONAL_GMAIL_LIMIT',
        });
      }
      holdLimit(req, `rl:gmail:${gmailKey.toLowerCase()}`);
    }

    res.set('X-OTP-Sender-Advisory', 'personal-gmail-use-google-workspace-for-production');
    next();
  };

  const enforceSenderHealth = async (req, res, next) => {
    if (!senderFailRateThreshold || senderFailRateThreshold <= 0) return next();
    if (typeof store.getSenderStats !== 'function') return next();
    const stats = await store.getSenderStats(req.target.smtpUser, {
      userId: req.user?.id || null,
    });
    const health = evaluateSenderHealth(stats, {
      failRateThreshold: senderFailRateThreshold,
      minSamples: senderFailMinSamples,
    });
    if (health.paused) {
      await releaseHeldLimits(req);
      return res.status(429).json({
        error: `Sender ${req.target.smtpUser} is temporarily paused due to high delivery failure rate (${Math.round(health.failRate * 100)}%). Verify SMTP credentials and domain DNS (SPF/DKIM/DMARC).`,
        code: 'SENDER_PAUSED',
      });
    }
    next();
  };

  const scopedTargetKey = (req, baseKey) => (req.user?.id ? `${req.user.id}:${baseKey}` : baseKey);

  const sendLimiter = async (req, res, next) => {
    const result = await store.checkSendLimit(scopedTargetKey(req, req.target.key), sendLimit);
    if (!result.allowed) {
      if (result.retryAfterSec) res.set('Retry-After', String(result.retryAfterSec));
      return res.status(429).json({
        error: 'Too many OTP requests for this email. Try again later.',
      });
    }
    next();
  };

  // Cross-sender per-recipient send limit (blocks mail bombing across multiple sender accounts).
  // Held atomically before SMTP and released if rejected or SMTP fails so bad requests cannot DoS another user.
  const recipientSendLimiter = async (req, res, next) => {
    if (!recipientSendLimit || !(recipientSendLimit.limit > 0)) return next();
    const bucket = `rl:rcpt:${req.target.normRecipient}`;
    const result = await store.checkRateLimit(bucket, recipientSendLimit);
    if (!result.allowed) {
      if (result.retryAfterSec) res.set('Retry-After', String(result.retryAfterSec));
      return res.status(429).json({
        error: 'Too many OTP requests for this email. Try again later.',
      });
    }
    holdLimit(req, bucket);
    next();
  };

  // Global daily send cap across all senders and recipients.
  // Held atomically before SMTP and released on failure/rejection so wrong-password probes cannot exhaust it.
  const globalDailyLimiter = async (req, res, next) => {
    if (!globalDailyLimit || !(globalDailyLimit.limit > 0)) return next();
    const result = await store.checkRateLimit('rl:global:daily', globalDailyLimit);
    if (!result.allowed) {
      if (result.retryAfterSec) res.set('Retry-After', String(result.retryAfterSec));
      await releaseHeldLimits(req);
      return res.status(429).json({
        error: 'Daily OTP send limit reached. Try again later.',
      });
    }
    holdLimit(req, 'rl:global:daily');
    next();
  };

  const requireDashboardScope = async (req, res, next) => {
    // 1. SaaS authenticated user (JWT cookie, Bearer JWT, or API key) -> strictly user-scoped logs
    if (enableAuth) {
      await new Promise((resolve) => authService.optionalAuth(req, res, resolve));
      if (req.user) {
        req.dashboardScope = { mode: 'user', userId: req.user.id };
        return next();
      }
      if (req.authInvalid) {
        return res.status(401).json({ error: 'Invalid or expired authentication token' });
      }
    }
    // 2. Self-hosted admin cookie or local passwordless mode -> all self-hosted logs
    if (isAdminDashboardAuthed(req)) {
      req.dashboardScope = { mode: 'admin', userId: null };
      return next();
    }
    if (!adminDashboardEnabled && !enableAuth) {
      return res.status(503).json({
        error: 'Dashboard is disabled. Set DASHBOARD_PASSWORD in your environment to enable monitoring.',
      });
    }
    if (!adminDashboardEnabled && !req.user) {
      return res.status(503).json({
        error: 'Dashboard requires authentication or DASHBOARD_PASSWORD.',
      });
    }
    return res.status(401).json({ error: 'Unauthorized' });
  };

  app.use('/otp', noStore, globalLimiter);
  app.use('/api', noStore, uiHeaders, requireJsonPost);
  app.use('/auth', noStore, uiHeaders, requireJsonPost);

  app.get('/health', (req, res) => res.json({ status: 'ok' }));

  // =========================================================================
  // Auth Routes (SaaS Track)
  // =========================================================================
  app.get('/auth/providers', (req, res) => {
    res.json({
      authEnabled: enableAuth,
      email: enableAuth,
      google: googleOAuthEnabled,
      github: githubOAuthEnabled,
      turnstile: {
        enabled: turnstileEnabled,
        siteKey: turnstileEnabled ? turnstileSiteKey : '',
      },
    });
  });

  app.get('/auth/google', authIpLimiter, (req, res) => {
    if (!enableAuth) return res.redirect('/login?error=auth_disabled');
    if (!googleOAuthEnabled) return res.redirect('/login?error=google_not_configured');
    const state = crypto.randomBytes(24).toString('base64url');
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const cookieVal = signOAuthStateCookie({
      provider: 'google',
      state,
      verifier,
      exp: now() + 10 * 60 * 1000,
    });
    res.setHeader('Set-Cookie', buildOAuthStateCookie(req, cookieVal, 600));
    const redirectUri = `${resolveBaseUrl(req)}/auth/google/callback`;
    const params = new URLSearchParams({
      client_id: googleClientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });
    return res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
  });

  app.get('/auth/google/callback', authIpLimiter, async (req, res) => {
    res.setHeader('Set-Cookie', buildOAuthStateCookie(req, '', 0));
    if (!googleOAuthEnabled) return res.redirect('/login?error=google_not_configured');
    if (req.query.error) return res.redirect('/login?error=oauth_cancelled');

    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const returnedState = typeof req.query.state === 'string' ? req.query.state : '';
    const stored = verifyOAuthStateCookie(readCookie(req, OAUTH_STATE_COOKIE));
    if (!code || !returnedState || !stored || stored.provider !== 'google') {
      return res.redirect('/login?error=oauth_state_invalid');
    }
    const a = Buffer.from(returnedState);
    const b = Buffer.from(String(stored.state || ''));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.redirect('/login?error=oauth_state_invalid');
    }

    try {
      const redirectUri = `${resolveBaseUrl(req)}/auth/google/callback`;
      const tokenRes = await oauthFetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({
          client_id: googleClientId,
          client_secret: googleClientSecret,
          code,
          code_verifier: stored.verifier,
          grant_type: 'authorization_code',
          redirect_uri: redirectUri,
        }).toString(),
        signal: AbortSignal.timeout(10_000),
      });
      const tokenData = await tokenRes.json().catch(() => ({}));
      if (!tokenRes.ok || !tokenData.access_token) {
        return res.redirect('/login?error=oauth_exchange_failed');
      }

      const infoRes = await oauthFetch('https://openidconnect.googleapis.com/v1/userinfo', {
        headers: { Authorization: `Bearer ${tokenData.access_token}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });
      const info = await infoRes.json().catch(() => ({}));
      if (!infoRes.ok || !info.email || info.email_verified !== true) {
        return res.redirect('/login?error=oauth_email_unverified');
      }

      return await completeOAuthLogin(req, res, { provider: 'google', email: info.email });
    } catch {
      return res.redirect('/login?error=oauth_exchange_failed');
    }
  });

  app.get('/auth/github', authIpLimiter, (req, res) => {
    if (!enableAuth) return res.redirect('/login?error=auth_disabled');
    if (!githubOAuthEnabled) return res.redirect('/login?error=github_not_configured');
    const state = crypto.randomBytes(24).toString('base64url');
    const cookieVal = signOAuthStateCookie({
      provider: 'github',
      state,
      exp: now() + 10 * 60 * 1000,
    });
    res.setHeader('Set-Cookie', buildOAuthStateCookie(req, cookieVal, 600));
    const redirectUri = `${resolveBaseUrl(req)}/auth/github/callback`;
    const params = new URLSearchParams({
      client_id: githubClientId,
      redirect_uri: redirectUri,
      scope: 'read:user user:email',
      state,
    });
    return res.redirect(`https://github.com/login/oauth/authorize?${params.toString()}`);
  });

  app.get('/auth/github/callback', authIpLimiter, async (req, res) => {
    res.setHeader('Set-Cookie', buildOAuthStateCookie(req, '', 0));
    if (!githubOAuthEnabled) return res.redirect('/login?error=github_not_configured');
    if (req.query.error) return res.redirect('/login?error=oauth_cancelled');

    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const returnedState = typeof req.query.state === 'string' ? req.query.state : '';
    const stored = verifyOAuthStateCookie(readCookie(req, OAUTH_STATE_COOKIE));
    if (!code || !returnedState || !stored || stored.provider !== 'github') {
      return res.redirect('/login?error=oauth_state_invalid');
    }
    const a = Buffer.from(returnedState);
    const b = Buffer.from(String(stored.state || ''));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.redirect('/login?error=oauth_state_invalid');
    }

    try {
      const redirectUri = `${resolveBaseUrl(req)}/auth/github/callback`;
      const tokenRes = await oauthFetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({
          client_id: githubClientId,
          client_secret: githubClientSecret,
          code,
          redirect_uri: redirectUri,
        }).toString(),
        signal: AbortSignal.timeout(10_000),
      });
      const tokenData = await tokenRes.json().catch(() => ({}));
      if (!tokenRes.ok || !tokenData.access_token) {
        return res.redirect('/login?error=oauth_exchange_failed');
      }

      const emailsRes = await oauthFetch('https://api.github.com/user/emails', {
        headers: {
          Authorization: `Bearer ${tokenData.access_token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'dOTPost',
        },
        signal: AbortSignal.timeout(10_000),
      });
      const emails = await emailsRes.json().catch(() => null);
      if (!emailsRes.ok || !Array.isArray(emails)) {
        return res.redirect('/login?error=oauth_email_unverified');
      }
      const primaryVerified =
        emails.find((e) => e && e.primary === true && e.verified === true && typeof e.email === 'string') ||
        emails.find((e) => e && e.verified === true && typeof e.email === 'string');
      if (!primaryVerified) {
        return res.redirect('/login?error=oauth_email_unverified');
      }

      return await completeOAuthLogin(req, res, { provider: 'github', email: primaryVerified.email });
    } catch {
      return res.redirect('/login?error=oauth_exchange_failed');
    }
  });

  const enforceTurnstile = async (req, res, expectedAction, email) => {
    if (!turnstileEnabled) return true;
    const turnstileToken =
      typeof req.body?.['cf-turnstile-response'] === 'string'
        ? req.body['cf-turnstile-response'].trim()
        : '';
    const check = await verifyTurnstileToken(req, turnstileToken, expectedAction);
    if (!check.ok) {
      if (check.missing) {
        res.status(400).json({
          error: 'Please complete the human verification challenge.',
          code: 'TURNSTILE_REQUIRED',
        });
        return false;
      }
      await writeAudit(req, `auth.${expectedAction}_turnstile_failed`, null, { email });
      res.status(403).json({
        error: 'Human verification failed. Please complete the challenge again.',
        code: 'TURNSTILE_FAILED',
      });
      return false;
    }
    return true;
  };

  app.post('/auth/signup', requireAuthEnabled, authIpLimiter, async (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
      return res.status(400).json({ error: 'A valid email address is required' });
    }
    const passErr = validatePasswordStrength(password);
    if (passErr) return res.status(400).json({ error: passErr });

    if (!(await checkEmailAuthLimit(req, res, email))) return;
    if (!(await enforceTurnstile(req, res, 'signup', email))) return;

    const passwordHash = await hashPassword(password);
    const createdAt = now();
    let user;
    try {
      user = await store.createUser({
        id: crypto.randomUUID(),
        email,
        passwordHash,
        emailVerified: false,
        createdAt,
        updatedAt: createdAt,
      });
    } catch (err) {
      if (err.code === 'DUPLICATE_EMAIL') {
        return res.status(409).json({ error: 'An account with this email already exists' });
      }
      throw err;
    }

    const { accessToken, refreshToken } = await authService.createSession(user);
    res.setHeader('Set-Cookie', buildAuthCookies(req, { accessToken, refreshToken }));
    await writeAudit(req, 'auth.signup', user.id, { email: user.email });

    return res.status(201).json({
      user: {
        id: user.id,
        email: user.email,
        email_verified: Boolean(user.emailVerified),
        created_at: user.createdAt,
      },
      accessToken,
    });
  });

  app.post('/auth/login', requireAuthEnabled, authIpLimiter, async (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!email || !EMAIL_RE.test(email) || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }
    if (!(await checkEmailAuthLimit(req, res, email))) return;
    if (!(await enforceTurnstile(req, res, 'login', email))) return;

    const user = await store.getUserByEmail(email);
    const valid = user ? await verifyPassword(user.passwordHash, password) : false;
    if (!user || !valid) {
      await writeAudit(req, 'auth.login_failed', user?.id || null, { email });
      return res.status(401).json({ error: 'Invalid email or password' });
    }
    if (user.status === 'suspended') {
      await writeAudit(req, 'auth.login_blocked_suspended', user.id);
      return res.status(403).json({ error: 'Account is suspended.', code: 'ACCOUNT_SUSPENDED' });
    }

    const { accessToken, refreshToken } = await authService.createSession(user);
    res.setHeader('Set-Cookie', buildAuthCookies(req, { accessToken, refreshToken }));
    await writeAudit(req, 'auth.login', user.id);

    return res.json({
      user: {
        id: user.id,
        email: user.email,
        email_verified: Boolean(user.emailVerified),
        created_at: user.createdAt,
      },
      accessToken,
    });
  });

  app.post('/auth/refresh', requireAuthEnabled, authIpLimiter, async (req, res) => {
    const rawRefresh =
      readCookie(req, REFRESH_COOKIE_NAME) ||
      (typeof req.body?.refreshToken === 'string' ? req.body.refreshToken : '');
    if (!rawRefresh) {
      return res.status(401).json({ error: 'Refresh token missing' });
    }
    const rotated = await authService.rotateRefreshToken(rawRefresh);
    if (!rotated) {
      res.setHeader('Set-Cookie', clearAuthCookies(req));
      return res.status(401).json({ error: 'Invalid or expired refresh token' });
    }
    if (rotated.user.status === 'suspended') {
      await store.revokeAllUserSessions(rotated.user.id, now());
      res.setHeader('Set-Cookie', clearAuthCookies(req));
      return res.status(403).json({ error: 'Account is suspended.', code: 'ACCOUNT_SUSPENDED' });
    }
    res.setHeader('Set-Cookie', buildAuthCookies(req, rotated));
    await writeAudit(req, 'auth.refresh', rotated.user.id);
    return res.json({
      user: {
        id: rotated.user.id,
        email: rotated.user.email,
        email_verified: Boolean(rotated.user.emailVerified),
      },
      accessToken: rotated.accessToken,
    });
  });

  app.post('/auth/logout', requireAuthEnabled, async (req, res) => {
    const rawRefresh = readCookie(req, REFRESH_COOKIE_NAME);
    const revoked = rawRefresh ? await authService.revokeRefreshToken(rawRefresh) : null;
    res.setHeader('Set-Cookie', clearAuthCookies(req));
    await writeAudit(req, 'auth.logout', revoked?.userId || null);
    return res.json({ ok: true });
  });

  app.get('/auth/me', requireAuthEnabled, authService.requireSessionUser, async (req, res) => {
    const user = await store.getUserById(req.user.id);
    if (!user) return res.status(401).json({ error: 'Authentication required' });
    return res.json({
      user: {
        id: user.id,
        email: user.email,
        email_verified: Boolean(user.emailVerified),
        created_at: user.createdAt,
      },
    });
  });

  // Dogfooded link-free 6-digit OTP password reset via SYSTEM_SMTP_* only.
  // Zero links in the email (Primary Inbox friendly), atomic 5-attempt challenge,
  // waitUntil background delivery for timing parity, and full credential revocation on success.
  app.post('/auth/password-reset/request', requireAuthEnabled, authIpLimiter, async (req, res) => {
    const smtpUser = systemSmtp?.user;
    const smtpPass = systemSmtp?.pass;
    if (!smtpUser || !smtpPass) {
      return res.status(503).json({
        error:
          'Password reset is unavailable because system email is not configured. Set SYSTEM_SMTP_USER and SYSTEM_SMTP_PASS.',
        code: 'SYSTEM_SMTP_NOT_CONFIGURED',
      });
    }

    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
      return res.status(400).json({ error: 'A valid email address is required' });
    }

    const normEmail = normalizeEmailForLimit(email);
    const emailLimit = await store.checkRateLimit(`rl:pwreset:email:${normEmail}`, authLimit);
    if (!emailLimit.allowed) {
      if (emailLimit.retryAfterSec) res.set('Retry-After', String(emailLimit.retryAfterSec));
      return res.status(429).json({
        error: 'Too many password reset requests for this email. Try again later.',
      });
    }

    // Generate challenge_id unconditionally so known and unknown emails get the exact same shape.
    const challengeId = crypto.randomBytes(16).toString('hex');
    const auditReq = { ip: req.ip || null };

    // Run account lookup, challenge creation, and SMTP delivery in a waitUntil background task so
    // known and unknown emails return identically without waiting on SMTP, while Vercel keeps
    // the serverless function alive until delivery completes.
    const deliveryTask = (async () => {
      try {
        const user = await store.getUserByEmail(email);
        if (!user || user.status === 'suspended') return;

        const otp = crypto.randomInt(100000, 1000000).toString();
        const content = renderEmail(
          {
            ...DEFAULT_TEMPLATE,
            appName: 'dOTPost',
            subject: 'Your dOTPost password reset code',
            message: 'Enter this 6-digit code on the dOTPost sign-in page to reset your password:',
            footer:
              'This code expires in 5 minutes. If you did not request a password reset, you can safely ignore this email.',
          },
          { code: otp },
        );

        const transporter = createTransport({
          host: 'smtp.gmail.com',
          port: 587,
          secure: false,
          requireTLS: true,
          family: 4,
          connectionTimeout: 10_000,
          greetingTimeout: 10_000,
          socketTimeout: 15_000,
          auth: { user: smtpUser, pass: smtpPass },
        });
        try {
          await transporter.sendMail({
            from: { name: 'dOTPost', address: smtpUser },
            to: user.email,
            ...content,
          });
          const hashHex = hashChallengeOtp({
            challengeId,
            smtpUser: 'system',
            email: user.email,
            purpose: 'password-reset',
            tenantId: user.id,
            code: otp,
          });
          await store.createChallenge(
            challengeId,
            {
              hashHex,
              expiresAt: now() + OTP_TTL_MS,
              attempts: 0,
              purpose: 'password-reset',
              userId: user.id,
            },
            OTP_TTL_MS,
            { replaceKey: `pwreset:${user.id}` },
          );
          await writeAudit(auditReq, 'auth.password_reset_requested', user.id, { email: user.email });
        } finally {
          transporter.close?.();
        }
      } catch (err) {
        console.error(`Failed to process password reset email: ${err.message}`);
      }
    })();

    if (typeof waitUntil === 'function') {
      waitUntil(deliveryTask);
    }

    return res.json({
      ok: true,
      message: PASSWORD_RESET_REQUEST_MSG,
      challenge_id: challengeId,
    });
  });

  app.post('/auth/password-reset/confirm', requireAuthEnabled, authIpLimiter, async (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const code =
      typeof req.body?.code === 'string' || typeof req.body?.code === 'number'
        ? String(req.body.code).trim()
        : '';
    const challengeId =
      typeof req.body?.challenge_id === 'string' ? req.body.challenge_id.trim() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    // Validate new password strength BEFORE consuming any challenge attempt.
    const passErr = validatePasswordStrength(password);
    if (passErr) return res.status(400).json({ error: passErr });

    if (
      !email ||
      email.length > 254 ||
      !EMAIL_RE.test(email) ||
      !CODE_RE.test(code) ||
      !CHALLENGE_ID_RE.test(challengeId)
    ) {
      return res.status(400).json({
        error: GENERIC_RESET_CODE_ERROR,
        code: 'INVALID_RESET_CODE',
      });
    }

    const user = await store.getUserByEmail(email);
    if (!user || user.status === 'suspended') {
      return res.status(400).json({
        error: GENERIC_RESET_CODE_ERROR,
        code: 'INVALID_RESET_CODE',
      });
    }

    const candidateHashHex = hashChallengeOtp({
      challengeId,
      smtpUser: 'system',
      email: user.email,
      purpose: 'password-reset',
      tenantId: user.id,
      code,
    });
    const attempt = await store.attemptChallenge(challengeId, {
      candidateHashHex,
      maxAttempts: MAX_ATTEMPTS,
      now: now(),
    });
    if (attempt.status !== 'ok') {
      return res.status(400).json({
        error: GENERIC_RESET_CODE_ERROR,
        code: 'INVALID_RESET_CODE',
      });
    }

    const passwordHash = await hashPassword(password);
    const at = now();
    await store.updateUserPassword(user.id, passwordHash, at);
    await store.revokeAllUserSessions(user.id, at);
    await store.deleteAllUserApiKeys(user.id);

    res.setHeader('Set-Cookie', clearAuthCookies(req));
    await writeAudit(req, 'auth.password_reset_completed', user.id, { email: user.email });

    return res.json({
      ok: true,
      message: 'Password updated. All previous sessions and API keys have been revoked.',
    });
  });

  // Dogfood OTP email verification for SaaS accounts (strictly server SYSTEM_SMTP_* only — never caller SMTP)
  app.post('/auth/verify-email/send', requireAuthEnabled, authIpLimiter, authService.requireSessionUser, async (req, res) => {
    const smtpUser = systemSmtp?.user || '';
    const smtpPass = systemSmtp?.pass || '';
    if (!smtpUser || !smtpPass) {
      return res.status(503).json({
        error: 'Email verification is unavailable because SYSTEM_SMTP_USER and SYSTEM_SMTP_PASS are not configured on this server.',
        code: 'SYSTEM_SMTP_NOT_CONFIGURED',
      });
    }
    if (!(await checkEmailAuthLimit(req, res, `verify:${req.user.email}`))) return;
    const challengeId = crypto.randomBytes(16).toString('hex');
    const targetKey = `verify-account:${req.user.id}`;
    const otp = crypto.randomInt(100000, 1000000).toString();
    const content = renderEmail(
      {
        ...DEFAULT_TEMPLATE,
        appName: 'dOTPost',
        subject: 'Verify your dOTPost account',
        message: 'Enter this 6-digit code to verify your account email:',
      },
      { code: otp },
    );
    const transporter = createTransport({
      host: 'smtp.gmail.com',
      port: 587,
      secure: false,
      requireTLS: true,
      family: 4,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
      auth: { user: smtpUser, pass: smtpPass },
    });
    try {
      await transporter.sendMail({
        from: { name: 'dOTPost', address: smtpUser },
        to: req.user.email,
        ...content,
      });
      const hashHex = hashChallengeOtp({
        challengeId,
        smtpUser: 'system',
        email: req.user.email,
        purpose: 'verify-email',
        tenantId: req.user.id,
        code: otp,
      });
      await store.createChallenge(
        challengeId,
        {
          hashHex,
          expiresAt: now() + OTP_TTL_MS,
          attempts: 0,
          purpose: 'verify-email',
          targetKey,
        },
        OTP_TTL_MS,
        { replaceKey: targetKey },
      );
      return res.json({ success: true, message: 'Verification code sent', challenge_id: challengeId });
    } catch {
      return res.status(500).json({ error: 'Failed to send verification email' });
    } finally {
      transporter.close?.();
    }
  });

  app.post('/auth/verify-email/confirm', requireAuthEnabled, authIpLimiter, authService.requireSessionUser, async (req, res) => {
    const code = typeof req.body?.code === 'string' || typeof req.body?.code === 'number'
      ? String(req.body.code).trim()
      : '';
    const challengeId = typeof req.body?.challenge_id === 'string' ? req.body.challenge_id.trim() : '';
    if (!CODE_RE.test(code) || !CHALLENGE_ID_RE.test(challengeId)) {
      return res.status(400).json({ verified: false, error: GENERIC_VERIFY_ERROR });
    }
    const candidateHashHex = hashChallengeOtp({
      challengeId,
      smtpUser: 'system',
      email: req.user.email,
      purpose: 'verify-email',
      tenantId: req.user.id,
      code,
    });
    const attempt = await store.attemptChallenge(challengeId, {
      candidateHashHex,
      maxAttempts: MAX_ATTEMPTS,
      now: now(),
    });
    if (attempt.status !== 'ok') {
      return res.status(400).json({ verified: false, error: GENERIC_VERIFY_ERROR });
    }
    await store.markUserEmailVerified(req.user.id, now());
    await writeAudit(req, 'auth.email_verified', req.user.id);
    return res.json({ verified: true });
  });

  // =========================================================================
  // SaaS Per-User Sender Configs & API Keys (session auth only — never X-API-Key)
  // =========================================================================
  app.get('/api/senders', requireAuthEnabled, authService.requireSessionUser, async (req, res) => {
    const rows = await store.listSenderConfigs(req.user.id);
    res.json({
      senders: rows.map((s) => ({
        id: s.id,
        email: s.email,
        domain: s.domain,
        verified_at: s.verifiedAt,
        verification_record: s.domain ? domainVerificationRecord(req.user.id, s.domain) : null,
        created_at: s.createdAt,
      })),
    });
  });

  app.post('/api/senders', requireAuthEnabled, authService.requireSessionUser, async (req, res) => {
    if ((requireVerifiedAccount || requireEmailVerificationForSenders) && !req.user.emailVerified) {
      return res.status(403).json({
        error: 'Verify your account email before adding sender configs.',
        code: 'EMAIL_NOT_VERIFIED',
      });
    }
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const smtpPass = typeof req.body?.smtp_pass === 'string' ? req.body.smtp_pass.replace(/\s+/g, '') : '';
    if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
      return res.status(400).json({ error: 'A valid sender email is required' });
    }
    if (requireBusinessGmail && isPersonalGmail(email)) {
      return res.status(400).json({
        error: 'Personal @gmail.com addresses are disabled. Use a Google Workspace business domain.',
        code: 'BUSINESS_GMAIL_REQUIRED',
      });
    }
    const personalGmail = isPersonalGmail(email);
    if (personalGmail && req.body?.acknowledge_personal_gmail_risk !== true) {
      return res.status(400).json({
        error:
          'You must acknowledge the personal @gmail.com consequences and agree that dOTPost is not responsible if Google throttles, locks, flags, or suspends your account.',
        code: 'PERSONAL_GMAIL_CONSENT_REQUIRED',
      });
    }
    if (!APP_PASSWORD_RE.test(smtpPass)) {
      return res.status(400).json({
        error: 'smtp_pass must be a 16-letter Google App Password (spaces are fine).',
      });
    }
    if (mergedQuotas.maxSenders > 0) {
      const existingSenders = await store.listSenderConfigs(req.user.id);
      const isUpdate = existingSenders.some((s) => s.email.toLowerCase() === email);
      if (!isUpdate && existingSenders.length >= mergedQuotas.maxSenders) {
        return res.status(403).json({
          error: `Maximum of ${mergedQuotas.maxSenders} saved sender emails reached for this account.`,
          code: 'SENDER_LIMIT_REACHED',
        });
      }
    }
    const domain = extractDomain(email) || '';
    const saved = await store.upsertSenderConfig({
      id: crypto.randomUUID(),
      userId: req.user.id,
      email,
      appPasswordEncrypted: authService.encryptAppPassword(smtpPass),
      domain,
      verifiedAt: null,
      createdAt: now(),
    });
    await writeAudit(req, 'sender.upsert', req.user.id, {
      email: saved.email,
      personalGmailRiskAcknowledged: personalGmail,
    });
    res.status(201).json({
      sender: {
        id: saved.id,
        email: saved.email,
        domain: saved.domain,
        verified_at: saved.verifiedAt,
        verification_record: saved.domain ? domainVerificationRecord(req.user.id, saved.domain) : null,
        created_at: saved.createdAt,
      },
    });
  });

  app.post('/api/senders/:id/verify-domain', requireAuthEnabled, authService.requireSessionUser, async (req, res) => {
    const sender = await store.getSenderConfigById(req.user.id, req.params.id);
    if (!sender) return res.status(404).json({ error: 'Sender config not found' });
    if (!sender.domain) return res.status(400).json({ error: 'Sender has no valid domain' });

    const expected = domainVerificationRecord(req.user.id, sender.domain);
    const txtLookup = resolveTxt || dns.resolveTxt;
    let records = [];
    try {
      const raw = await txtLookup(expected.host);
      records = raw.map((chunks) => (Array.isArray(chunks) ? chunks.join('') : String(chunks)));
    } catch {
      records = [];
    }
    if (!records.some((r) => r.trim() === expected.value)) {
      return res.status(400).json({
        error: `Verification TXT record not found at ${expected.host}. Add TXT value "${expected.value}" and retry.`,
        expected,
      });
    }
    const updated = await store.markSenderVerified(req.user.id, sender.id, now());
    await writeAudit(req, 'sender.domain_verified', req.user.id, { domain: sender.domain });
    res.json({
      sender: {
        id: updated.id,
        email: updated.email,
        domain: updated.domain,
        verified_at: updated.verifiedAt,
        created_at: updated.createdAt,
      },
    });
  });

  app.delete('/api/senders/:id', requireAuthEnabled, authService.requireSessionUser, async (req, res) => {
    const deleted = await store.deleteSenderConfig(req.user.id, req.params.id);
    if (!deleted) return res.status(404).json({ error: 'Sender config not found' });
    await writeAudit(req, 'sender.delete', req.user.id, { senderId: req.params.id });
    res.json({ ok: true });
  });

  app.get('/api/keys', requireAuthEnabled, authService.requireSessionUser, async (req, res) => {
    const keys = await store.listApiKeys(req.user.id);
    res.json({
      keys: keys.map((k) => ({
        id: k.id,
        name: k.name,
        prefix: k.keyPrefix,
        last_used_at: k.lastUsedAt || null,
        expires_at: k.expiresAt || null,
        created_at: k.createdAt,
      })),
    });
  });

  app.post('/api/keys', requireAuthEnabled, authService.requireSessionUser, async (req, res) => {
    if (requireVerifiedAccount && !req.user.emailVerified) {
      return res.status(403).json({
        error: 'Verify your account email before creating API keys.',
        code: 'EMAIL_NOT_VERIFIED',
      });
    }
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!KEY_NAME_RE.test(name)) {
      return res.status(400).json({ error: 'API key name must be 1–50 safe characters' });
    }
    if (mergedQuotas.maxApiKeys > 0) {
      const existingKeys = await store.listApiKeys(req.user.id);
      if (existingKeys.length >= mergedQuotas.maxApiKeys) {
        return res.status(403).json({
          error: `Maximum of ${mergedQuotas.maxApiKeys} active API keys reached for this account.`,
          code: 'API_KEY_LIMIT_REACHED',
        });
      }
    }
    const rawKey = generateApiKey();
    const expiresDays = Number(req.body?.expires_in_days);
    const expiresAt =
      Number.isFinite(expiresDays) && expiresDays > 0 && expiresDays <= 365
        ? now() + expiresDays * 24 * 60 * 60 * 1000
        : null;

    const record = await store.createApiKey({
      id: crypto.randomUUID(),
      userId: req.user.id,
      keyHash: sha256Hex(rawKey),
      keyPrefix: rawKey.slice(0, 14),
      name,
      lastUsedAt: null,
      expiresAt,
      createdAt: now(),
    });
    await writeAudit(req, 'apikey.create', req.user.id, { keyId: record.id, name });
    res.status(201).json({
      apiKey: rawKey, // Shown once only
      key: {
        id: record.id,
        name: record.name,
        prefix: record.keyPrefix,
        expires_at: record.expiresAt,
        created_at: record.createdAt,
      },
    });
  });

  app.delete('/api/keys/:id', requireAuthEnabled, authService.requireSessionUser, async (req, res) => {
    const deleted = await store.deleteApiKey(req.user.id, req.params.id);
    if (!deleted) return res.status(404).json({ error: 'API key not found' });
    await writeAudit(req, 'apikey.revoke', req.user.id, { keyId: req.params.id });
    res.json({ ok: true });
  });

  // =========================================================================
  // Admin Account Suspension Kill Switches (protected by DASHBOARD_PASSWORD)
  // =========================================================================
  app.post('/api/admin/users/:id/suspend', requireAdminAuth, async (req, res) => {
    const reason =
      typeof req.body?.reason === 'string' && req.body.reason.trim()
        ? req.body.reason.trim().slice(0, 200)
        : 'Suspended by administrator';
    const updated = await store.setUserStatus(req.params.id, {
      status: 'suspended',
      reason,
      at: now(),
    });
    if (!updated) return res.status(404).json({ error: 'User not found' });
    await store.revokeAllUserSessions(updated.id, now());
    await writeAudit(req, 'admin.user_suspended', updated.id, { reason });
    res.json({
      user: {
        id: updated.id,
        email: updated.email,
        status: updated.status,
        suspended_reason: updated.suspendedReason,
        suspended_at: updated.suspendedAt,
      },
    });
  });

  app.post('/api/admin/users/:id/unsuspend', requireAdminAuth, async (req, res) => {
    const updated = await store.setUserStatus(req.params.id, {
      status: 'active',
      reason: null,
      at: now(),
    });
    if (!updated) return res.status(404).json({ error: 'User not found' });
    await writeAudit(req, 'admin.user_unsuspended', updated.id);
    res.json({
      user: {
        id: updated.id,
        email: updated.email,
        status: updated.status,
      },
    });
  });

  // =========================================================================
  // Setup UI & Deliverability Helpers
  // =========================================================================
  app.get('/api/state', (req, res) => {
    res.json({
      template,
      templates: TEMPLATE_LIST,
      defaultCustomHtml: DEFAULT_CUSTOM_HTML,
      policy: {
        requireBusinessGmail,
        personalGmailDailyLimit,
        trackOpens,
      },
      authEnabled: enableAuth,
      dashboardEnabled: adminDashboardEnabled || enableAuth,
      recommendedDns: RECOMMENDED_DNS_RECORDS,
    });
  });

  app.get('/api/templates', (req, res) => {
    res.json({ templates: TEMPLATE_LIST, defaultCustomHtml: DEFAULT_CUSTOM_HTML });
  });

  app.post('/api/preview', previewLimiter, (req, res) => {
    const result = validateTemplate(req.body?.template ?? {});
    if (result.errors) return res.status(400).json({ errors: result.errors });
    const rendered = renderEmail(result.template, { code: SAMPLE_CODE });
    const deliverability = scoreTemplate(rendered);
    res.json({ ...rendered, deliverability });
  });

  app.post('/api/deliverability/check', deliverabilityLimiter, async (req, res) => {
    const domain = typeof req.body?.domain === 'string' ? req.body.domain.trim() : '';
    const response = {};
    if (domain) {
      response.dns = await validateDnsRecords(domain, { resolveTxt });
    }
    if (req.body?.template) {
      const checked = validateTemplate(req.body.template);
      if (checked.errors) return res.status(400).json({ errors: checked.errors });
      const rendered = renderEmail(checked.template, { code: SAMPLE_CODE });
      response.templateScore = scoreTemplate(rendered);
    }
    if (!domain && !req.body?.template) {
      return res.status(400).json({ error: 'Provide domain and/or template to check' });
    }
    res.json(response);
  });

  // =========================================================================
  // Monitoring Dashboard API (Dual-Track: Self-hosted Admin OR SaaS User)
  // =========================================================================
  app.get('/api/dashboard/status', async (req, res) => {
    let user = null;
    if (enableAuth) {
      await new Promise((resolve) => authService.optionalAuth(req, res, resolve));
      user = req.user || null;
    }
    const adminAuthed = isAdminDashboardAuthed(req);
    const enabled = adminDashboardEnabled || enableAuth;
    const authenticated = Boolean(user || adminAuthed);
    const mode = user ? 'saas' : adminDashboardEnabled ? 'self-hosted' : 'saas';
    const requiresAuth = mode === 'saas' ? true : adminDashboardRequiresAuth;

    res.json({
      enabled,
      mode,
      authEnabled: enableAuth,
      adminPasswordEnabled: Boolean(dashboardPassDigest),
      requiresAuth,
      authenticated,
      policy: {
        requireBusinessGmail,
        personalGmailDailyLimit,
      },
      user: user ? { id: user.id, email: user.email, email_verified: user.emailVerified } : null,
    });
  });

  app.post('/api/dashboard/login', dashboardLoginLimiter, async (req, res) => {
    if (!dashboardPassDigest) {
      return res.status(503).json({
        error: 'Admin dashboard password is not configured. Set DASHBOARD_PASSWORD or sign in with a user account.',
      });
    }
    const provided = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!provided || !crypto.timingSafeEqual(sha256Buf(provided), dashboardPassDigest)) {
      return res.status(401).json({ error: 'Invalid dashboard password.' });
    }
    const token = signDashboardToken(now() + DASHBOARD_SESSION_MS);
    const secure = req.secure || req.get('x-forwarded-proto') === 'https' ? '; Secure' : '';
    res.setHeader(
      'Set-Cookie',
      `${DASHBOARD_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(DASHBOARD_SESSION_MS / 1000)}${secure}`,
    );
    await writeAudit(req, 'dashboard.admin_login', null);
    res.json({ ok: true });
  });

  app.post('/api/dashboard/logout', async (req, res) => {
    const secure = req.secure || req.get('x-forwarded-proto') === 'https' ? '; Secure' : '';
    res.setHeader('Set-Cookie', `${DASHBOARD_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`);
    await writeAudit(req, 'dashboard.admin_logout', null);
    res.json({ ok: true });
  });

  app.get('/api/dashboard/logs', requireDashboardScope, async (req, res) => {
    const { limit, offset, status, from, search, tag, days } = req.query;
    const parsedDays = typeof days === 'string' && days.trim() ? Number(days) : 0;
    const clampedDays = Number.isFinite(parsedDays) && parsedDays > 0 ? Math.min(7, parsedDays) : 0;
    const since = clampedDays > 0 ? now() - clampedDays * 24 * 60 * 60 * 1000 : 0;
    const data = await store.listLogs({
      limit: typeof limit === 'string' ? Number(limit) : 50,
      offset: typeof offset === 'string' ? Number(offset) : 0,
      status: typeof status === 'string' ? status : '',
      from: typeof from === 'string' ? from : '',
      search: typeof search === 'string' ? search : '',
      tag: typeof tag === 'string' ? tag : '',
      since,
      userId: req.dashboardScope.userId,
    });
    res.json(data);
  });

  app.get('/api/dashboard/logs/:id', requireDashboardScope, async (req, res) => {
    const id = req.params.id;
    if (!LOG_ID_RE.test(id)) return res.status(404).json({ error: 'Log not found' });
    const entry = await store.getLog(id);
    if (!entry) return res.status(404).json({ error: 'Log not found' });
    // Strict multi-tenant isolation: SaaS user A can never inspect user B's log.
    if (req.dashboardScope.userId && entry.userId !== req.dashboardScope.userId) {
      return res.status(404).json({ error: 'Log not found' });
    }
    res.json({ log: entry });
  });

  // =========================================================================
  // Optional Open-Tracking Pixel (only embedded if TRACK_OPENS=true)
  // =========================================================================
  app.get('/t/:id.gif', async (req, res) => {
    const id = req.params.id;
    if (trackOpens && LOG_ID_RE.test(id)) {
      try {
        const existing = await store.getLog(id);
        if (existing) {
          const ua = req.get('user-agent') || '';
          const isProxy = PROXY_UA_RE.test(ua);
          const alreadyOpened = (existing.events || []).some(
            (e) => e.type === 'First opening' || e.type === 'Opened',
          );
          const eventType = isProxy
            ? 'Loaded by proxy'
            : alreadyOpened
              ? 'Opened'
              : 'First opening';
          await store.appendLogEvent(id, { type: eventType, at: now() }, eventType);
        }
      } catch (err) {
        console.error(`Tracking pixel error: ${err.message}`);
      }
    }
    res.set({
      'Content-Type': 'image/gif',
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      Pragma: 'no-cache',
      Expires: '0',
    });
    res.status(200).send(TRANSPARENT_GIF);
  });

  // =========================================================================
  // Core OTP Endpoints (Identical core logic in both Self-Hosted & SaaS tracks)
  // =========================================================================
  const resolveOptionalCallerAuth = async (req, res, next) => {
    if (matchesStaticApiKey(req)) {
      req.staticApiKeyAuthed = true;
      return next();
    }
    if (enableAuth) {
      await new Promise((resolve) => authService.optionalAuth(req, res, resolve));
      if (req.authSuspended) {
        return res.status(403).json({ error: 'Account is suspended.', code: 'ACCOUNT_SUSPENDED' });
      }
      if (req.authInvalid) {
        return res.status(401).json({ error: 'Invalid or expired API key or JWT' });
      }
    }
    if (requireApiKey && !req.user && !req.staticApiKeyAuthed) {
      return res.status(401).json({
        error: 'API key required. Pass your key in the X-API-Key header.',
        code: 'API_KEY_REQUIRED',
      });
    }
    next();
  };

  const enforceVerifiedUser = (req, res, next) => {
    if (requireVerifiedAccount && req.user && !req.user.emailVerified) {
      return res.status(403).json({
        error: 'Verify your account email before sending OTPs.',
        code: 'EMAIL_NOT_VERIFIED',
      });
    }
    next();
  };

  const enforceAccountQuotas = async (req, res, next) => {
    if (!req.user) return next();
    const ageMs = Math.max(0, now() - (req.user.createdAt || now()));
    const establishedMs = (mergedQuotas.establishedAfterDays || 7) * 24 * 60 * 60 * 1000;
    const isEstablished = ageMs >= establishedMs;
    const dailyLimit =
      req.user.dailyQuota != null
        ? req.user.dailyQuota
        : isEstablished
          ? mergedQuotas.establishedDailyLimit
          : mergedQuotas.newDailyLimit;
    const hourlyLimit = isEstablished
      ? mergedQuotas.establishedHourlyLimit
      : mergedQuotas.newHourlyLimit;

    if (hourlyLimit > 0) {
      const hr = await store.checkRateLimit(`rl:user:hour:${req.user.id}`, {
        windowMs: 60 * 60 * 1000,
        limit: hourlyLimit,
      });
      if (!hr.allowed) {
        if (hr.retryAfterSec) res.set('Retry-After', String(hr.retryAfterSec));
        return res.status(429).json({
          error: `Account hourly send quota reached (${hourlyLimit}/hour). Try again later.`,
          code: 'ACCOUNT_QUOTA_EXCEEDED',
        });
      }
    }
    if (dailyLimit > 0) {
      const day = await store.checkRateLimit(`rl:user:day:${req.user.id}`, {
        windowMs: 24 * 60 * 60 * 1000,
        limit: dailyLimit,
      });
      if (!day.allowed) {
        if (day.retryAfterSec) res.set('Retry-After', String(day.retryAfterSec));
        return res.status(429).json({
          error: `Account daily send quota reached (${dailyLimit}/day). Try again later.`,
          code: 'ACCOUNT_QUOTA_EXCEEDED',
        });
      }
    }
    next();
  };

  const enforceBlockedSenders = (req, res, next) => {
    if (isSenderBlocked(req.target.smtpUser)) {
      return res.status(403).json({
        error: 'This sender address is blocked on this server.',
        code: 'SENDER_BLOCKED',
      });
    }
    next();
  };

  const validateTarget = async (req, res, next) => {
    const target = parseSendTarget(req.body ?? {}, template, {
      allowMissingPass: Boolean(req.user),
      allowCustomHtmlLinks,
      allowTextUrls,
    });
    if (target.error) {
      return res.status(400).json(
        target.errors ? { error: target.error, errors: target.errors } : { error: target.error },
      );
    }
    // If authenticated SaaS caller omitted smtp_pass, resolve their encrypted saved sender config.
    if (!target.smtpPass && req.user) {
      const saved = await store.getSenderConfigByEmail(req.user.id, target.smtpUser);
      if (!saved) {
        return res.status(400).json({
          error: 'smtp_pass is required unless this smtp_user is saved in your sender configs.',
        });
      }
      target.smtpPass = authService.decryptAppPassword(saved.appPasswordEncrypted);
    }
    req.target = target;
    next();
  };

  const rejectIfLocked = async (req, res, next) => {
    const until = await lockedUntil(scopedTargetKey(req, req.target.key));
    if (!until) return next();
    return sendLocked(res, until, { error: LOCKOUT_ERROR });
  };

  app.post(
    '/otp/send',
    resolveOptionalCallerAuth,
    enforceVerifiedUser,
    validateTarget,
    enforceBlockedSenders,
    rejectIfLocked,
    enforceAccountQuotas,
    sendLimiter,
    recipientSendLimiter,
    globalDailyLimiter,
    enforceGmailPolicy,
    enforceSenderHealth,
    async (req, res) => {
      const {
        email,
        smtpUser,
        smtpPass,
        allowedHost,
        appName,
        emailTemplate,
        purpose,
        tags,
        trackOpens: reqTrack,
        key,
      } = req.target;
      const otp = crypto.randomInt(100000, 1000000).toString();
      const challengeId = crypto.randomBytes(16).toString('base64url');
      const tenantId = req.user?.id || '';
      const logId = crypto.randomBytes(12).toString('hex');

      const host = req.get('host');
      const proto = req.get('x-forwarded-proto') || req.protocol || 'https';
      // No open-tracking pixel unless server explicitly enabled TRACK_OPENS=true.
      const trackingPixelUrl =
        trackOpens && reqTrack && host ? `${proto}://${host}/t/${logId}.gif` : '';

      const emailContent = renderEmail(emailTemplate, {
        code: otp,
        appName,
        trackingPixelUrl,
        allowLinks: allowCustomHtmlLinks,
        allowedHost,
      });
      const redactedPreview = renderEmail(emailTemplate, {
        code: '••••••',
        appName,
        allowLinks: allowCustomHtmlLinks,
        allowedHost,
      });

      const transporter = createTransport({
        host: 'smtp.gmail.com',
        port: 587,
        secure: false, // STARTTLS on port 587
        requireTLS: true,
        family: 4, // IPv4 only to prevent serverless IPv6 timeouts
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 15_000,
        auth: { user: smtpUser, pass: smtpPass },
      });

      const sentAt = now();
      let delivered = false;
      try {
        await transporter.sendMail({
          from: { name: appName, address: smtpUser },
          to: email,
          ...emailContent,
        });
        delivered = true;

        const hashHex = hashChallengeOtp({
          challengeId,
          smtpUser,
          email,
          purpose,
          tenantId,
          code: otp,
        });
        const lockKey = scopedTargetKey(req, key);
        const replaceKey = `${tenantId}:${key}:${purpose}`;
        await store.createChallenge(
          challengeId,
          {
            hashHex,
            expiresAt: sentAt + OTP_TTL_MS,
            attempts: 0,
            logId,
            lockKey,
          },
          OTP_TTL_MS,
          { replaceKey },
        );

        await store.addLog({
          id: logId,
          userId: req.user?.id || null,
          createdAt: sentAt,
          status: 'Sent',
          events: [{ type: 'Sent', at: sentAt }],
          subject: emailContent.subject,
          from: smtpUser,
          to: email,
          appName,
          templateId: emailTemplate.templateId || 'minimal-light',
          tags,
          htmlPreview: redactedPreview.html,
        });

        res.json({ success: true, message: 'OTP sent', challenge_id: challengeId });
      } catch (err) {
        if (!delivered) await releaseHeldLimits(req);
        const authErr = isSmtpAuthError(err);
        await store
          .addLog({
            id: logId,
            userId: req.user?.id || null,
            createdAt: sentAt,
            status: 'Failed',
            events: [
              {
                type: 'Failed',
                at: sentAt,
                detail: authErr ? 'SMTP authentication failed' : 'SMTP delivery failed',
              },
            ],
            subject: emailContent.subject,
            from: smtpUser,
            to: email,
            appName,
            templateId: emailTemplate.templateId || 'minimal-light',
            tags,
            htmlPreview: redactedPreview.html,
            error: authErr ? 'SMTP authentication failed' : 'Failed to send email',
          })
          .catch(() => {});

        // 5A: Auto-suspend SaaS account if overall delivery failure rate exceeds threshold.
        if (
          req.user &&
          accountAutoSuspendFailRate > 0 &&
          typeof store.getUserLogStats === 'function'
        ) {
          try {
            const uStats = await store.getUserLogStats(req.user.id);
            const health = evaluateSenderHealth(uStats, {
              failRateThreshold: accountAutoSuspendFailRate,
              minSamples: accountAutoSuspendMinSamples,
            });
            if (health.paused) {
              const reason = `Auto-suspended due to high delivery failure rate (${Math.round(health.failRate * 100)}%)`;
              await store.setUserStatus(req.user.id, { status: 'suspended', reason, at: now() });
              await store.revokeAllUserSessions(req.user.id, now());
              await writeAudit(req, 'system.account_auto_suspended', req.user.id, {
                failRate: health.failRate,
                samples: health.samples,
              });
            }
          } catch {
            // Do not mask the original SMTP error
          }
        }

        if (authErr) {
          return res.status(401).json({
            error:
              'SMTP authentication failed – check smtp_user and smtp_pass. Make sure you use a Google App Password, not your normal password.',
          });
        }
        console.error(`Failed to send OTP email for ${appName}: ${err.message}`);
        res.status(500).json({ error: 'Failed to send email' });
      } finally {
        transporter.close?.();
      }
    },
  );

  // Challenge-bound atomic verify: checks, counts (<=5 attempts), and consumes in one atomic op.
  app.post('/otp/verify', resolveOptionalCallerAuth, async (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
    const smtpUser = typeof req.body?.smtp_user === 'string' ? req.body.smtp_user.trim() : '';
    const challengeId = typeof req.body?.challenge_id === 'string' ? req.body.challenge_id.trim() : '';
    const rawPurpose = req.body?.purpose === undefined ? 'login' : req.body.purpose;
    const rawCode = req.body?.code;
    const code =
      typeof rawCode === 'string' || typeof rawCode === 'number' ? String(rawCode).trim() : '';

    if (!email || !EMAIL_RE.test(email)) {
      return res.status(400).json({ verified: false, error: 'A valid email is required' });
    }
    if (!smtpUser || !EMAIL_RE.test(smtpUser)) {
      return res.status(400).json({ verified: false, error: 'smtp_user is required' });
    }
    if (!challengeId || !CHALLENGE_ID_RE.test(challengeId)) {
      return res.status(400).json({ verified: false, error: 'A valid challenge_id is required' });
    }
    if (typeof rawPurpose !== 'string' || !PURPOSE_RE.test(rawPurpose.trim())) {
      return res
        .status(400)
        .json({ verified: false, error: 'purpose must be 1–40 lowercase letters, digits, "_", "." or "-"' });
    }
    if (!CODE_RE.test(code)) {
      return res.status(400).json({ verified: false, error: 'code must be a 6-digit number' });
    }

    const purpose = rawPurpose.trim();
    const tenantId = req.user?.id || '';
    const key = `${normalizeEmailForLimit(smtpUser)}:${normalizeEmailForLimit(email)}`;
    const lockKey = scopedTargetKey(req, key);

    const failure = await store.getFailure(lockKey);
    if (failure && failure.count >= lockout.maxFailures) {
      return sendLocked(res, failure.resetAt, { verified: false, error: LOCKOUT_ERROR });
    }

    const candidateHashHex = hashChallengeOtp({
      challengeId,
      smtpUser,
      email,
      purpose,
      tenantId,
      code,
    });

    const outcome = await store.attemptChallenge(challengeId, {
      candidateHashHex,
      maxAttempts: MAX_ATTEMPTS,
      now: now(),
    });

    // Missing, expired, and wrong all return the exact same 400 status & message (no attempts_left).
    if (outcome.status === 'missing') {
      // Unknown challenge_id must NEVER count toward any recipient's lockout.
      return res.status(400).json({ verified: false, error: GENERIC_VERIFY_ERROR });
    }

    if (outcome.status === 'expired') {
      if (outcome.record?.logId) {
        await store
          .appendLogEvent(outcome.record.logId, { type: 'Expired', at: now() }, 'Expired')
          .catch(() => {});
      }
      return res.status(400).json({ verified: false, error: GENERIC_VERIFY_ERROR });
    }

    if (outcome.status === 'wrong' || outcome.status === 'exhausted') {
      // Only count toward the recipient's lockout if this challenge belongs to this tenant+sender:recipient.
      if (outcome.record?.lockKey === lockKey) {
        const updatedFailure = await store.recordFailure(lockKey, lockout.windowMs);
        if (updatedFailure.count >= lockout.maxFailures) {
          if (outcome.record?.logId) {
            await store
              .appendLogEvent(
                outcome.record.logId,
                { type: 'Locked', at: now(), detail: 'Too many failed attempts' },
                'Locked',
              )
              .catch(() => {});
          }
          return sendLocked(res, updatedFailure.resetAt, { verified: false, error: LOCKOUT_ERROR });
        }
      }
      return res.status(400).json({ verified: false, error: GENERIC_VERIFY_ERROR });
    }

    if (failure) await store.clearFailure(lockKey);
    if (outcome.record?.logId) {
      await store
        .appendLogEvent(outcome.record.logId, { type: 'Verified', at: now() }, 'Verified')
        .catch(() => {});
    }
    res.json({ verified: true });
  });

  // =========================================================================
  // Hosted UI routes (/, /dashboard, /login, /signup, static assets)
  // =========================================================================
  const servePage = (html, fallback) => (req, res) => {
    if (html) return res.type('html').send(html);
    return res.redirect(fallback);
  };

  app.get('/', uiHeaders, servePage(INDEX_HTML, '/index.html'));
  app.get('/studio', uiHeaders, servePage(STUDIO_HTML, '/studio.html'));
  app.get('/dashboard', uiHeaders, servePage(DASHBOARD_HTML, '/dashboard.html'));
  app.get('/keys', uiHeaders, servePage(KEYS_HTML, '/keys.html'));
  app.get('/login', uiHeaders, servePage(LOGIN_HTML, '/login.html'));
  app.get('/signup', uiHeaders, servePage(SIGNUP_HTML, '/signup.html'));
  app.use(uiHeaders, express.static(PUBLIC_DIR, { extensions: ['html'] }));

  app.use((req, res) => res.status(404).json({ error: 'Not found' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Invalid JSON body' });
    }
    if (err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Request body too large' });
    }
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
