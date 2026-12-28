<p align="center">
  <a href="../README.md">Overview</a> &nbsp;·&nbsp;
  <strong>Usage Guide</strong> &nbsp;·&nbsp;
  <a href="API_REFERENCE.md">API Reference</a> &nbsp;·&nbsp;
  <a href="SECURITY.md">Security</a> &nbsp;·&nbsp;
  <a href="DNS_DELIVERABILITY.md">Deliverability</a> &nbsp;·&nbsp;
  <a href="DEPLOYMENT.md">Deployment</a> &nbsp;·&nbsp;
  <a href="ENV_REFERENCE.md">Env Reference</a>
</p>

# Usage & Integration Guide

This guide walks through **every step** of using **dOTPost** — from creating a Google App Password to integrating a complete sign-in flow in your app, using multiple sender emails, customizing templates, and troubleshooting errors.

---

## Table of Contents

1. [How the OTP Flow Works (The `challenge_id` Rule)](#1-how-the-otp-flow-works-the-challenge_id-rule)
2. [Google App Password Setup](#2-google-app-password-setup)
3. [Track B: Using the Hosted Service (`https://dotpost.asf.run`)](#3-track-b-using-the-hosted-service-httpsdotpostasfrun)
4. [Track A: Using Self-Hosted Local (`http://localhost:3000`)](#4-track-a-using-self-hosted-local-httplocalhost3000)
5. [Full Backend + Frontend Login Example (Express)](#5-full-backend--frontend-login-example-express)
6. [Using Multiple Sender Emails](#6-using-multiple-sender-emails)
7. [Customizing Templates & Custom HTML](#7-customizing-templates--custom-html)
8. [Monitoring Delivery Traces in `/dashboard`](#8-monitoring-delivery-traces-in-dashboard)
9. [Troubleshooting Common Errors](#9-troubleshooting-common-errors)

---

## 1. How the OTP Flow Works (The `challenge_id` Rule)

Always call dOTPost from **your backend server** — never expose `OTP_API_KEY` or `SMTP_PASS` in browser JavaScript.

```text
1. User enters their email on your frontend → calls YOUR backend POST /api/send-code
2. Your backend calls dOTPost POST /otp/send → receives { success: true, challenge_id: "..." }
3. Your backend returns challenge_id to the client (or stores it in a temporary session)
4. User copies the 6-digit code from their email inbox → submits { email, code, challenge_id }
5. Your backend calls dOTPost POST /otp/verify → receives { verified: true }
6. Your backend creates the user's login session!
```

> **Important:** `challenge_id` is **required** on `/otp/verify`. It binds the 6-digit code to that exact send request, sender, recipient, purpose, and tenant — preventing cross-request replay and blind recipient lockout attacks.

---

## 2. Google App Password Setup

Gmail SMTP **does not accept your normal Google account password**. You must generate a 16-letter **Google App Password** for the exact Gmail or Google Workspace mailbox you will send from:

1. Open [myaccount.google.com/security](https://myaccount.google.com/security).
2. **Check the profile icon in the top-right corner** and confirm you are signed into the **exact sender email** you plan to use (e.g. `no-reply@yourdomain.com`).
3. Turn on **2-Step Verification** if it is not already enabled.
4. Open [myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords).
5. Enter an app name such as `dOTPost` and click **Create**.
6. Copy the generated **16-letter password** (spaces are automatically stripped by dOTPost).

> **Most common mistake:** Generating the App Password while Chrome is signed into your *primary* Google account instead of the sender account you entered in dOTPost. If you see `401 SMTP authentication failed`, double-check the top-right Google profile switcher first.

---

## 3. Track B: Using the Hosted Service (`https://dotpost.asf.run`)

### Step 1 — Create an account
Go to [https://dotpost.asf.run/signup](https://dotpost.asf.run/signup) and sign up with **Google**, **GitHub**, or **Email + Password**.

### Step 2 — Save your encrypted sender email
Go to [https://dotpost.asf.run/keys](https://dotpost.asf.run/keys) under **Saved sender emails**:
1. Enter your sender email (Google Workspace recommended, e.g. `no-reply@yourdomain.com`).
2. Paste the 16-letter Google App Password.
3. Click **Save sender**. Your App Password is encrypted with **AES-256-GCM** and never displayed again.

> **Using a personal `@gmail.com` address for testing?**
> - Production deployments default to `REQUIRE_BUSINESS_GMAIL=true` (Google Workspace only).
> - On instances where personal `@gmail.com` is permitted for dev/testing, a strict daily cap (`25/24h` default) applies and you must check the **personal Gmail risk waiver** confirming you understand Google may still throttle, lock (`550 5.4.5`), flag, or suspend consumer Gmail accounts below any daily cap, and that dOTPost is not responsible.

### Step 3 — Verify your sender with an inline test send
Right inside `/keys`, select your saved sender, enter a test recipient email, and click **Send test code**. Enter the 6 digits from your inbox into the inline verification box to confirm live delivery and inspect the trace in `/dashboard`.

### Step 4 — Create an API key
In the **API keys** card on `/keys`:
1. Enter a descriptive name (e.g. `Production backend`).
2. Click **Create key**.
3. **Copy the `otp_live_…` key immediately** — it is stored as a SHA-256 hash and will never be shown again.

### Step 5 — Configure your app's `.env`
Because your sender is already saved and encrypted on `/keys`, your app **does not need `SMTP_PASS` in `.env`**:

```env
OTP_URL=https://dotpost.asf.run
OTP_API_KEY=otp_live_replace_with_your_key
SMTP_USER=no-reply@yourdomain.com
```

### Step 6 — Pick a template & copy code
Open [https://dotpost.asf.run/studio](https://dotpost.asf.run/studio):
- Choose one of the **12 built-in templates** (or write Custom HTML with `{code}`).
- Check the **Deliverability X-Ray** (`Grade A`) and run the **Sender domain DNS inspector** on your domain.
- Copy the ready-to-paste **Node.js**, **Python**, **cURL**, or **PowerShell** code from **Backend integration**.

---

## 4. Track A: Using Self-Hosted Local (`http://localhost:3000`)

Running locally needs **zero external database and zero API key**:

```bash
git clone https://github.com/notavishek/dOTPost.git
cd dOTPost
npm install
npm start
```

1. Open `http://localhost:3000/studio` to design your email and copy the integration code.
2. In your own application's `.env`, point `OTP_URL` to your local server and provide your sender credentials directly:
   ```env
   OTP_URL=http://localhost:3000
   SMTP_USER=no-reply@yourdomain.com
   SMTP_PASS=your16letterapppassword
   ```
3. Open `http://localhost:3000/dashboard` to inspect sent codes and delivery traces (sign in, set `DASHBOARD_PASSWORD`, or opt into local-only public logs with `ALLOW_PUBLIC_DASHBOARD=true`).

### Optional: Default Template via `otp.config.json`
Self-hosted instances automatically load `otp.config.json` from the project root if present:

```json
{
  "appName": "Acme Corp",
  "subject": "Your {app} sign-in code",
  "message": "Enter this 6-digit verification code to continue signing in to {app}:",
  "footer": "This code expires in 5 minutes. If you did not request it, ignore this email.",
  "templateId": "modern-card"
}
```

Callers can still override any field per request in `POST /otp/send`.

---

## 5. Full Backend + Frontend Login Example (Express)

### Backend (`server.js`)

```js
import express from 'express';

const app = express();
app.use(express.json());

const OTP_URL = process.env.OTP_URL || 'https://dotpost.asf.run';
const OTP_API_KEY = process.env.OTP_API_KEY || '';
const SMTP_USER = process.env.SMTP_USER;
const SMTP_PASS = process.env.SMTP_PASS; // omit if saved on /keys

function otpHeaders() {
  return {
    'Content-Type': 'application/json',
    ...(OTP_API_KEY ? { 'X-API-Key': OTP_API_KEY } : {}),
  };
}

// 1. Request a 6-digit login code
app.post('/api/send-code', async (req, res) => {
  const email = String(req.body?.email || '').trim();
  if (!email) return res.status(400).json({ error: 'Email is required' });

  const response = await fetch(`${OTP_URL}/otp/send`, {
    method: 'POST',
    headers: otpHeaders(),
    body: JSON.stringify({
      email,
      smtp_user: SMTP_USER,
      ...(SMTP_PASS ? { smtp_pass: SMTP_PASS } : {}),
      app_name: 'MyApp',
      purpose: 'login',
      template_id: 'modern-card',
      tags: ['login'],
    }),
    signal: AbortSignal.timeout(60_000),
  });

  const data = await response.json();
  if (!response.ok) return res.status(response.status).json({ error: data.error });

  // Return challenge_id to the client (or save it in server session)
  res.json({ ok: true, challengeId: data.challenge_id });
});

// 2. Verify the 6-digit code
app.post('/api/verify-code', async (req, res) => {
  const { email, code, challengeId } = req.body || {};

  const response = await fetch(`${OTP_URL}/otp/verify`, {
    method: 'POST',
    headers: otpHeaders(),
    body: JSON.stringify({
      email,
      smtp_user: SMTP_USER,
      code,
      challenge_id: challengeId,
      purpose: 'login',
    }),
    signal: AbortSignal.timeout(60_000),
  });

  const data = await response.json();
  if (!response.ok || !data.verified) {
    return res.status(400).json({ error: data.error || 'Invalid or expired code' });
  }

  // Verification succeeded — issue your app's session cookie / JWT here
  res.json({ ok: true });
});

app.listen(4000, () => console.log('App listening on http://localhost:4000'));
```

### Frontend (Browser JS)

```js
let activeChallengeId = null;

async function requestCode(email) {
  const res = await fetch('/api/send-code', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  activeChallengeId = data.challengeId;
}

async function submitCode(email, code) {
  const res = await fetch('/api/verify-code', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, code, challengeId: activeChallengeId }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return true; // Signed in!
}
```

---

## 6. Using Multiple Sender Emails

One dOTPost instance handles **multiple sender mailboxes** (e.g., `auth@yourdomain.com` for logins, `billing@yourdomain.com` for sensitive billing confirmations).

- Every OTP challenge, failure lockout, and dashboard log is **strictly scoped to `smtp_user`**.
- In `/studio`, click **Add sender email** to generate a multi-sender helper (`SMTP_DEFAULT_USER`, `SMTP_BILLING_USER`, etc.).
- In `/dashboard`, switch to the **Sender Mailboxes** tab to inspect each mailbox's isolated stats and logs (`/dashboard?email=auth@yourdomain.com`).

> **Check your `.env` variable names:** Single-sender snippets use `SMTP_USER` / `SMTP_PASS`, while multi-sender snippets use `SMTP_<ALIAS>_USER` / `SMTP_<ALIAS>_PASS` (e.g. `SMTP_DEFAULT_USER`). Make sure your `.env` matches the helper you copied.

---

## 7. Customizing Templates & Custom HTML

### Using a Built-In Template
Pass `template_id` in `POST /otp/send` (see all 12 IDs in [API Reference](API_REFERENCE.md#2-built-in-template-ids)), along with optional `app_name`, `subject`, `message`, `footer`, and `tags`.

### Using Custom HTML
Set `template_id: "custom"` and pass `custom_html` (max 10,000 chars):
- **Must include `{code}`** (rejected with `400` otherwise).
- Optional placeholders: `{app}`, `{message}`, `{footer}`.
- Sanitized server-side with `sanitize-html` using a strict allowlist:
  - Scripts, iframes, SVGs, forms, `<style>` blocks, `on*` handlers, and `javascript:`/`data:` URIs are stripped.
  - `<a>` and `<img>` tags are **stripped by default** (`ALLOW_CUSTOM_HTML_LINKS=false`) to prevent phishing.
  - URLs in `subject`, `message`, and `footer` are **blocked by default** (`ALLOW_TEXT_URLS=false`).

---

## 8. Monitoring Delivery Traces in `/dashboard`

- **Overview Metrics:** Total sent, Verified, Failed, Locked/Expired, and Verification Rate.
- **Interactive Status Bar & 24h–7d Activity Sparkline:** Click any status segment (`Verified`, `Sent`, `Failed`) or switch time windows (`24h`, `3d`, `7d`, `All`) to filter both the stats and logs table immediately.
- **Delivery Trace Drawer:** Click any row to open its chronological delivery journey:
  1. **Requested** — Timestamp when `/otp/send` received the request.
  2. **Accepted by Gmail** — Timestamp when Google's SMTP server accepted the message (with elapsed latency, e.g. `+1.4s`).
  3. **Verified / Failed / Expired** — Final verification outcome and timestamp.
  - Email previews always mask the 6-digit code as **`••••••`**.

---

## 9. Troubleshooting Common Errors

| Status | Error Message / Code | Cause & Fix |
| --- | --- | --- |
| `401` | `SMTP authentication failed – check smtp_user and smtp_pass.` | Google rejected the App Password. Confirm 2-Step Verification is enabled on the **exact** `smtp_user` account, generate a fresh 16-letter App Password while signed into that account, and update `/keys` (or `.env`). |
| `401` | `A valid X-API-Key header is required.` | Hosted Vercel mode enforces `REQUIRE_API_KEY=true`. Create a key on `/keys` and pass `X-API-Key: otp_live_…`. |
| `400` | `BUSINESS_GMAIL_REQUIRED` | Server has `REQUIRE_BUSINESS_GMAIL=true`. Use a Google Workspace address on your custom domain, or set `REQUIRE_BUSINESS_GMAIL=false` + `PERSONAL_GMAIL_DAILY_LIMIT=25` for dev/testing. |
| `400` | `PERSONAL_GMAIL_CONSENT_REQUIRED` | Saving a personal `@gmail.com` sender via `POST /api/senders` requires `acknowledge_personal_gmail_risk: true` (check the waiver box on `/keys`). |
| `400` | `A valid challenge_id is required` | Pass the `challenge_id` returned by `/otp/send` into `/otp/verify`. |
| `400` | `Invalid or expired OTP` | Wrong code, expired (>5 min), >5 attempts reached, or mismatched `email`/`smtp_user`/`purpose`/`challenge_id`. Request a new code via `/otp/send`. |
| `403` | `EMAIL_NOT_VERIFIED` | On SaaS with `REQUIRE_VERIFIED_ACCOUNT=true`, verify your account email first via `/auth/verify-email/send` & `/confirm` (or sign in via Google/GitHub OAuth). |
| `429` | `PERSONAL_GMAIL_LIMIT` / `Too many requests` | Hit per-recipient (`5/15m`), cross-sender (`10/15m`), personal Gmail daily (`25/24h`), or 24h failure lockout (`15` wrong guesses). Check the `Retry-After` response header. |
