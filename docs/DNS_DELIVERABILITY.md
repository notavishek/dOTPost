# Primary-Inbox Deliverability Guide

Primary-inbox placement for OTP emails depends on three things: **sender identity**, **DNS authentication**, and **clean transactional content**.

---

## 1. Use Google Workspace (Business Domain), Not Personal `@gmail.com`

| Account Type | Rolling 24h Ceiling | External SMTP Throttling | Custom Domain Auth |
| --- | --- | --- | --- |
| **Personal `@gmail.com`** | 500 recipients / 24h | ~100 recipients/day + hourly limits | No SPF/DKIM/DMARC control |
| **Google Workspace (Business)** | 2,000 messages / 24h *(500 on new/trial)* | ~100 messages/hour *(higher via Workspace SMTP Relay)* | Full custom-domain SPF, DKIM & DMARC |

Exceeding Google's quota triggers **`550 5.4.5 Daily user sending limit exceeded`** and suspends outgoing mail for **12–24 hours**.

- In production (`VERCEL=1` or `NODE_ENV=production`), `REQUIRE_BUSINESS_GMAIL` defaults to **`true`** and `PERSONAL_GMAIL_DAILY_LIMIT` defaults to **`0`** (hard block).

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

Verify your domain live using `POST /api/deliverability/check`:

```bash
curl -X POST http://localhost:3000/api/deliverability/check \
  -H "Content-Type: application/json" \
  -d '{ "domain": "yourdomain.com" }'
```

---

## 3. Transactional Content Rules

- **Keep `TRACK_OPENS=false` (default):** OTPs are transactional security mail; open-tracking pixels look like marketing/spam to inbox filters.
- **Consistent `From` address:** Use one dedicated mailbox per purpose (e.g. `no-reply@yourdomain.com` or `auth@yourdomain.com`).
- **Clean subject lines:** Avoid ALL CAPS, `$`, `!!!`, or urgency spam phrases ("ACT NOW"). Stick to `Your {app} verification code`.
- **Both `text` and `html` parts:** Every built-in and custom template automatically sends a clean plain-text fallback alongside inline-CSS HTML.

---

## 4. Reputation Monitoring

- Register your sending domain with **[Google Postmaster Tools](https://postmaster.google.com)** to monitor domain reputation, spam rate, and SPF/DKIM/DMARC pass rates.
- Watch `Failed`, `Locked`, and `Expired` counts in each sender email's isolated dashboard (`/dashboard?email=no-reply@yourdomain.com`).
- Set `SENDER_FAIL_RATE_THRESHOLD=0.5` to automatically pause a sender if its delivery failure rate crosses 50% (over at least 10 sends).
