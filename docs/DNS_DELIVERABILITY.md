<p align="center">
  <a href="../README.md">Overview</a> &nbsp;·&nbsp;
  <a href="USAGE_GUIDE.md">Usage Guide</a> &nbsp;·&nbsp;
  <a href="API_REFERENCE.md">API Reference</a> &nbsp;·&nbsp;
  <a href="SECURITY.md">Security</a> &nbsp;·&nbsp;
  <strong>Deliverability</strong> &nbsp;·&nbsp;
  <a href="DEPLOYMENT.md">Deployment</a> &nbsp;·&nbsp;
  <a href="ENV_REFERENCE.md">Env Reference</a>
</p>

# Primary-Inbox Deliverability Guide

Landing verification codes in **Primary Inbox** (not Spam or Promotions) depends on three things: **sender identity**, **DNS authentication**, and **clean transactional email content**.

---

## 1. Use Google Workspace (Business Domain), Not Personal `@gmail.com`

| Account Type | Rolling 24h Ceiling | External SMTP Reality | Custom Domain Auth |
| --- | --- | --- | --- |
| **Personal `@gmail.com`** | 500 recipients / 24h (web) | ~100/day max over external SMTP, **and Google can throttle, lock (`550 5.4.5`), or flag accounts at much lower volumes** (e.g., 15–30 emails) due to burst speed, datacenter/cloud IPs, new account age, or invalid recipient bounces. | None (no SPF/DKIM/DMARC control) |
| **Google Workspace (Business)** | 2,000 messages / 24h *(500 on new/trial accounts)* | ~100 messages/hour *(higher via Workspace SMTP Relay)* | Full custom-domain SPF, DKIM & DMARC |

### How dOTPost Enforces This
- **Production default (`VERCEL=1` or `NODE_ENV=production`):** `REQUIRE_BUSINESS_GMAIL=true` and `PERSONAL_GMAIL_DAILY_LIMIT=0` (hard block on `@gmail.com` and `@googlemail.com`).
- **Local / dev testing:** Defaults to an extra-cautious **`25` emails / 24h** cap (`PERSONAL_GMAIL_DAILY_LIMIT=25`).
- **Mandatory risk waiver:** Whenever a user adds a personal `@gmail.com` address on `/keys` or `POST /api/senders` (on servers where personal Gmail is permitted), dOTPost displays the exact consequences (12–24h lockouts, security challenges, flagging/suspension, spam placement) and requires explicit consent (`acknowledge_personal_gmail_risk: true`) that **dOTPost is not responsible if Google throttles, locks, flags, or suspends the account**.

> **Honest note:** Staying under `25/day` reduces risk during small personal testing, but **no daily cap guarantees Google will not flag a consumer `@gmail.com` account** when sending automated mail from cloud IPs. Always use **Google Workspace** (or a dedicated ESP like AWS SES / Postmark / Resend) for real production users.

---

## 2. Required DNS Records for Your Sender Domain

Add these TXT records at your DNS provider for `yourdomain.com`:

```text
SPF:    Host: @
        Type: TXT
        Value: v=spf1 include:_spf.google.com ~all

DKIM:   Host: google._domainkey
        Type: TXT
        Value: (Generated in Google Admin Console -> Apps -> Google Workspace -> Gmail -> Authenticate email)

DMARC:  Host: _dmarc
        Type: TXT
        Value: v=DMARC1; p=quarantine; rua=mailto:dmarc-reports@yourdomain.com
```

### Live DNS Inspection
You can verify your domain directly inside `/studio` (**Sender domain DNS inspector**) or via the API:

```bash
curl -X POST https://dotpost.asf.run/api/deliverability/check \
  -H "Content-Type: application/json" \
  -d '{ "domain": "yourdomain.com" }'
```

---

## 3. Clean Transactional Email Rules

- **`TRACK_OPENS=false` by default:** OTPs are transactional security mail; invisible 1×1 open-tracking pixels look like marketing/spam to inbox filters. Keep tracking off for highest Primary Inbox placement.
- **Plain-text + inline-CSS HTML:** Every built-in and custom template automatically sends a clean `text/plain` fallback alongside `text/html`.
- **Consistent `From` address:** Use a dedicated mailbox per purpose (e.g., `no-reply@yourdomain.com` or `auth@yourdomain.com`).
- **Calm transactional subjects:** Avoid ALL CAPS, `$`, `!!!`, or urgency phrases (`"ACT NOW"`, `"URGENT"`). Stick to `Your {app} verification code`.
- **Built-in Deliverability X-Ray:** In `/studio`, expand the **Deliverability X-Ray** panel under the live preview to check your template's `0–100` score and spam-trigger warnings before deploying.

---

## 4. Transport & Reputation Monitoring

- **SMTP Transport:** Uses IPv4 (`family: 4`), STARTTLS on port `587`, and tight socket timeouts (`<= 15s`) with Vercel `maxDuration: 60` for slow Gmail handshakes.
- **Google Postmaster Tools:** Register your domain at [postmaster.google.com](https://postmaster.google.com) to monitor domain reputation, spam rate, and SPF/DKIM/DMARC alignment.
- **Per-Sender Logs & Auto-Pause:** Monitor `Failed`, `Locked`, and `Expired` statuses per sender mailbox in `/dashboard`, and optionally set `SENDER_FAIL_RATE_THRESHOLD=0.5` to automatically pause a sender whose failure rate crosses 50% over >= 10 sends.
