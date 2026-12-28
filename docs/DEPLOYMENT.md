# Deployment Guide (Dual-Track)

One codebase supports both **Open-Source Self-Hosted** and **Vercel-Managed SaaS**.

---

## Track A — Open-Source Self-Hosted

### Option 1: Direct Node.js (>= 20.12)

```bash
git clone https://github.com/notavishek/OTP-service.git
cd OTP-service
cp .env.example .env
# Generate secrets: openssl rand -hex 32 (for OTP_SECRET, JWT_SECRET, ENCRYPTION_KEY)
# Set DASHBOARD_PASSWORD and TRACK_OPENS=false
npm install
npm start
```

- Setup UI: `http://localhost:3000`
- Per-email Dashboards: `http://localhost:3000/dashboard`
- API: `POST http://localhost:3000/otp/send` (returns `challenge_id`) and `POST http://localhost:3000/otp/verify` (requires `challenge_id`)

### Option 2: Docker / Docker Compose (VPS, Cloud Run, Railway, Fly.io)

> Note: Docker runs with `NODE_ENV=production`, so `OTP_SECRET` (32+ chars), `DASHBOARD_PASSWORD`, and (unless `ENABLE_AUTH=false`) `JWT_SECRET` (32+ chars) and `ENCRYPTION_KEY` (32+ chars) are mandatory at startup.

```bash
cp .env.example .env
# Fill in required production secrets in .env
docker compose -f docker/docker-compose.yml up --build -d
```

Or build directly:

```bash
docker build -f docker/Dockerfile -t free-otp-service .
docker run --rm -p 3000:3000 --env-file .env free-otp-service
```

---

## Track B — Vercel-Managed SaaS

1. **Create Upstash Redis** (required on Vercel — app fails cold without it) and copy `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`.
2. **Create PostgreSQL** (Vercel Postgres, Neon, or Supabase) and copy `DATABASE_URL`.
3. **Run SQL migrations:**
   ```bash
   psql "$DATABASE_URL" -f docs/migrations/001_init.sql
   psql "$DATABASE_URL" -f docs/migrations/002_phase5_security.sql
   ```
4. **Generate 3 distinct 64-char hex secrets:**
   ```bash
   openssl rand -hex 32   # OTP_SECRET
   openssl rand -hex 32   # JWT_SECRET
   openssl rand -hex 32   # ENCRYPTION_KEY
   ```
5. **Deploy to Vercel** and set these environment variables in **Project Settings → Environment Variables**:
   - `OTP_SECRET` *(mandatory — 32+ chars)*
   - `DASHBOARD_PASSWORD` *(mandatory)*
   - `JWT_SECRET` *(mandatory — 32+ chars)*
   - `ENCRYPTION_KEY` *(mandatory — 32+ chars)*
   - `UPSTASH_REDIS_REST_URL` & `UPSTASH_REDIS_REST_TOKEN` *(mandatory on Vercel)*
   - `DATABASE_URL`
   - `REQUIRE_BUSINESS_GMAIL=true`, `PERSONAL_GMAIL_DAILY_LIMIT=0`, `TRACK_OPENS=false`
   - `REQUIRE_API_KEY=true`, `REQUIRE_VERIFIED_ACCOUNT=true` *(default `true` on Vercel)*
   - `SYSTEM_SMTP_USER` & `SYSTEM_SMTP_PASS` *(for SaaS signup email verification OTPs)*
   - `BASE_URL=https://your-app.vercel.app`
6. Users sign up at `/signup`, verify their account email via OTP, save encrypted sender configs (with optional `_otp-verify.<domain>` DNS TXT verification), issue `otp_live_...` API keys, and monitor their per-email dashboards at `/dashboard`.
