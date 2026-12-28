<p>
  <img src="public/logo.png" alt="dOTPost" height="44" />
</p>

A free, open-source **Email OTP (One-Time Password) verification microservice** built with **one codebase for two deployment tracks**:

1. **Open-Source Self-Hosted:** Clone → `npm install` → `npm start` (or Docker) on localhost, VPS, or Cloud Run. Zero user accounts required; per-sender monitoring dashboards protected by `DASHBOARD_PASSWORD`.
2. **Vercel-Managed SaaS:** One-click Vercel deploy with **Argon2id + JWT + rotating refresh sessions**, encrypted per-user sender configs, `otp_live_...` API keys, anti-phishing & quota controls, and user-scoped per-email dashboards backed by Upstash Redis + PostgreSQL.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-20.12+-green.svg)](https://nodejs.org)
[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fnotavishek%2FdOTPost&env=OTP_SECRET,DASHBOARD_PASSWORD,JWT_SECRET,ENCRYPTION_KEY,UPSTASH_REDIS_REST_URL,UPSTASH_REDIS_REST_TOKEN,DATABASE_URL,REQUIRE_BUSINESS_GMAIL,PERSONAL_GMAIL_DAILY_LIMIT,TRACK_OPENS)

---

## 1. What This Is

- **Core OTP API (`/otp/send`, `/otp/verify`)** — Challenge-bound, framework-light Express 5 + Nodemailer core identical across both tracks.
- **12+ Email Template Studio (`/`)** — 12 inline-CSS Gmail/Outlook/Apple Mail safe templates plus `sanitize-html` allowlisted Custom HTML (`{code}`, `{app}`, `{message}`, `{footer}`), multi-sender code generator, and live preview.
- **Per-Email Monitoring Dashboards (`/dashboard`)** — Separated per sender email (`/dashboard` directory → `/dashboard?email=no-reply@yourdomain.com`) with event timelines, redacted email previews (`••••••`), and strict multi-tenant scoping in SaaS mode.

---

## 2. Security Model

- **Production Cold-Fail (`assertProductionEnv`):** On Vercel **or** `NODE_ENV=production`, the app refuses to start without `OTP_SECRET` (32+ chars), `DASHBOARD_PASSWORD`, and (when auth is enabled) `JWT_SECRET` (32+ chars) and a separate `ENCRYPTION_KEY` (32+ chars). On Vercel, `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` are also mandatory (memory storage remains allowed locally).
- **Challenge-Bound Atomic OTP Verification:**
  - `POST /otp/send` returns a random 128-bit `challenge_id` and binds the stored **HMAC-SHA256** digest to `[challenge_id, sender, recipient, purpose, tenant, code]`.
  - `POST /otp/verify` **requires** `challenge_id` and runs check, attempt counting (max **5 attempts** per challenge), and consumption in **one atomic operation** (Redis Lua `EVAL` script on Upstash; synchronous atomic step in memory).
  - Missing, expired, and wrong codes return the **exact same response** (`400 { verified: false, error: "Invalid or expired OTP" }`, no `attempts_left`).
  - Guesses with an unknown `challenge_id` or cross-target challenge never count toward any recipient's lockout.
- **Shared-Store Atomic Rate Limits & Abuse Controls:**
  - All IP, auth, dashboard login, send, quota, and lockout counters run in the shared store using atomic Redis Lua `EVAL` (`INCR` + `PEXPIRE` + self-healing `PTTL`).
  - Limit & lockout keys normalize emails (lowercase; for `gmail.com`/`googlemail.com`, strips dots `.` and `+suffix`), while SMTP delivery always sends to the original address.
  - Defaults: **100 req/15m** per IP on `/otp/*`, **5 sends/15m** per sender+recipient, **10 sends/15m** per recipient across all senders, **1,000 sends/24h** global daily cap, **15 failures/24h** lockout, **15 attempts/15m** per IP + per email on `/auth/*`.
- **Phishing & Open-Relay Protection:**
  - **API Keys (`REQUIRE_API_KEY`):** Mandatory on Vercel by default (optional locally; self-hosters can set `REQUIRE_API_KEY=true` + `STATIC_API_KEY`).
  - **Verified Signup (`REQUIRE_VERIFIED_ACCOUNT`):** Mandatory on Vercel by default — SaaS users must verify their account email via OTP before creating API keys, saving senders, or sending OTPs; optional DNS TXT domain verification via `POST /api/senders/:id/verify-domain`.
  - **Per-Account Tiered Quotas:** New SaaS accounts start at `20/hr`, `100/day`, max `3` senders, max `5` API keys (automatically raising to `100/hr`, `500/day` after 7 days, or admin-configured `users.daily_quota`).
  - **Strict HTML & Anti-Phishing Allowlist (`sanitize-html`):** Custom HTML uses `sanitize-html` with strict tag, attribute, URL scheme (`https`/`mailto`), and CSS property allowlists. `<a>` and `<img>` in `custom_html` and URLs in `subject`/`message`/`footer` are blocked by default (`ALLOW_CUSTOM_HTML_LINKS=false`, `ALLOW_TEXT_URLS=false`); when links are explicitly enabled, `href`/`src` are restricted to `https://` on the sender's domain.
  - **Account Suspension & Kill Switches:** Self-hosted `BLOCKED_SENDERS` list (`user@domain` or `@domain`), admin suspend/unsuspend endpoints (`POST /api/admin/users/:id/suspend` & `/unsuspend`) that immediately revoke sessions and block API keys/JWTs (`403 ACCOUNT_SUSPENDED`), plus optional auto-suspend on high failure rate (`ACCOUNT_AUTO_SUSPEND_FAIL_RATE`).
- **Authentication & Encryption:** Argon2id (`@node-rs/argon2`), 15-min HS256 JWTs, rotating one-time 14-day refresh tokens (replay revokes all sessions), `HttpOnly; Secure; SameSite=Strict` cookies, AES-256-GCM encrypted saved App Passwords using dedicated `ENCRYPTION_KEY`, and SHA-256 hashed API keys.

---

## 3. Primary-Inbox Deliverability

### Google Workspace Required for Production

Personal `@gmail.com` mailboxes have a 500/day web ceiling and much stricter external SMTP throttling (~100/day max, with 12–24h `550 5.4.5` lockouts, security challenges, or account flagging possible even well below any daily cap due to burst speed, cloud IPs, new account age, or recipient bounces) and no custom-domain authentication. In production (`VERCEL=1` or `NODE_ENV=production`), `REQUIRE_BUSINESS_GMAIL` defaults to **`true`** and `PERSONAL_GMAIL_DAILY_LIMIT` defaults to **`0`** (hard block). In local/dev mode the default daily cap is **`25`**, and saving a personal `@gmail.com` sender via `/keys` or `POST /api/senders` requires explicit acknowledgment (`acknowledge_personal_gmail_risk: true`) that `dOTPost` is not responsible if Google throttles, locks, flags, or suspends the account.

### Required DNS Records for Your Sender Domain

```text
SPF:    v=spf1 include:_spf.google.com ~all
DKIM:   (Generate in Google Admin Console -> Gmail -> Authenticate email, add TXT at google._domainkey.yourdomain.com)
DMARC:  v=DMARC1; p=quarantine; rua=mailto:dmarc-reports@yourdomain.com
```

### Content & Reputation Controls

- **No open-tracking pixel by default:** `TRACK_OPENS=false` everywhere unless explicitly enabled.
- **Plain-text + inline-CSS HTML:** Every template sends both `text` and `html` parts.
- **Deliverability Inspector:** Call `POST /api/deliverability/check` to validate SPF/DKIM/DMARC records and score templates for spam triggers.
- **Reputation Monitoring:** Register your domain with [Google Postmaster Tools](https://postmaster.google.com) and optionally set `SENDER_FAIL_RATE_THRESHOLD=0.5`.

See [docs/DNS_DELIVERABILITY.md](docs/DNS_DELIVERABILITY.md) for the full checklist.

---

## 4. Self-Host (Track A — Open Source)

### Run Directly with Node.js (>= 20.12)

```bash
git clone https://github.com/notavishek/dOTPost.git
cd dOTPost
cp .env.example .env
# Edit .env: set OTP_SECRET, DASHBOARD_PASSWORD, JWT_SECRET, ENCRYPTION_KEY, TRACK_OPENS=false
npm install
npm start
```

> On Windows PowerShell, use `npm.cmd` if script execution is restricted.

### Run with Docker

```bash
cp .env.example .env
docker compose -f docker/docker-compose.yml up --build -d
```

- Setup & Template Studio: `http://localhost:3000`
- Per-Email Monitoring Dashboards: `http://localhost:3000/dashboard`

---

## 5. Vercel SaaS (Track B — Hosted Multi-Tenant)

1. Provision **Upstash Redis** (`UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`) and **PostgreSQL** (`DATABASE_URL` — Vercel Postgres, Neon, or Supabase).
2. Apply SQL migrations:
   ```bash
   psql "$DATABASE_URL" -f docs/migrations/001_init.sql
   psql "$DATABASE_URL" -f docs/migrations/002_phase5_security.sql
   ```
3. Click **Deploy with Vercel** above and set required env vars: `OTP_SECRET`, `DASHBOARD_PASSWORD`, `JWT_SECRET`, `ENCRYPTION_KEY`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `DATABASE_URL`, `REQUIRE_BUSINESS_GMAIL=true`, `PERSONAL_GMAIL_DAILY_LIMIT=0`, `TRACK_OPENS=false`, `BASE_URL`.
4. Users sign up at `/signup`, verify their account email via OTP, save encrypted sender configs, create `otp_live_...` API keys, and monitor their own per-email dashboards at `/dashboard`.

See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) and [docs/ENV_REFERENCE.md](docs/ENV_REFERENCE.md).

---

## 6. API Reference

### OTP Endpoints (`X-API-Key` required on Vercel; optional locally)

| Endpoint | Body / Response | Description |
| --- | --- | --- |
| `POST /otp/send` | Body: `{ email, smtp_user, smtp_pass?, app_name?, purpose?, template_id?, custom_html?, subject?, message?, footer?, tags?, track_opens? }` <br> Response: `{ success: true, message: "OTP sent", challenge_id }` | Sends a 6-digit OTP via Gmail STARTTLS (port 587, IPv4) and returns `challenge_id` (5-min TTL, max 5 verify attempts). SaaS callers with saved senders may omit `smtp_pass`. |
| `POST /otp/verify` | Body: `{ email, smtp_user, code, challenge_id, purpose? }` <br> Response: `200 { verified: true }` or `400 { verified: false, error: "Invalid or expired OTP" }` / `429` | Atomically checks, counts attempts (<=5), and consumes the challenge. `challenge_id` is **required**. |
| `GET /health` | `200 { status: "ok" }` | Health check. |
| `GET /api/templates` | `200 { templates, defaultCustomHtml }` | Lists all 12 built-in visual templates. |
| `POST /api/preview` | `{ template }` | Renders sandboxed HTML preview + deliverability score. |
| `POST /api/deliverability/check` | `{ domain?, template? }` | Checks SPF/DKIM/DMARC DNS records and template spam score. |

### Auth, Multi-Tenant SaaS & Admin Endpoints

| Endpoint | Description |
| --- | --- |
| `POST /auth/signup` | `{ email, password }` → creates Argon2id user, sets `HttpOnly; SameSite=Strict` JWT + refresh cookies. |
| `POST /auth/login` | `{ email, password }` → verifies credentials (blocks suspended accounts with `403`), sets session cookies. |
| `POST /auth/refresh` | Rotates one-time refresh token (replay revokes all user sessions). |
| `POST /auth/logout` | Revokes session and clears cookies. |
| `GET /auth/me` | Returns current authenticated user profile. |
| `POST /auth/verify-email/send` & `/confirm` | Dogfoods OTP verification to mark `email_verified = true`. |
| `GET / POST / DELETE /api/senders` | Manage encrypted per-user Google Workspace sender configs (includes `_otp-verify.<domain>` TXT token). |
| `POST /api/senders/:id/verify-domain` | Verifies sender domain ownership via DNS TXT record. |
| `GET / POST / DELETE /api/keys` | Create (`otp_live_...`, shown once), list, and revoke per-user API keys. |
| `POST /api/admin/users/:id/suspend` & `/unsuspend` | Admin kill switch (requires `DASHBOARD_PASSWORD` cookie or `X-Admin-Password` header); immediately revokes sessions and blocks API keys/JWTs. |

### Dashboard Endpoints

| Endpoint | Description |
| --- | --- |
| `GET /api/dashboard/status` | Returns dashboard mode (`self-hosted` or `saas`), auth status, and current user. |
| `POST /api/dashboard/login` & `/logout` | Admin `DASHBOARD_PASSWORD` session login/logout. |
| `GET /api/dashboard/logs` | Query params: `limit`, `offset`, `status`, `from`, `search`, `tag`. Scoped strictly to `req.user.id` in SaaS mode. |
| `GET /api/dashboard/logs/:id` | Event timeline + redacted HTML preview (`••••••`). Returns `404` for other users' logs. |

---

## 7. Contributing

Security and deliverability come first — **all security-sensitive PRs require review** and full `npm test` pass (**75 automated tests**). Read [CONTRIBUTING.md](CONTRIBUTING.md) before submitting changes.

## License

[MIT](LICENSE)
