# Free OTP Service v2 — Dashboard, Templates & Business Gmail Guardrails

**Date:** 2026-12-28  
**Status:** Approved

## Intent & Why
Make Free OTP Service genuinely production-worthy for developers who clone and self-host it for their own apps: give self-hosters visibility into every OTP email sent and its lifecycle, let users brand their emails with 12+ built-in visual templates or custom HTML, and protect users from personal `@gmail.com` automation/bot flags.

## Goals
1. **Brevo-style Monitoring Dashboard (`/dashboard`)** protected by `DASHBOARD_PASSWORD` (cookie session; cleanly disabled with a setup notice when unset so public/shared deployments never leak logs).
   - Displays total log count, search/filter by status/recipient/tag, and table columns: eye icon, Events badge (`Sent`, `First opening`, `Opened`, `Loaded by proxy`, `Verified`, `Failed`, `Locked`), Date (`DD/MM/YYYY, HH:mm`), clickable Subject, From, To, Tags.
   - Clicking the eye icon or Subject opens a detail drawer showing the full event timeline, metadata, template used, and sandboxed preview of the rendered email (with code redacted as `••••••` so logs never expose real OTPs).
   - Optional open tracking via `GET /t/:logId.gif` (1×1 transparent GIF) detecting Gmail/Apple/Yahoo image proxies (`Loaded by proxy`) vs direct opens (`First opening` / `Opened`).
   - Optional `tags` array (up to 5 short tags) accepted on `POST /otp/send`.
   - Capped rolling log history (latest 500 entries) persisted via `src/store.js` (Upstash Redis + in-memory fallback).
2. **12 Built-in Visual Email Templates + Custom HTML Template**
   - 12 distinct, responsive, email-client-safe inline-CSS templates selectable via `template_id` in the Setup UI and `POST /otp/send`:
     `minimal-light`, `modern-card`, `dark-mode`, `corporate-blue`, `emerald-trust`, `sunset-warm`, `terminal-dev`, `split-header`, `soft-pastel`, `high-contrast`, `receipt-style`, `compact-clean`.
   - Custom HTML mode (`custom_html` field, up to 10KB) supporting `{code}`, `{app}`, `{message}`, `{footer}` placeholders; strictly sanitized server-side (strips `<script>`, `<iframe>`, `<object>`, `<embed>`, `<svg>`, `<form>`, `on*` attributes, `javascript:`/`data:`/`vbscript:` URIs) and requires `{code}` to be present.
   - Live setup UI updated with visual template picker, Custom HTML editor tab, live sandboxed preview, and generated code snippets including `template_id` / `custom_html` / `tags`.
3. **Business Gmail Caution & Strictness (Option A)**
   - Live UI warning banner whenever a `@gmail.com` or `@googlemail.com` address is entered, explaining why Google Workspace (custom domain) is strongly recommended.
   - Dedicated caution section in `README.md`.
   - Configurable personal Gmail daily guardrail (`PERSONAL_GMAIL_DAILY_LIMIT`, default `20` emails per 24h per `@gmail.com` sender; `0` disables; returns HTTP `429` with clear explanation).
   - Configurable strict mode (`REQUIRE_BUSINESS_GMAIL=true`) that rejects `@gmail.com` / `@googlemail.com` senders with HTTP `400`.

## Non-Goals
- Multi-user accounts / RBAC on the dashboard (single owner `DASHBOARD_PASSWORD` is right-sized for self-hosters).
- Storing plaintext OTP codes in logs (codes are redacted before saving log previews).
- General non-OTP marketing/bulk email sending.

## Approaches Considered
- **Business Gmail policy:**
  - *Option A (Picked):* Warn in UI/README + soft 20/day guardrail for personal `@gmail.com` + `REQUIRE_BUSINESS_GMAIL=true` hard-block flag. Balances easy local testing with strong protection in real deployments.
  - *Option B (Rejected):* Hard-block `@gmail.com` by default — blocks first-time developers trying to test before buying Google Workspace.
- **Dashboard storage:**
  - Extend existing `src/store.js` (Upstash Redis list/hash capped at 500 entries + in-memory fallback) rather than adding a new database dependency, keeping deployment zero-extra-service on Vercel + Upstash.
- **Open tracking:**
  - Optional 1×1 transparent GIF endpoint (`GET /t/:id.gif`) auto-enabled when a public base URL is available (or `TRACKING_ENABLED !== 'false'`), gracefully updating the log event to `First opening` / `Opened` / `Loaded by proxy` without breaking SMTP delivery.

## Security & Constraints
- Dashboard requires `DASHBOARD_PASSWORD` (constant-time SHA-256 check + signed `HttpOnly; SameSite=Lax` cookie using `OTP_SECRET` / per-process key).
- Logs NEVER store `smtp_pass` or plaintext 6-digit OTP codes.
- Custom HTML is sanitized server-side before rendering and before previewing.
- All existing 25 tests must keep passing alongside new tests for templates, custom HTML sanitization, personal Gmail guardrails, strict mode, log persistence, open tracking, and dashboard auth.
