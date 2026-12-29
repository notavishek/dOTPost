free open-source email OTP API for Node.js

<p align="center">
  <a href="https://dotpost.asf.run">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="public/logo-dark.png" />
      <source media="(prefers-color-scheme: light)" srcset="public/logo.png" />
      <img src="public/logo.png" alt="dOTPost" height="46" />
    </picture>
  </a>
</p>

<p align="center">
  <strong>dOTPost sends and verifies 6-digit email OTP codes from your own Google Workspace mailbox — designed for Primary Inbox placement with SPF/DKIM/DMARC and no per-email fees.</strong>
</p>

<p align="center">
  <a href="https://dotpost.asf.run"><img src="https://img.shields.io/badge/Live%20App-dotpost.asf.run-14213D?style=flat-square" alt="Live App" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-4B7BFF?style=flat-square" alt="License: MIT" /></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-20.12%2B-17764A?style=flat-square" alt="Node.js 20.12+" /></a>
  <img src="https://img.shields.io/badge/Tests-105%20Passing-17764A?style=flat-square" alt="105 Passing Tests" />
  <a href="https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fnotavishek%2FdOTPost&env=OTP_SECRET,DASHBOARD_PASSWORD,JWT_SECRET,ENCRYPTION_KEY,UPSTASH_REDIS_REST_URL,UPSTASH_REDIS_REST_TOKEN,DATABASE_URL,REQUIRE_BUSINESS_GMAIL,PERSONAL_GMAIL_DAILY_LIMIT,TRACK_OPENS"><img src="https://img.shields.io/badge/Deploy-Vercel-14213D?style=flat-square&logo=vercel" alt="Deploy with Vercel" /></a>
</p>

<p align="center">
  <strong>Overview</strong> &nbsp;·&nbsp;
  <a href="docs/USAGE_GUIDE.md">Usage Guide</a> &nbsp;·&nbsp;
  <a href="docs/API_REFERENCE.md">API Reference</a> &nbsp;·&nbsp;
  <a href="docs/SECURITY.md">Security</a> &nbsp;·&nbsp;
  <a href="docs/DNS_DELIVERABILITY.md">Deliverability</a> &nbsp;·&nbsp;
  <a href="docs/DEPLOYMENT.md">Deployment</a> &nbsp;·&nbsp;
  <a href="docs/ENV_REFERENCE.md">Env Reference</a>
</p>

---

## Overview

**dOTPost** is a complete, drop-in **6-digit Email OTP (One-Time Password) verification engine** written in Node.js (ESM, Express 5, Nodemailer) with **zero frontend frameworks and zero build steps**.

Instead of stitching together an email provider, Redis code storage, HMAC hashing, brute-force lockouts, HTML sanitization, email templates, and monitoring logs in every new app, your backend calls **two HTTP endpoints**:

1. **`POST /otp/send`** — Generates a cryptographically random 6-digit code, binds its HMAC-SHA256 digest to a 128-bit `challenge_id`, sends a clean transactional email directly from your own Google Workspace mailbox, and returns `challenge_id`.
2. **`POST /otp/verify`** — Atomically checks, counts attempts (`<= 5`), and destroys the challenge in a single indivisible operation (Upstash Redis Lua `EVAL`), returning `{ "verified": true }`.

One single codebase powers **two deployment models**:

| Track | Best For | Auth & Storage | Getting Started |
| --- | --- | --- | --- |
| **Track A — Self-Hosted Open Source** | Local dev, side projects, internal tools, VPS, Docker, Cloud Run | Zero user accounts required; in-memory locally (or Redis/Postgres); optional `DASHBOARD_PASSWORD` & `STATIC_API_KEY` | `git clone` → `npm install` → `npm start` |
| **Track B — Hosted Multi-Tenant SaaS** | Live hosted service ([dotpost.asf.run](https://dotpost.asf.run)) or your own Vercel deployment | Email + Google PKCE + GitHub OAuth, Argon2id + HS256 JWT + rotating refresh cookies, AES-256-GCM encrypted senders, `otp_live_…` API keys, Upstash Redis + PostgreSQL | Sign up at [dotpost.asf.run](https://dotpost.asf.run) or one-click Vercel deploy |

---

## Why dOTPost Instead of Resend or Brevo?

Resend and Brevo are **email delivery pipes** — sending the email is only ~20% of building a secure OTP system. **dOTPost** handles the entire OTP lifecycle and lets you reuse the Google Workspace mailbox you already pay for.

| Capability | **dOTPost** | **Resend / Brevo** | **Roll Your Own** |
| --- | --- | --- | --- |
| 6-digit code generation, 5-min TTL & HMAC-SHA256 storage | Built in | You build it | You build it |
| Atomic single-use verify (`challenge_id` + Redis Lua, immune to 20-way race attacks) | Built in | You build it | Easy to get wrong |
| Gmail dot / `+alias` anti-flood rate limits & 24h lockouts | Built in | You build it | You build it |
| 12 transactional OTP templates + `sanitize-html` Custom HTML | Built in | Paid / manual | You build it |
| Per-sender Delivery Trace dashboard (`Requested → Accepted by Gmail → Verified`) | Built in | Email logs only | You build it |
| Live SPF / DKIM / DMARC DNS inspector & spam-score X-Ray | Built in | Domain setup only | Manual |
| Extra monthly SaaS cost with Google Workspace (2,000 emails/day per mailbox) | **\$0** | Free tier capped (100–300/day), then paid | Infra + dev time |
| Self-hostable, MIT open-source, zero vendor lock-in | **Yes** | No (closed SaaS) | Yes |

> **When to pick AWS SES / Postmark / Resend instead:** If you send **> 2,000 OTPs/day per mailbox**, need downstream bounce webhooks at high scale, or don't have a Google Workspace domain yet for production traffic, a dedicated ESP is the better fit.

---

## System Architecture

```mermaid
flowchart LR
  App["Your Backend<br/>(Node, Python, Go, etc.)"] -->|"1. POST /otp/send<br/>X-API-Key (SaaS)"| API["dOTPost API<br/>(Express 5)"]
  API -->|"Atomic rate limits,<br/>challenge_id + HMAC"| Redis["Upstash Redis<br/>(Lua EVAL / Memory locally)"]
  API -->|"Decrypt AES-256-GCM<br/>sender + save logs"| PG["PostgreSQL<br/>(Supabase / Neon / Local)"]
  API -->|"STARTTLS Port 587 (IPv4)<br/>Clean HTML + Plain Text"| Gmail["Google Workspace SMTP<br/>(no-reply@yourdomain.com)"]
  Gmail -->|"SPF + DKIM + DMARC<br/>TRACK_OPENS=false"| Inbox["Recipient<br/>Primary Inbox"]
  App -->|"2. POST /otp/verify<br/>challenge_id + 6 digits"| API
```

---

## What's Included in the Web UI

Every route is self-hosted (zero CDNs, self-hosted `IBM Plex Sans` & `IBM Plex Mono`, strict CSP, responsive from 320px phones to desktop, with **Light & Dark mode**):

| Route | Purpose | Key Features |
| --- | --- | --- |
| **`/`** | Overview & Interactive Demo | Smooth scroll-scrubbed delivery journey, interactive 6-digit OTP sandbox (try wrong guesses, expiry timer, live simulated trace), built-in safety limits ledger, and Hosted vs. Self-Hosted paths. |
| **`/studio`** | Template Studio | 12 inline-CSS templates + allowlisted Custom HTML editor, Desktop/360px/Dark inbox preview, expandable **Deliverability X-Ray** (`0–100` grade), live **SPF/DKIM/DMARC DNS Inspector**, and copy-ready Node.js / Python / cURL / PowerShell / `.env` code generator. |
| **`/keys`** | Senders & API Keys *(SaaS)* | Save AES-256-GCM encrypted Google App Passwords (never redisplayed), send & verify a real test code inline, manage `otp_live_…` API keys, and explicit personal `@gmail.com` risk waiver when allowed. |
| **`/dashboard`** | Logs & Delivery Traces | Separated per sender mailbox (`/dashboard?email=...`), interactive Status Breakdown filter bar, 24-hour activity sparkline, live auto-refresh indicator, and slide-over **Delivery Trace** drawer (`Requested → Accepted by Gmail → Verified` with elapsed timestamps and redacted `••••••` previews). |
| **`/login` & `/signup`** | Account Auth *(SaaS)* | Email + password (with live 5-constraint strength meter), **Google PKCE OAuth**, and **GitHub OAuth**. |

---

## Quick Start (Choose Your Path)

### Path A — Use the Hosted Service (`https://dotpost.asf.run`)

> **Best for getting live in under 2 minutes with zero server setup.**

1. **Create an account** at [dotpost.asf.run/signup](https://dotpost.asf.run/signup) (Google, GitHub, or email).
2. **Create a 16-letter Google App Password** for your sender mailbox ([step-by-step instructions](docs/USAGE_GUIDE.md#2-google-app-password-setup)).
3. **Save your sender & create an API key** at [dotpost.asf.run/keys](https://dotpost.asf.run/keys):
   - Save your sender email + 16-letter App Password (encrypted with AES-256-GCM — you won't need to put your Google App Password in your app's `.env`!).
   - Click **Create key** and copy your `otp_live_…` key once.
   - Click **Send test code** right on `/keys` to verify everything works end-to-end.
4. **Pick your email design** at [dotpost.asf.run/studio](https://dotpost.asf.run/studio) and copy the generated snippet into your backend.
5. **Add 3 lines to your app's `.env`:**
   ```env
   OTP_URL=https://dotpost.asf.run
   OTP_API_KEY=otp_live_your_key_here
   SMTP_USER=no-reply@yourdomain.com
   ```
   *(Because your sender is saved encrypted on `/keys`, you can omit `smtp_pass` from `/otp/send` requests!)*

### Path B — Self-Host Locally (`http://localhost:3000`)

> **Requires Node.js >= 20.19. Zero database or API key required locally.**

```bash
git clone https://github.com/notavishek/dOTPost.git
cd dOTPost
npm install
npm start
```

> On Windows PowerShell, use `npm.cmd install` and `npm.cmd start` if script execution policy blocks `npm`.

- Open **http://localhost:3000** for Overview & Sandbox, **http://localhost:3000/studio** for Templates, and **http://localhost:3000/dashboard** for logs (sign in, set `DASHBOARD_PASSWORD`, or explicitly set `ALLOW_PUBLIC_DASHBOARD=true` for local-only unauthenticated access).
- Need Docker? Run `cp .env.example .env` (fill production secrets) and `docker compose -f docker/docker-compose.yml up --build -d`.

---

## Quick Integration Snippets

> **No npm client package:** **dOTPost** is a plain REST + JSON API with no official npm client package to install or maintain. Call `POST /otp/send` and `POST /otp/verify` directly with Node.js built-in `fetch` (see the snippet below).

<details>
<summary><strong>Node.js (18+, zero extra packages)</strong></summary>

```js
// otp.js — call ONLY from your backend server, never from browser JS
const OTP_URL = process.env.OTP_URL || 'https://dotpost.asf.run';
const OTP_API_KEY = process.env.OTP_API_KEY; // required on hosted SaaS, optional locally
const SMTP_USER = process.env.SMTP_USER;
const SMTP_PASS = process.env.SMTP_PASS; // omit if sender is saved on /keys

export async function sendOtp(email) {
  const res = await fetch(`${OTP_URL}/otp/send`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(OTP_API_KEY ? { 'X-API-Key': OTP_API_KEY } : {}),
    },
    body: JSON.stringify({
      email,
      smtp_user: SMTP_USER,
      ...(SMTP_PASS ? { smtp_pass: SMTP_PASS } : {}),
      app_name: 'MyApp',
      template_id: 'minimal-light',
      tags: ['login'],
    }),
    signal: AbortSignal.timeout(60_000),
  });
  return res.json(); // -> { success: true, message: "OTP sent", challenge_id: "..." }
}

export async function verifyOtp(email, code, challengeId) {
  const res = await fetch(`${OTP_URL}/otp/verify`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(OTP_API_KEY ? { 'X-API-Key': OTP_API_KEY } : {}),
    },
    body: JSON.stringify({
      email,
      smtp_user: SMTP_USER,
      code,
      challenge_id: challengeId,
    }),
    signal: AbortSignal.timeout(60_000),
  });
  const data = await res.json();
  return data.verified === true;
}
```

</details>

<details>
<summary><strong>Python (requests)</strong></summary>

```python
import os
import requests

OTP_URL = os.environ.get("OTP_URL", "https://dotpost.asf.run")
HEADERS = {"X-API-Key": os.environ["OTP_API_KEY"]} if os.environ.get("OTP_API_KEY") else {}
SMTP_USER = os.environ["SMTP_USER"]
SMTP_PASS = os.environ.get("SMTP_PASS")  # optional when sender is saved on /keys

def send_otp(email: str) -> dict:
    payload = {
        "email": email,
        "smtp_user": SMTP_USER,
        "app_name": "MyApp",
        "template_id": "minimal-light",
    }
    if SMTP_PASS:
        payload["smtp_pass"] = SMTP_PASS
    return requests.post(f"{OTP_URL}/otp/send", headers=HEADERS, json=payload, timeout=60).json()

def verify_otp(email: str, code: str, challenge_id: str) -> bool:
    res = requests.post(
        f"{OTP_URL}/otp/verify",
        headers=HEADERS,
        json={
            "email": email,
            "smtp_user": SMTP_USER,
            "code": code,
            "challenge_id": challenge_id,
        },
        timeout=60,
    ).json()
    return res.get("verified") is True
```

</details>

<details>
<summary><strong>cURL</strong></summary>

```bash
# 1. Send OTP (save the returned challenge_id)
curl -X POST https://dotpost.asf.run/otp/send \
  -H "Content-Type: application/json" \
  -H "X-API-Key: $OTP_API_KEY" \
  -d '{
    "email": "user@example.com",
    "smtp_user": "no-reply@yourdomain.com",
    "app_name": "MyApp",
    "template_id": "minimal-light"
  }'

# 2. Verify OTP using challenge_id
curl -X POST https://dotpost.asf.run/otp/verify \
  -H "Content-Type: application/json" \
  -H "X-API-Key: $OTP_API_KEY" \
  -d '{
    "email": "user@example.com",
    "smtp_user": "no-reply@yourdomain.com",
    "code": "482917",
    "challenge_id": "CHALLENGE_ID_FROM_SEND"
  }'
```

</details>

---

## Documentation Categories

Dive into any topic below — each guide opens in its own clean page with full examples and exact configuration details:

| Category | Guide | What You'll Find Inside |
| --- | --- | --- |
| **Usage & Integration** | [**`docs/USAGE_GUIDE.md`**](docs/USAGE_GUIDE.md) | Complete step-by-step walkthrough for Hosted SaaS & Self-Hosted setups, Google App Password guide, full Express + frontend login flow, multi-sender setup, Custom HTML templates, and error troubleshooting. |
| **API Reference** | [**`docs/API_REFERENCE.md`**](docs/API_REFERENCE.md) | Every endpoint (`/otp/*`, `/auth/*`, OAuth, `/api/senders`, `/api/keys`, `/api/dashboard/*`, `/api/deliverability/check`, `/api/admin/*`), JSON schemas, all 12 `template_id` values, and error codes. |
| **Security Architecture** | [**`docs/SECURITY.md`**](docs/SECURITY.md) | Challenge-bound HMAC-SHA256, Redis Lua atomic verify (TOCTOU fix), Gmail alias normalization, rate limits, Argon2id + JWT + rotating refresh sessions, AES-256-GCM encryption, `sanitize-html`, and CSP. |
| **Primary-Inbox Deliverability** | [**`docs/DNS_DELIVERABILITY.md`**](docs/DNS_DELIVERABILITY.md) | Google Workspace vs. personal `@gmail.com` facts (`25/24h` dev cap + risk waiver), SPF/DKIM/DMARC records, `TRACK_OPENS=false`, Deliverability X-Ray, and Postmaster Tools. |
| **Deployment** | [**`docs/DEPLOYMENT.md`**](docs/DEPLOYMENT.md) | Local Node.js, Docker Compose, and full Vercel + Upstash Redis + Supabase/Neon PostgreSQL + Google/GitHub OAuth + custom domain deployment walkthrough. |
| **Environment Variables** | [**`docs/ENV_REFERENCE.md`**](docs/ENV_REFERENCE.md) | Complete table of every environment variable, defaults across dev vs. production, and Vercel **Config** vs. **Sensitive** classification. |

---

## Repository Structure

```text
├── api/
│   └── index.js                 # Vercel serverless entrypoint (cold-fails if prod secrets missing)
├── src/
│   ├── app.js                   # Express 5 routes, OTP send/verify, auth/admin/dashboard APIs
│   ├── auth.js                  # Argon2id hashing, HS256 JWT, rotating refresh tokens, AES-256-GCM
│   ├── oauth.js                 # Google PKCE OAuth & GitHub OAuth handlers
│   ├── store.js                 # Memory (dev), Upstash Redis (Lua EVAL), PostgreSQL & composite store
│   ├── email-template.js        # 12 inline-CSS templates, sanitize-html allowlist, renderer
│   └── deliverability.js        # Live DNS SPF/DKIM/DMARC inspector, spam-score X-Ray, sender health
├── public/                      # Zero-framework frontend (/, /studio, /dashboard, /keys, /login, /signup)
├── test/                        # 105 automated node:test security, deliverability, store & auth tests
├── docker/                      # Production Dockerfile & docker-compose.yml
├── docs/                        # Tabbed guides & PostgreSQL SQL migrations (001_init, 002_phase5)
├── server.js                    # Self-hosted HTTP server entrypoint
└── vercel.json                  # Vercel rewrites, 60s maxDuration & strict CSP headers
```

---

## Running Tests & Contributing

```bash
npm test
```

All **105 automated tests** (`node --test`) cover atomic 20-way parallel verify races, OAuth pre-registration takeover protection, cross-tenant send-limit isolation, API-key privilege scoping, `x-admin-password` rate limiting, sliding-window rate limits, Turnstile signup & login verification, link-free 6-digit OTP password reset with `waitUntil` timing parity & full credential revocation, challenge-bound email verification, 7-day dashboard log filtering, brute-force lockouts, Gmail dot/`+suffix` alias limits, personal Gmail risk consent, PostgreSQL TLS verification, HTML XSS/nesting sanitization (including `--no-experimental-require-module` Vercel compatibility), and DNS/template scoring.

Security and deliverability come first — read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a PR.

---

<p align="center">
  <a href="LICENSE">MIT License</a> · Built by <a href="https://avishek.ami.bd">Avishek</a>
</p>
