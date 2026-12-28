import fs from 'node:fs';
import {
  DEFAULT_ACCOUNT_QUOTAS,
  DEFAULT_DELIVERABILITY_LIMIT,
  DEFAULT_GLOBAL_DAILY_LIMIT,
  DEFAULT_PERSONAL_GMAIL_DAILY_LIMIT,
  DEFAULT_PREVIEW_LIMIT,
  DEFAULT_RECIPIENT_SEND_LIMIT,
  assertProductionEnv,
  createApp,
  resolveDashboardPublic,
} from './src/app.js';
import { DEFAULT_TEMPLATE, validateTemplate } from './src/email-template.js';
import { createStoreFromEnv } from './src/store.js';

// Load .env for local / self-hosted runs (Node >= 20.12). On Vercel env vars come from Project Settings.
if (!process.env.VERCEL && typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile();
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

// Fail cold on Vercel if required secrets (OTP_SECRET, DASHBOARD_PASSWORD) are missing.
assertProductionEnv(process.env);

let template = { ...DEFAULT_TEMPLATE };
try {
  const raw = fs.readFileSync(new URL('./otp.config.json', import.meta.url), 'utf8');
  const checked = validateTemplate(JSON.parse(raw));
  if (checked.errors) {
    const details = Object.entries(checked.errors).map(([k, v]) => `${k}: ${v}`).join('; ');
    throw new Error(`otp.config.json has invalid values (${details}).`);
  }
  template = checked.template;
} catch (err) {
  if (err.code !== 'ENOENT') {
    console.error(err.message);
    if (!process.env.VERCEL) process.exit(1);
  }
}

const isProduction = Boolean(process.env.VERCEL || process.env.NODE_ENV === 'production');

// Production default: Google Workspace (business domain) only unless explicitly opted out.
const requireBusinessGmail =
  process.env.REQUIRE_BUSINESS_GMAIL !== undefined
    ? process.env.REQUIRE_BUSINESS_GMAIL === 'true'
    : isProduction;

const rawDailyLimit = process.env.PERSONAL_GMAIL_DAILY_LIMIT;
const personalGmailDailyLimit =
  rawDailyLimit !== undefined && rawDailyLimit !== '' && Number.isFinite(Number(rawDailyLimit))
    ? Math.max(0, Number(rawDailyLimit))
    : isProduction
      ? 0
      : DEFAULT_PERSONAL_GMAIL_DAILY_LIMIT;

// Primary-inbox default: no open-tracking pixel unless explicitly set TRACK_OPENS=true.
const trackOpens = process.env.TRACK_OPENS === 'true';

const rawFailThreshold = process.env.SENDER_FAIL_RATE_THRESHOLD;
const senderFailRateThreshold =
  rawFailThreshold !== undefined && rawFailThreshold !== '' && Number.isFinite(Number(rawFailThreshold))
    ? Math.max(0, Math.min(1, Number(rawFailThreshold)))
    : 0;

const systemSmtp =
  process.env.SYSTEM_SMTP_USER && process.env.SYSTEM_SMTP_PASS
    ? { user: process.env.SYSTEM_SMTP_USER, pass: process.env.SYSTEM_SMTP_PASS }
    : null;

const parseNonNegInt = (raw, fallback) =>
  raw !== undefined && raw !== '' && Number.isFinite(Number(raw))
    ? Math.max(0, Math.floor(Number(raw)))
    : fallback;

const recipientSendLimit = {
  windowMs: parseNonNegInt(
    process.env.RECIPIENT_SEND_WINDOW_MS,
    DEFAULT_RECIPIENT_SEND_LIMIT.windowMs,
  ),
  limit: parseNonNegInt(process.env.RECIPIENT_SEND_LIMIT, DEFAULT_RECIPIENT_SEND_LIMIT.limit),
};

const globalDailyLimit = {
  windowMs: DEFAULT_GLOBAL_DAILY_LIMIT.windowMs,
  limit: parseNonNegInt(process.env.GLOBAL_DAILY_SEND_LIMIT, DEFAULT_GLOBAL_DAILY_LIMIT.limit),
};

const previewLimit = {
  windowMs: parseNonNegInt(process.env.PREVIEW_RATE_WINDOW_MS, DEFAULT_PREVIEW_LIMIT.windowMs),
  limit: parseNonNegInt(process.env.PREVIEW_RATE_LIMIT, DEFAULT_PREVIEW_LIMIT.limit),
};

const deliverabilityLimit = {
  windowMs: parseNonNegInt(
    process.env.DELIVERABILITY_RATE_WINDOW_MS,
    DEFAULT_DELIVERABILITY_LIMIT.windowMs,
  ),
  limit: parseNonNegInt(
    process.env.DELIVERABILITY_RATE_LIMIT,
    DEFAULT_DELIVERABILITY_LIMIT.limit,
  ),
};

const requireApiKey =
  process.env.REQUIRE_API_KEY !== undefined
    ? process.env.REQUIRE_API_KEY === 'true'
    : Boolean(process.env.VERCEL);

const requireVerifiedAccount =
  process.env.REQUIRE_VERIFIED_ACCOUNT !== undefined
    ? process.env.REQUIRE_VERIFIED_ACCOUNT === 'true'
    : Boolean(process.env.VERCEL);

const accountQuotas = {
  newDailyLimit: parseNonNegInt(process.env.USER_NEW_DAILY_LIMIT, DEFAULT_ACCOUNT_QUOTAS.newDailyLimit),
  establishedDailyLimit: parseNonNegInt(
    process.env.USER_DAILY_LIMIT,
    DEFAULT_ACCOUNT_QUOTAS.establishedDailyLimit,
  ),
  establishedAfterDays: parseNonNegInt(
    process.env.USER_ESTABLISHED_DAYS,
    DEFAULT_ACCOUNT_QUOTAS.establishedAfterDays,
  ),
  newHourlyLimit: parseNonNegInt(
    process.env.USER_NEW_HOURLY_LIMIT,
    DEFAULT_ACCOUNT_QUOTAS.newHourlyLimit,
  ),
  establishedHourlyLimit: parseNonNegInt(
    process.env.USER_HOURLY_LIMIT,
    DEFAULT_ACCOUNT_QUOTAS.establishedHourlyLimit,
  ),
  maxSenders: parseNonNegInt(process.env.MAX_SENDERS_PER_ACCOUNT, DEFAULT_ACCOUNT_QUOTAS.maxSenders),
  maxApiKeys: parseNonNegInt(process.env.MAX_API_KEYS_PER_ACCOUNT, DEFAULT_ACCOUNT_QUOTAS.maxApiKeys),
};

const blockedSenders = (process.env.BLOCKED_SENDERS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const rawAutoSuspend = process.env.ACCOUNT_AUTO_SUSPEND_FAIL_RATE;
const accountAutoSuspendFailRate =
  rawAutoSuspend !== undefined && rawAutoSuspend !== '' && Number.isFinite(Number(rawAutoSuspend))
    ? Math.max(0, Math.min(1, Number(rawAutoSuspend)))
    : 0;

const { kind, store } = createStoreFromEnv(process.env);
const app = createApp({
  template,
  store,
  otpSecret: process.env.OTP_SECRET,
  jwtSecret: process.env.JWT_SECRET || process.env.NEXTAUTH_SECRET || process.env.OTP_SECRET,
  encryptionKey: process.env.ENCRYPTION_KEY,
  enableAuth: process.env.ENABLE_AUTH !== 'false',
  requireApiKey,
  staticApiKey: process.env.STATIC_API_KEY || '',
  requireVerifiedAccount,
  accountQuotas,
  allowCustomHtmlLinks: process.env.ALLOW_CUSTOM_HTML_LINKS === 'true',
  allowTextUrls: process.env.ALLOW_TEXT_URLS === 'true',
  blockedSenders,
  accountAutoSuspendFailRate,
  dashboardPassword: process.env.DASHBOARD_PASSWORD || '',
  // Self-hosted public logs are OFF by default; requires explicit ALLOW_PUBLIC_DASHBOARD=true
  // outside Vercel / NODE_ENV=production when DASHBOARD_PASSWORD is unset.
  dashboardPublic: resolveDashboardPublic(process.env),
  requireBusinessGmail,
  personalGmailDailyLimit,
  recipientSendLimit,
  globalDailyLimit,
  previewLimit,
  deliverabilityLimit,
  trackOpens,
  senderFailRateThreshold,
  systemSmtp,
  baseUrl: process.env.BASE_URL || '',
  oauth: {
    googleClientId: process.env.GOOGLE_CLIENT_ID || '',
    googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
    githubClientId: process.env.GITHUB_CLIENT_ID || '',
    githubClientSecret: process.env.GITHUB_CLIENT_SECRET || '',
  },
  turnstile: {
    siteKey: process.env.TURNSTILE_SITE_KEY || '',
    secretKey: process.env.TURNSTILE_SECRET_KEY || process.env.TURNSTILE_SECRET || '',
    hostnames: process.env.TURNSTILE_HOSTNAMES || '',
  },
});

const port = Number(process.env.PORT) || 3000;
if (!process.env.VERCEL) {
  app.listen(port, () => {
    console.log(`OTP service running on http://localhost:${port} (store: ${kind})`);
    console.log('Setup UI: /  |  Dashboards: /dashboard  |  SaaS Auth: /login, /signup');
  });
}

export default app;
