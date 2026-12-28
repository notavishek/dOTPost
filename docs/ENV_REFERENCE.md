# Environment Variable Reference

| Variable | Track | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `PORT` | Self-hosted | No | `3000` | HTTP port for `npm start` / Docker |
| `OTP_SECRET` | Both | **Yes on Vercel / `NODE_ENV=production`** | Random *(dev only)* | 64-char hex HMAC key (min 32 chars, `openssl rand -hex 32`). App refuses to start in prod if missing. |
| `DASHBOARD_PASSWORD` | Both | **Yes on Vercel / `NODE_ENV=production`** | *(passwordless locally)* | Protects admin dashboard (`/dashboard`) and `/api/admin/*` endpoints. |
| `JWT_SECRET` | Both | **Yes in prod** *(unless `ENABLE_AUTH=false`)* | Derived *(dev only)* | 64-char hex signing key (min 32 chars) for 15-min HS256 access tokens. |
| `ENCRYPTION_KEY` | Both | **Yes in prod** *(unless `ENABLE_AUTH=false`)* | Derived *(dev only)* | Dedicated 64-char hex key (min 32 chars) for AES-256-GCM encryption of saved App Passwords (decoupled from `JWT_SECRET`). |
| `UPSTASH_REDIS_REST_URL` | Vercel / Serverless | **Yes on Vercel** | *(memory locally)* | Upstash Redis REST endpoint for atomic Lua `EVAL` challenges, rate limits, and lockouts. |
| `UPSTASH_REDIS_REST_TOKEN` | Vercel / Serverless | **Yes on Vercel** | *(memory locally)* | Upstash Redis REST Bearer token. |
| `DATABASE_URL` | Vercel SaaS | SaaS only | *(memory locally)* | PostgreSQL connection string (`users`, `sessions`, `sender_configs`, `api_keys`, `otp_logs`, `audit_logs`). Run `docs/migrations/001_init.sql` and `002_phase5_security.sql`. |
| `TRACK_OPENS` | Both | No | `false` | Keeps 1×1 tracking pixel disabled by default for primary-inbox deliverability. |
| `REQUIRE_BUSINESS_GMAIL` | Both | No | `true` in prod, `false` in dev | Hard-blocks `@gmail.com` / `@googlemail.com` senders. |
| `PERSONAL_GMAIL_DAILY_LIMIT` | Both | No | `0` in prod, `80` in dev | Rolling 24h cap per personal `@gmail.com` sender (`0` disables cap when personal Gmail is allowed). |
| `RECIPIENT_SEND_LIMIT` | Both | No | `10` | Cross-sender per-recipient send cap per window (`0` disables). Uses Gmail dot/`+suffix` normalized keys. |
| `RECIPIENT_SEND_WINDOW_MS` | Both | No | `900000` (15m) | Window in milliseconds for `RECIPIENT_SEND_LIMIT`. |
| `GLOBAL_DAILY_SEND_LIMIT` | Both | No | `1000` | Global daily send cap across all senders and recipients (`0` disables). |
| `REQUIRE_API_KEY` | Both | No | `true` on Vercel, `false` locally | Requires `X-API-Key` (SaaS user key or `STATIC_API_KEY`) on `/otp/send` and `/otp/verify`. |
| `STATIC_API_KEY` | Self-hosted | No | *(none)* | Optional shared static API key for single-tenant self-hosted deployments with `REQUIRE_API_KEY=true`. |
| `REQUIRE_VERIFIED_ACCOUNT` | Vercel SaaS | No | `true` on Vercel, `false` locally | Requires SaaS users to verify account email via OTP before creating API keys, saving senders, or sending OTPs. |
| `USER_NEW_DAILY_LIMIT` / `USER_DAILY_LIMIT` | Vercel SaaS | No | `100` / `500` | Tiered daily send quota per SaaS user (new vs. established accounts >= `USER_ESTABLISHED_DAYS`, default `7`). |
| `USER_NEW_HOURLY_LIMIT` / `USER_HOURLY_LIMIT` | Vercel SaaS | No | `20` / `100` | Tiered hourly burst quota per SaaS user. |
| `MAX_SENDERS_PER_ACCOUNT` / `MAX_API_KEYS_PER_ACCOUNT` | Vercel SaaS | No | `3` / `5` | Maximum saved senders and active API keys per SaaS account (`0` disables). |
| `ALLOW_CUSTOM_HTML_LINKS` | Both | No | `false` | By default `<a>` and `<img>` are stripped from `custom_html`. Set `true` to allow `https://` links restricted to the sender domain. |
| `ALLOW_TEXT_URLS` | Both | No | `false` | By default URLs (`http://`, `https://`, `www.`) are rejected in `subject`, `message`, and `footer`. |
| `BLOCKED_SENDERS` | Both | No | *(none)* | Comma-separated sender blocklist (`spam@bad.com,@blockeddomain.com`). |
| `SENDER_FAIL_RATE_THRESHOLD` | Both | No | `0` *(disabled)* | Auto-pause a sender when failure ratio (`0.0`–`1.0`) is reached over >=10 sends. |
| `ACCOUNT_AUTO_SUSPEND_FAIL_RATE` | Vercel SaaS | No | `0` *(disabled)* | Auto-suspend a SaaS account (and revoke sessions) if failure ratio crosses threshold over >=10 sends. |
| `ENABLE_AUTH` | Both | No | `true` | Set `false` on single-admin self-hosted instances to disable `/auth/*`, `/api/senders`, and `/api/keys` (and remove `JWT_SECRET`/`ENCRYPTION_KEY` prod requirement). |
| `SYSTEM_SMTP_USER` / `SYSTEM_SMTP_PASS` | Vercel SaaS | Optional | *(none)* | System Google Workspace credentials used by `/auth/verify-email/send` to send signup verification OTPs. |
| `BASE_URL` | Vercel SaaS | Optional | Auto from request | Canonical public URL of your Vercel deployment. |
