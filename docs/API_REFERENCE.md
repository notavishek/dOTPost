<p align="center">
  <a href="../README.md">Overview</a> &nbsp;·&nbsp;
  <a href="USAGE_GUIDE.md">Usage Guide</a> &nbsp;·&nbsp;
  <strong>API Reference</strong> &nbsp;·&nbsp;
  <a href="SECURITY.md">Security</a> &nbsp;·&nbsp;
  <a href="DNS_DELIVERABILITY.md">Deliverability</a> &nbsp;·&nbsp;
  <a href="DEPLOYMENT.md">Deployment</a> &nbsp;·&nbsp;
  <a href="ENV_REFERENCE.md">Env Reference</a>
</p>

# API Reference

All API endpoints return JSON. All `POST` endpoints require `Content-Type: application/json` (`415 Unsupported Media Type` otherwise).

**Base URLs:**
- Hosted SaaS: `https://dotpost.asf.run`
- Local self-hosted: `http://localhost:3000`

---

## 1. Core OTP Endpoints

> **Authentication:**
> - **Hosted SaaS (`REQUIRE_API_KEY=true`):** Pass `X-API-Key: otp_live_…` (or an authenticated user session cookie).
> - **Self-Hosted (`REQUIRE_API_KEY=false`):** No auth header required unless `STATIC_API_KEY` is configured.

### `POST /otp/send`

Generates a 6-digit OTP, creates a challenge-bound HMAC record (5-minute TTL, max 5 attempts), and sends the email via Gmail STARTTLS (port 587, IPv4).

**Request Body:**

| Field | Type | Required | Constraints / Default |
| --- | --- | --- | --- |
| `email` | `string` | **Yes** | Valid recipient email (<= 254 chars, rejects whitespace/quotes/angle brackets). |
| `smtp_user` | `string` | **Yes** | Sender Gmail / Google Workspace address. |
| `smtp_pass` | `string` | Conditional | 16-letter Google App Password (spaces stripped). **Optional** when authenticated via `X-API-Key` / session and `smtp_user` is saved in `/keys`. |
| `app_name` | `string` | No | `1–50` chars, starts with alphanumeric. Defaults to `otp.config.json` (`OTP Service`). |
| `purpose` | `string` | No | `1–40` chars (`[a-z0-9_.-]`). Defaults to `"login"`. Must match on `/otp/verify`. |
| `template_id` | `string` | No | One of the 12 built-in template IDs or `"custom"`. Default: `"minimal-light"`. |
| `custom_html` | `string` | When `template_id="custom"` | Max `10,000` chars. Must include `{code}`. Sanitized via `sanitize-html`. |
| `subject` | `string` | No | Max `150` chars. Supports `{app}`. URLs blocked unless `ALLOW_TEXT_URLS=true`. |
| `message` | `string` | No | Max `1,000` chars. Supports `{app}`. |
| `footer` | `string` | No | Max `500` chars. Supports `{app}`. |
| `tags` | `string[]` | No | Up to `5` tags (`<= 30` chars each) for filtering in `/dashboard`. |
| `track_opens` | `boolean` | No | Defaults to server `TRACK_OPENS` (`false`). |

**Success Response (`200 OK`):**
```json
{
  "success": true,
  "message": "OTP sent",
  "challenge_id": "a9f4c821e3b74d92b6c1e8f0a2d4c6e8"
}
```

**Error Responses:**
- `400` — Invalid input, `BUSINESS_GMAIL_REQUIRED`, or custom HTML missing `{code}`.
- `401` — Missing/invalid `X-API-Key`, or `SMTP authentication failed`.
- `403` — `EMAIL_NOT_VERIFIED`, `ACCOUNT_SUSPENDED`, or `SENDER_BLOCKED`.
- `429` — Rate limit / quota / lockout exceeded (`Retry-After` header set). Codes include `PERSONAL_GMAIL_LIMIT`, `ACCOUNT_QUOTA_EXCEEDED`, `SENDER_PAUSED`.
- `500` — SMTP delivery failure (nothing stored as an active challenge).

---

### `POST /otp/verify`

Atomically checks the 6-digit code, increments attempt count (max 5), and consumes/deletes the challenge in a single indivisible step.

**Request Body:**

```json
{
  "email": "user@example.com",
  "smtp_user": "no-reply@yourdomain.com",
  "code": "482917",
  "challenge_id": "a9f4c821e3b74d92b6c1e8f0a2d4c6e8",
  "purpose": "login"
}
```

**Responses:**
- **Valid (`200 OK`):**
  ```json
  { "verified": true }
  ```
- **Wrong, expired, or unknown `challenge_id` (`400 Bad Request` — identical response to prevent oracle leaks):**
  ```json
  { "verified": false, "error": "Invalid or expired OTP" }
  ```
- **Locked after 15 failures in 24h (`429 Too Many Requests`):**
  ```json
  { "verified": false, "error": "Too many failed attempts. Please try again later." }
  ```

---

## 2. Built-In Template IDs

| `template_id` | Display Name | Category |
| --- | --- | --- |
| `minimal-light` | Clean Minimal *(default)* | Minimal |
| `modern-card` | Modern Indigo | SaaS |
| `dark-mode` | Midnight Dark | Modern |
| `corporate-blue` | Enterprise Blue | Business |
| `emerald-trust` | Emerald Security | Security |
| `sunset-warm` | Sunset Coral | Friendly |
| `terminal-dev` | Developer Terminal | Developer |
| `split-header` | Split Accent | Editorial |
| `soft-pastel` | Soft Lavender | Friendly |
| `high-contrast` | High-Contrast Bold | Accessible |
| `receipt-style` | Ticket / Receipt | Minimal |
| `compact-clean` | Compact Quick-Read | Minimal |
| `custom` | Custom HTML *(requires `custom_html`)* | Custom |

---

## 3. Health, Templates & Deliverability Endpoints

| Method & Path | Request Body / Query | Response |
| --- | --- | --- |
| `GET /health` | — | `200 { "status": "ok" }` |
| `GET /api/state` | — | Default template, 12 templates metadata, server policy (`requireBusinessGmail`, `personalGmailDailyLimit`, `trackOpens`), and recommended DNS records. |
| `GET /api/templates` | — | `200 { "templates": [...], "defaultCustomHtml": "..." }` |
| `POST /api/preview` | `{ "template": { "appName", "subject", "message", "footer", "templateId", "customHtml" } }` | Rendered `{ subject, html, text, deliverability }` using sample code `482917`. Per-IP rate-limited (default 60/15m). |
| `POST /api/deliverability/check` | `{ "domain"?: "yourdomain.com", "template"?: { ... } }` | Live SPF/DKIM/DMARC DNS score (`0–100`) and/or template spam-trigger audit (`grade`, `score`, `warnings`). Per-IP rate-limited (default 30/15m). |

---

## 4. Authentication & OAuth Endpoints *(SaaS Track)*

Session cookies are set with `HttpOnly; SameSite=Strict; Path=/` (plus `Secure` over HTTPS).

| Method & Path | Body / Query | Description |
| --- | --- | --- |
| `GET /auth/providers` | — | Returns `{ authEnabled, email, google, github, turnstile: { enabled, siteKey } }`. |
| `POST /auth/signup` | `{ "email", "password", "cf-turnstile-response"?: "..." }` | Creates Argon2id user (password >= 10 chars with upper, lower, digit, symbol), verifies Turnstile server-side when configured, and issues access (15m) + refresh (14d) cookies. |
| `POST /auth/login` | `{ "email", "password", "cf-turnstile-response"?: "..." }` | Authenticates user (`403 ACCOUNT_SUSPENDED` if suspended), verifies Turnstile server-side (`action: "login"`) when configured, and sets session cookies. |
| `POST /auth/refresh` | `{}` | Rotates one-time refresh token. Replay of an already-used token revokes all user sessions. |
| `POST /auth/logout` | `{}` | Revokes current session and clears cookies. |
| `GET /auth/me` | — | Returns current authenticated user profile (`401` if unauthenticated). |
| `POST /auth/verify-email/send` | `{}` | Sends a 6-digit verification code to the signed-in user via `SYSTEM_SMTP_*` and returns `{ success, message, challenge_id }`. |
| `POST /auth/verify-email/confirm` | `{ "code", "challenge_id" }` | Atomically verifies the challenge (max 5 attempts, 5-minute TTL) and marks `email_verified = true`. Returns one generic `400 { "verified": false, "error": "Invalid or expired OTP" }` for wrong, missing, or expired codes. |
| `POST /auth/password-reset/request` | `{ "email" }` | Sends a link-free 6-digit password reset OTP strictly via `SYSTEM_SMTP_*` (`503` if unconfigured) inside a `waitUntil` background task. Rate-limited by IP and email; returns identical `{ ok, message, challenge_id }` shape with uniform timing whether or not the account exists. |
| `POST /auth/password-reset/confirm` | `{ "email", "code", "challenge_id", "password" }` | Validates all 5 password constraints, atomically verifies the 5-minute / 5-attempt challenge, updates the Argon2id hash, and immediately revokes all refresh sessions, access tokens (`token_version`), and API keys. |
| `GET /auth/google` & `/auth/google/callback` | — | Google OAuth 2.0 PKCE (`S256`) sign-in / sign-up flow. |
| `GET /auth/github` & `/auth/github/callback` | — | GitHub OAuth sign-in / sign-up flow (requires verified primary email). |

---

## 5. Saved Senders & API Keys *(SaaS Track, Authenticated User)*

| Method & Path | Body | Description |
| --- | --- | --- |
| `GET /api/senders` | — | Lists the signed-in user's saved sender configs (never returns plaintext or encrypted App Passwords). |
| `POST /api/senders` | `{ "email", "smtp_pass", "acknowledge_personal_gmail_risk"?: true }` | Encrypts and stores a sender's 16-letter App Password (`AES-256-GCM`). Personal `@gmail.com` requires `acknowledge_personal_gmail_risk: true` when permitted (`400 PERSONAL_GMAIL_CONSENT_REQUIRED`). |
| `POST /api/senders/:id/verify-domain` | `{}` | Verifies ownership of the sender's domain via `_otp-verify.<domain>` DNS TXT record. |
| `DELETE /api/senders/:id` | — | Deletes a saved sender belonging to the current user (`404` for other users). |
| `GET /api/keys` | — | Lists active API keys (`id`, `name`, `prefix`, `last_used_at`, `created_at`). |
| `POST /api/keys` | `{ "name" }` | Creates a new `otp_live_…` API key and returns the full key **once**. |
| `DELETE /api/keys/:id` | — | Immediately revokes the API key. |

---

## 6. Monitoring Dashboard & Admin Endpoints

| Method & Path | Auth | Description |
| --- | --- | --- |
| `GET /api/dashboard/status` | Optional | Returns `{ enabled, mode, authEnabled, requiresAuth, authenticated, policy, user }`. |
| `POST /api/dashboard/login` | Public (rate-limited) | `{ "password" }` — Authenticates self-hosted / instance admin using `DASHBOARD_PASSWORD`. |
| `POST /api/dashboard/logout` | Cookie | Clears admin dashboard session cookie. |
| `GET /api/dashboard/logs` | User or Admin | Query params: `limit`, `offset`, `status`, `from`, `search`, `tag`, `days` (`1`–`7`). Strictly scoped to `req.user.id` in SaaS mode. |
| `GET /api/dashboard/logs/:id` | User or Admin | Full delivery trace events + redacted HTML preview (`••••••`). Returns `404` for other tenants. |
| `POST /api/admin/users/:id/suspend` | Admin (`DASHBOARD_PASSWORD` cookie or `X-Admin-Password`) | `{ "reason"?: "..." }` — Suspends account, revokes all sessions, immediately blocks API keys & JWTs. |
| `POST /api/admin/users/:id/unsuspend` | Admin | Re-enables a suspended account. |
