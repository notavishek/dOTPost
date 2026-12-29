<p align="center">
  <a href="../README.md">Overview</a> &nbsp;·&nbsp;
  <a href="USAGE_GUIDE.md">Usage Guide</a> &nbsp;·&nbsp;
  <a href="API_REFERENCE.md">API Reference</a> &nbsp;·&nbsp;
  <a href="SECURITY.md">Security</a> &nbsp;·&nbsp;
  <a href="DNS_DELIVERABILITY.md">Deliverability</a> &nbsp;·&nbsp;
  <strong>Deployment</strong> &nbsp;·&nbsp;
  <a href="ENV_REFERENCE.md">Env Reference</a>
</p>

# Deployment Guide (Dual-Track)

One codebase deploys cleanly across **Local Node.js**, **Docker / VPS / Cloud Run**, and **Vercel-Managed Multi-Tenant SaaS**.

---

## Track A — Self-Hosted Open Source

### Option 1: Direct Node.js (>= 20.19)

```bash
git clone https://github.com/notavishek/dOTPost.git
cd dOTPost
npm install
npm start
```

> On Windows PowerShell, use `npm.cmd install` and `npm.cmd start` if script execution policy blocks `npm`.

- Zero-database local development out of the box (in-memory store, `PERSONAL_GMAIL_DAILY_LIMIT=25`). Sign up locally or set `DASHBOARD_PASSWORD` to view `/dashboard` logs — unauthenticated public logs are disabled by default unless you explicitly opt in with `ALLOW_PUBLIC_DASHBOARD=true` (local dev only; always ignored on Vercel and `NODE_ENV=production`).
- For production VPS hosting (`NODE_ENV=production`), copy `.env.example` to `.env` and populate `OTP_SECRET`, `DASHBOARD_PASSWORD`, `JWT_SECRET`, and `ENCRYPTION_KEY` (each >= 32 chars; generate with `openssl rand -hex 32`).

### Option 2: Docker / Docker Compose (VPS, Cloud Run, Railway, Fly.io)

> Docker runs with `NODE_ENV=production`, so `OTP_SECRET` (32+ chars), `DASHBOARD_PASSWORD`, and (unless `ENABLE_AUTH=false`) `JWT_SECRET` (32+ chars) and `ENCRYPTION_KEY` (32+ chars) are mandatory at startup.

```bash
cp .env.example .env
# Fill in required secrets in .env
docker compose -f docker/docker-compose.yml up --build -d
```

Or build and run directly:

```bash
docker build -f docker/Dockerfile -t dotpost .
docker run --rm -p 3000:3000 --env-file .env dotpost
```

---

## Track B — Vercel-Managed Multi-Tenant SaaS

### 1. Provision Upstash Redis *(Required on Vercel)*
Create an [Upstash Redis](https://upstash.com/) database (via Upstash directly or the Vercel Marketplace) and copy:
- `UPSTASH_REDIS_REST_URL`
- `UPSTASH_REDIS_REST_TOKEN`

### 2. Provision PostgreSQL *(Supabase, Neon, or Vercel Postgres)*
Create a PostgreSQL database and copy `DATABASE_URL` (dOTPost also auto-detects Supabase's injected `POSTGRES_URL` / `POSTGRES_PRISMA_URL` and configures TLS automatically).

Run all SQL migrations in your SQL editor or via `psql`:

```bash
psql "$DATABASE_URL" -f docs/migrations/001_init.sql
psql "$DATABASE_URL" -f docs/migrations/002_phase5_security.sql
psql "$DATABASE_URL" -f docs/migrations/003_password_reset_and_token_revocation.sql
```

> **Supabase tip:** Enable **Row Level Security (RLS)** on all 7 tables (`users`, `sessions`, `sender_configs`, `api_keys`, `password_reset_tokens`, `otp_logs`, `audit_logs`) — dOTPost connects with the privileged server-side Postgres connection string, so enabling RLS blocks any accidental direct public PostgREST access.

### 3. Generate 3 Distinct 64-Char Hex Secrets

```bash
openssl rand -hex 32   # OTP_SECRET
openssl rand -hex 32   # JWT_SECRET
openssl rand -hex 32   # ENCRYPTION_KEY
```

### 4. Configure Vercel Environment Variables

In **Vercel → Project Settings → Environment Variables**, add:

| Key | Type in Vercel | Value |
| --- | --- | --- |
| `OTP_SECRET` | **Sensitive** | 64-char hex secret #1 |
| `JWT_SECRET` | **Sensitive** | 64-char hex secret #2 |
| `ENCRYPTION_KEY` | **Sensitive** | 64-char hex secret #3 |
| `DASHBOARD_PASSWORD` | **Sensitive** | Strong admin password |
| `UPSTASH_REDIS_REST_URL` | **Config** | `https://…upstash.io` |
| `UPSTASH_REDIS_REST_TOKEN` | **Sensitive** | Upstash REST token |
| `DATABASE_URL` *(or `POSTGRES_URL`)* | **Sensitive** | PostgreSQL connection URI |
| `BASE_URL` | **Config** | `https://yourdomain.com` |
| `REQUIRE_BUSINESS_GMAIL` | **Config** | `true` *(recommended for prod; `false` to allow capped personal Gmail)* |
| `PERSONAL_GMAIL_DAILY_LIMIT` | **Config** | `0` *(or `25` if personal Gmail is allowed for testing)* |
| `TRACK_OPENS` | **Config** | `false` |

### 5. Optional: Enable Google & GitHub OAuth Sign-In

1. **Google OAuth 2.0 (PKCE):**
   - Create an OAuth Client ID (**Web application**) in [Google Cloud Console → APIs & Services → Credentials](https://console.cloud.google.com/apis/credentials).
   - Authorized JavaScript origin: `https://yourdomain.com`
   - Authorized redirect URI: `https://yourdomain.com/auth/google/callback`
   - Set `GOOGLE_CLIENT_ID` (**Config**) and `GOOGLE_CLIENT_SECRET` (**Sensitive**) in Vercel.
2. **GitHub OAuth:**
   - Create an OAuth App in **GitHub → Settings → Developer settings → OAuth Apps**.
   - Homepage URL: `https://yourdomain.com`
   - Authorization callback URL: `https://yourdomain.com/auth/github/callback`
   - Set `GITHUB_CLIENT_ID` (**Config**) and `GITHUB_CLIENT_SECRET` (**Sensitive**) in Vercel.
3. **Cloudflare Turnstile (Sign-Up & Sign-In Bot Protection):**
   - Create a Managed Turnstile widget in Cloudflare Dashboard for your production domain (`yourdomain.com`).
   - Set `TURNSTILE_SITE_KEY` (**Config**), `TURNSTILE_SECRET_KEY` (**Sensitive**), and optionally `TURNSTILE_HOSTNAMES=yourdomain.com` (**Config**; defaults to `BASE_URL` host). When unset, Turnstile stays disabled.

### 6. Deploy & Verify

Click **Redeploy** on Vercel, then verify:
- `GET https://yourdomain.com/health` → `{ "status": "ok" }`
- `GET https://yourdomain.com/auth/providers` → `{ "authEnabled": true, "email": true, "google": true, "github": true }`

> **Node.js runtime note:** `sanitize-html >= 2.19.0` depends on pure-ESM `htmlparser2@12`. Ensure Node.js `>= 20.19` (e.g., `22.x`, `24.x`, or `26.x` in **Vercel → Project Settings → Build and Deployment → Node.js Version**). `src/email-template.js` also preloads `htmlparser2` into `require.cache` via ESM so Vercel's bytecode loader runs `sanitize-html@2.19+` without `ERR_REQUIRE_ESM`.
