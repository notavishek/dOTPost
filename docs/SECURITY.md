<p align="center">
  <a href="../README.md">Overview</a> &nbsp;·&nbsp;
  <a href="USAGE_GUIDE.md">Usage Guide</a> &nbsp;·&nbsp;
  <a href="API_REFERENCE.md">API Reference</a> &nbsp;·&nbsp;
  <strong>Security</strong> &nbsp;·&nbsp;
  <a href="DNS_DELIVERABILITY.md">Deliverability</a> &nbsp;·&nbsp;
  <a href="DEPLOYMENT.md">Deployment</a> &nbsp;·&nbsp;
  <a href="ENV_REFERENCE.md">Env Reference</a>
</p>

# Security Architecture

Security is enforced at every layer of **dOTPost** — from cold-start environment validation to atomic Redis Lua verification and strict HTML sanitization. Every control below is covered by automated regression tests in [`test/`](../test/) (**101 passing tests**).

---

## 1. Production Cold-Fail (`assertProductionEnv`)

When running on Vercel (`VERCEL=1`) or with `NODE_ENV=production`, **dOTPost refuses to start** if any required secret is missing or weak:

- `OTP_SECRET` — Mandatory, **>= 32 characters** (`openssl rand -hex 32`).
- `DASHBOARD_PASSWORD` — Mandatory.
- `JWT_SECRET` — Mandatory when `ENABLE_AUTH !== 'false'`, **>= 32 characters**.
- `ENCRYPTION_KEY` — Mandatory when `ENABLE_AUTH !== 'false'`, **>= 32 characters**, decoupled from `JWT_SECRET` so rotating JWT signing keys never breaks encrypted App Passwords.
- `UPSTASH_REDIS_REST_URL` & `UPSTASH_REDIS_REST_TOKEN` — Mandatory on Vercel (in-memory storage stays permitted for local development).

---

## 2. Challenge-Bound Atomic OTP Cryptography

- **Random generation:** 6-digit codes generated with `crypto.randomInt(100000, 1000000)` and paired with a random 128-bit `challenge_id` (`crypto.randomBytes(16).toString('hex')`).
- **Context-bound HMAC-SHA256:** Stored digest is `HMAC-SHA256(OTP_SECRET, [challenge_id, normSender, normRecipient, purpose, tenantId, code])`. Plain-text OTP codes are **never stored** in Redis, PostgreSQL, or logs.
- **Zero TOCTOU Race Condition:**
  - On Upstash Redis, `POST /otp/verify` executes a **single atomic Lua `EVAL` script** that checks expiry, compares the HMAC digest, increments `attempts`, and deletes the key on success or when `attempts >= 5`.
  - Tested with **20 parallel concurrent verify requests** — at most **1** can ever succeed, and attempt counts never exceed 5.
- **No Oracle / Enumeration Leaks:**
  - Missing, expired, wrong-code, and wrong-challenge verification attempts return **one identical response**: `400 { "verified": false, "error": "Invalid or expired OTP" }` (no `attempts_left` leaked).
  - Guesses with an unknown `challenge_id` or mismatched target **never count** toward any recipient's 24-hour lockout (preventing third-party lockout DoS).
- **Redacted Previews:** Dashboard logs store an HTML preview rendered with `••••••` in place of the real code.

---

## 3. Shared-Store Atomic Sliding-Window Rate Limits & Abuse Controls

All rate limits, quotas, and lockouts run inside the shared store using **sliding windows** (preventing fixed-window boundary bursts): atomic Redis sorted-set (`ZSET`) Lua `EVAL` scripts on Upstash (`sw:*` keys with atomic `ZREVRANGE`/`ZREM` release support), and synchronous sliding-window timestamp logs locally:

| Control | Default Limit | Scope |
| --- | --- | --- |
| Global OTP IP limit | **100 req / 15 min** | Per client IP on `/otp/*` |
| Per-sender + recipient send limit | **5 sends / 15 min** | Scoped per `tenantId:normSender:normRecipient` |
| Cross-sender per-recipient send limit | **10 sends / 15 min** | Shared `normRecipient` cap (held atomically, released on rejected/failed sends) (`RECIPIENT_SEND_LIMIT`) |
| Global daily send cap | **1,000 sends / 24h** | Held atomically pre-SMTP and released on rejected/failed sends (`GLOBAL_DAILY_SEND_LIMIT`) |
| Brute-force failure lockout | **15 wrong guesses / 24h** | Scoped per `tenantId:normSender:normRecipient` (resets on valid verify) |
| Auth endpoint limit | **15 attempts / 15 min** | Per IP **and** per email on `/auth/*` |
| Dashboard & `X-Admin-Password` limit | **15 attempts / 15 min** | Per IP on `/api/dashboard/login` and `/api/admin/*` header auth |
| Template preview limit | **60 req / 15 min** | Per IP on `POST /api/preview` (`PREVIEW_RATE_LIMIT`) |
| Deliverability check limit | **30 req / 15 min** | Per IP on `POST /api/deliverability/check` (`DELIVERABILITY_RATE_LIMIT`) |
| Personal `@gmail.com` daily cap | **`0` (blocked) in prod / `25` in dev** | Per normalized personal Gmail sender |
| SaaS per-account tiered quota | **20/hr, 100/day** (new) → **100/hr, 500/day** (after 7 days) | Per SaaS user (`MAX_SENDERS_PER_ACCOUNT=3`, `MAX_API_KEYS_PER_ACCOUNT=5`) |

### Gmail Dot & `+suffix` Limit Normalization
For rate-limit and lockout keys **only** (never for SMTP delivery):
- All addresses are lowercased.
- For `@gmail.com` and `@googlemail.com`, dots (`.`) and `+suffix` tags are stripped from the local part and `googlemail.com` is unified to `gmail.com` (so `a.b+1@gmail.com` and `ab+2@googlemail.com` share the exact same flood counter while delivering to the original address).

---

## 4. Phishing & Open-Relay Protection

- **API Key Gate (`REQUIRE_API_KEY`):** Mandatory on Vercel (`true` by default); optional locally or backed by `STATIC_API_KEY` on self-hosted servers.
- **Verified Signup (`REQUIRE_VERIFIED_ACCOUNT`):** Mandatory on Vercel — new email signups must verify their account email via OTP before creating API keys, saving senders, or sending OTPs (Google and GitHub OAuth accounts with verified emails are marked verified automatically). Optional DNS TXT sender-domain verification is available via `POST /api/senders/:id/verify-domain`.
- **Strict `sanitize-html` Allowlist:**
  - Replaces regex filtering with `sanitize-html` enforcing strict allowlists for tags, attributes, URL schemes (`https`, `mailto`), and inline CSS properties.
  - Strips `<script>`, `<iframe>`, `<object>`, `<embed>`, `<svg>`, `<math>`, `<form>`, `<style>`, `<meta>`, `<base>`, `<link>`, `<noscript>`, `on*` handlers, encoded `javascript:`/`data:` URIs, and CSS `expression()`.
  - **Anti-Phishing Defaults:** `<a>` and `<img>` in `custom_html` are stripped (`ALLOW_CUSTOM_HTML_LINKS=false`) and URLs in `subject`/`message`/`footer` are rejected (`ALLOW_TEXT_URLS=false`). When links are explicitly enabled, `href`/`src` are restricted to `https://` on the sender's own domain.
- **Kill Switches & Auto-Suspension:**
  - `BLOCKED_SENDERS` blocks individual addresses (`bad@example.com`) or whole domains (`@bad.com`).
  - `POST /api/admin/users/:id/suspend` immediately revokes all sessions and blocks JWTs and API keys (`403 ACCOUNT_SUSPENDED`).
  - `ACCOUNT_AUTO_SUSPEND_FAIL_RATE` and `SENDER_FAIL_RATE_THRESHOLD` automatically pause or suspend abusive senders with high bounce/failure ratios.

---

## 5. Authentication, OAuth & Encryption at Rest

- **Passwords:** Hashed with **Argon2id** (`@node-rs/argon2`). Signup enforces 5 constraints (10+ chars, uppercase, lowercase, number, symbol).
- **Sessions:** Short-lived **15-minute HS256 JWT** access cookies + **14-day rotating one-time refresh tokens** (hashed in DB; reusing a rotated token revokes every session for that user). Cookies use `HttpOnly; SameSite=Strict; Path=/` (and `Secure` over HTTPS).
- **OAuth 2.0 & Pre-Registration Protection:** Google OAuth uses **PKCE (`S256`)** + state cookie validation; GitHub OAuth requires a verified primary email. If an OAuth login matches an existing **unverified** pre-registered account, dOTPost deletes that unverified account (wiping its password, sessions, pre-issued JWTs via a brand-new user ID, API keys, and saved senders) before issuing a clean verified session.
- **Email Verification & Password Reset Integrity:** Both `POST /auth/verify-email/send` and `POST /auth/password-reset/request` strictly require server-configured `SYSTEM_SMTP_USER` / `SYSTEM_SMTP_PASS` (using `requireTLS: true` and explicit SMTP timeouts) and never accept caller-supplied SMTP credentials. Account email verification uses the same atomic `challenge_id` flow (`purpose: "verify-email"`, max 5 attempts, 5-minute TTL, identical generic error for wrong/missing/expired codes). Password reset builds links strictly from `BASE_URL` (returning `503` if unset, ignoring `Host`/`X-Forwarded-Host`), uses 256-bit random tokens stored exclusively as SHA-256 hashes (30-minute expiry, atomic single-use consumption), dispatches lookup and SMTP delivery via `@vercel/functions` `waitUntil` so known and unknown emails return identically without an SMTP timing oracle while still delivering reliably on Vercel, rate-limits by both IP and email, and on completion increments `users.token_version` and revokes every refresh session, access JWT, and API key for that user.
- **API Key Least Privilege:** `X-API-Key` credentials can only send/verify OTPs (`/otp/send`, `/otp/verify`) and read scoped logs (`/api/dashboard/logs`). Account, sender, and API key management (`/api/keys`, `/api/senders`, `/auth/me`, `/auth/verify-email/*`) strictly require an interactive user session (`403 SESSION_AUTH_REQUIRED`).
- **Database TLS Verification:** Remote PostgreSQL connections enforce `rejectUnauthorized: true` by default (optional custom CA via `DATABASE_CA_CERT`).
- **Saved Sender Passwords:** Encrypted with **AES-256-GCM** using dedicated `ENCRYPTION_KEY` (random 12-byte IV + 16-byte authentication tag per write). Never returned by any API endpoint.
- **API Keys:** Generated with 192 bits of entropy (`otp_live_…`), displayed once at creation, and stored exclusively as SHA-256 hashes.
- **Signup Bot Protection (Optional Cloudflare Turnstile):** Enabled automatically when both `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` (or `TURNSTILE_SECRET`) are set. `POST /auth/signup` verifies `cf-turnstile-response` server-side against `https://challenges.cloudflare.com/turnstile/v0/siteverify`, checking `success === true`, `action === "signup"`, and expected hostnames (failing closed on network/HTTP errors).
- **Headers & CSP:**
  ```text
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'
  ```
  *(When Turnstile is enabled—and on `/signup` in `vercel.json`—CSP additionally permits `https://challenges.cloudflare.com` in `script-src`, `frame-src`, and `connect-src`.)*
- **Multi-Tenant Isolation & Self-Hosted Default-Deny Logs:** Every database query for senders, API keys, and logs filters strictly by `user_id` (and Supabase PostgreSQL schemas enable Row-Level Security). Self-hosted logs are **never** public by default — exposing unauthenticated local logs requires an explicit `ALLOW_PUBLIC_DASHBOARD=true` opt-in (always ignored on Vercel, `NODE_ENV=production`, or whenever `DASHBOARD_PASSWORD` is set).
