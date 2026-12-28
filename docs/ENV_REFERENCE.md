<p align="center">
  <a href="../README.md">Overview</a> &nbsp;·&nbsp;
  <a href="USAGE_GUIDE.md">Usage Guide</a> &nbsp;·&nbsp;
  <a href="API_REFERENCE.md">API Reference</a> &nbsp;·&nbsp;
  <a href="SECURITY.md">Security</a> &nbsp;·&nbsp;
  <a href="DNS_DELIVERABILITY.md">Deliverability</a> &nbsp;·&nbsp;
  <a href="DEPLOYMENT.md">Deployment</a> &nbsp;·&nbsp;
  <strong>Env Reference</strong>
</p>

# Environment Variable Reference

Complete reference of every environment variable supported by **dOTPost**, including defaults across local vs. production and recommended **Vercel Type** (`Config` vs. `Sensitive`).

---

## Core & Security Secrets

| Variable | Vercel Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `PORT` | Config | No | `3000` | HTTP port for `npm start` / Docker. |
| `OTP_SECRET` | **Sensitive** | **Yes on Vercel / `NODE_ENV=production`** | Random *(dev only)* | 64-char hex HMAC-SHA256 key (min 32 chars, `openssl rand -hex 32`). App refuses to start in prod if missing. |
| `DASHBOARD_PASSWORD` | **Sensitive** | **Yes on Vercel / `NODE_ENV=production`** | *(unset locally)* | Protects instance admin dashboard (`/dashboard?admin=1`) and `/api/admin/*` endpoints. |
| `ALLOW_PUBLIC_DASHBOARD` | Config | No | `false` | Explicit local-dev opt-in (`true`) to expose self-hosted `/api/dashboard/logs` without a password when `DASHBOARD_PASSWORD` is unset. Always ignored on Vercel and `NODE_ENV=production`. |
| `JWT_SECRET` | **Sensitive** | **Yes in prod** *(unless `ENABLE_AUTH=false`)* | Derived *(dev only)* | 64-char hex signing key (min 32 chars) for 15-min HS256 access tokens. |
| `ENCRYPTION_KEY` | **Sensitive** | **Yes in prod** *(unless `ENABLE_AUTH=false`)* | Derived *(dev only)* | Dedicated 64-char hex key (min 32 chars) for AES-256-GCM encryption of saved App Passwords (decoupled from `JWT_SECRET`). |
| `ENABLE_AUTH` | Config | No | `true` | Set `false` on single-admin self-hosted deployments to disable `/auth/*`, `/api/senders`, and `/api/keys`. |
| `BASE_URL` | Config | Required for password reset; recommended on Vercel | *(none)* | Canonical public URL (e.g., `https://dotpost.asf.run`). Used for password reset links (never derived from request headers; reset returns `503` if unset), OAuth callbacks, and tracking links. |

---

## Persistence (Vercel SaaS / Serverless)

| Variable | Vercel Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `UPSTASH_REDIS_REST_URL` | Config | **Yes on Vercel** | *(memory locally)* | Upstash Redis REST URL for atomic Lua `EVAL` challenges, rate limits, and lockouts. |
| `UPSTASH_REDIS_REST_TOKEN` | **Sensitive** | **Yes on Vercel** | *(memory locally)* | Upstash Redis REST Bearer token. |
| `DATABASE_URL` | **Sensitive** | SaaS persistence | *(memory locally)* | PostgreSQL connection string (`users`, `sessions`, `sender_configs`, `api_keys`, `otp_logs`, `audit_logs`). Auto-detects `POSTGRES_URL` and `POSTGRES_PRISMA_URL` as fallbacks. Remote connections enforce `rejectUnauthorized: true` by default. |
| `DATABASE_CA_CERT` | Config | Optional | *(system CA)* | Optional PEM (or base64 PEM) CA certificate for remote PostgreSQL TLS verification (e.g., Supabase SSL root cert). |
| `DATABASE_SSL_INSECURE` | Config | Optional | `false` | Set `true` only if a legacy remote PostgreSQL server uses an unverified self-signed certificate. Not recommended for production. |

---

## Deliverability & Gmail Guardrails

| Variable | Vercel Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `TRACK_OPENS` | Config | No | `false` | Keeps 1×1 open-tracking pixel disabled by default for Primary Inbox placement. |
| `REQUIRE_BUSINESS_GMAIL` | Config | No | `true` in prod, `false` in dev | Hard-blocks `@gmail.com` / `@googlemail.com` senders. |
| `PERSONAL_GMAIL_DAILY_LIMIT` | Config | No | `0` in prod, **`25`** in dev | Rolling 24h cap per personal `@gmail.com` sender (`0` disables cap when personal Gmail is allowed). Saving personal Gmail on `/keys` also requires explicit risk consent. |
| `SENDER_FAIL_RATE_THRESHOLD` | Config | No | `0` *(disabled)* | Auto-pause a sender when failure ratio (`0.0`–`1.0`) is reached over >= 10 sends. |

---

## Rate Limits, Quotas & Anti-Phishing Controls

| Variable | Vercel Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `RECIPIENT_SEND_LIMIT` | Config | No | `10` | Cross-sender per-recipient send cap per window (`0` disables). Uses Gmail dot/`+suffix` normalized keys. |
| `RECIPIENT_SEND_WINDOW_MS` | Config | No | `900000` *(15m)* | Window in milliseconds for `RECIPIENT_SEND_LIMIT`. |
| `GLOBAL_DAILY_SEND_LIMIT` | Config | No | `1000` | Global daily send cap across all senders and recipients (`0` disables). |
| `PREVIEW_RATE_LIMIT` / `PREVIEW_RATE_WINDOW_MS` | Config | No | `60` / `900000` *(15m)* | Per-IP rate limit on `POST /api/preview` (`0` disables). |
| `DELIVERABILITY_RATE_LIMIT` / `DELIVERABILITY_RATE_WINDOW_MS` | Config | No | `30` / `900000` *(15m)* | Per-IP rate limit on `POST /api/deliverability/check` (`0` disables). |
| `REQUIRE_API_KEY` | Config | No | `true` on Vercel, `false` locally | Requires `X-API-Key` (SaaS user key or `STATIC_API_KEY`) on `/otp/send` and `/otp/verify`. |
| `STATIC_API_KEY` | **Sensitive** | No | *(none)* | Optional shared static API key for single-tenant self-hosted deployments with `REQUIRE_API_KEY=true`. |
| `REQUIRE_VERIFIED_ACCOUNT` | Config | No | `true` on Vercel, `false` locally | Requires SaaS accounts to verify email before creating keys, saving senders, or sending OTPs. |
| `USER_NEW_DAILY_LIMIT` / `USER_DAILY_LIMIT` | Config | No | `100` / `500` | Tiered daily send quota per SaaS user (new vs. established accounts >= `USER_ESTABLISHED_DAYS`, default `7`). |
| `USER_NEW_HOURLY_LIMIT` / `USER_HOURLY_LIMIT` | Config | No | `20` / `100` | Tiered hourly burst quota per SaaS user. |
| `MAX_SENDERS_PER_ACCOUNT` / `MAX_API_KEYS_PER_ACCOUNT` | Config | No | `3` / `5` | Maximum saved senders and active API keys per SaaS account (`0` disables). |
| `ALLOW_CUSTOM_HTML_LINKS` | Config | No | `false` | By default `<a>` and `<img>` are stripped from `custom_html`. Set `true` to allow `https://` links restricted to the sender's domain. |
| `ALLOW_TEXT_URLS` | Config | No | `false` | By default URLs (`http://`, `https://`, `www.`) are rejected in `subject`, `message`, and `footer`. |
| `BLOCKED_SENDERS` | Config | No | *(none)* | Comma-separated sender blocklist (`spam@bad.com,@blockeddomain.com`). |
| `ACCOUNT_AUTO_SUSPEND_FAIL_RATE` | Config | No | `0` *(disabled)* | Auto-suspend a SaaS account (and revoke all sessions) if failure ratio crosses threshold over >= 10 sends. |

---

## OAuth & System Verification Mail *(Optional SaaS)*

| Variable | Vercel Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `GOOGLE_CLIENT_ID` | Config | Optional | *(none)* | Google OAuth 2.0 Web Client ID (callback: `<BASE_URL>/auth/google/callback`). |
| `GOOGLE_CLIENT_SECRET` | **Sensitive** | Optional | *(none)* | Google OAuth 2.0 Client Secret. |
| `GITHUB_CLIENT_ID` | Config | Optional | *(none)* | GitHub OAuth App Client ID (callback: `<BASE_URL>/auth/github/callback`). |
| `GITHUB_CLIENT_SECRET` | **Sensitive** | Optional | *(none)* | GitHub OAuth App Client Secret. |
| `SYSTEM_SMTP_USER` | Config | Required for email verification & password reset | *(none)* | System Google Workspace mailbox used by `POST /auth/verify-email/send` and `POST /auth/password-reset/request`. Without it and `SYSTEM_SMTP_PASS`, both endpoints return `503`. |
| `SYSTEM_SMTP_PASS` | **Sensitive** | Optional | *(none)* | 16-letter App Password for `SYSTEM_SMTP_USER`. |
| `TURNSTILE_SITE_KEY` | Config | Optional | *(none)* | Cloudflare Turnstile widget site key. Turnstile on `/signup` activates only when both site key and secret key are set. |
| `TURNSTILE_SECRET_KEY` *(or `TURNSTILE_SECRET`)* | **Sensitive** | Optional | *(none)* | Cloudflare Turnstile server-side secret key verified against `challenges.cloudflare.com/turnstile/v0/siteverify`. |
| `TURNSTILE_HOSTNAMES` | Config | Optional | `BASE_URL` host | Comma-separated expected frontend hostnames for Turnstile `siteverify` validation (do not include `localhost` in production). |
