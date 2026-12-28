# Contributing to Free OTP Service

Thank you for contributing! Because this project handles authentication codes, SMTP credentials, and user sessions, **security and primary-inbox deliverability come first**.

## Security-First PR Policy

1. **All security-sensitive changes require review** before merge, including changes to:
   - `src/auth.js` (password hashing, JWT signing/verification, session rotation, encryption)
   - `src/app.js` (OTP verification, TOCTOU handling, rate limits, auth middleware, multi-tenant scoping)
   - `src/email-template.js` (HTML sanitization, escaping)
   - `src/store.js` (atomic `takeOtp`/`GETDEL`, tenant isolation queries)
   - `vercel.json` / CSP headers
2. **Never log secrets** — `smtp_pass`, raw OTPs, `OTP_SECRET`, `JWT_SECRET`, and plaintext API keys must never be logged or persisted in plain form.
3. **Tests are mandatory:** Every bugfix or feature must include tests in `test/` using Node's native `node:test` runner. Run `npm test` and confirm 100% pass before opening a PR.

## Local Development

```bash
npm install
npm test
npm start
```

## Reporting a Vulnerability

Please do not open a public GitHub issue for security vulnerabilities. Report them privately to the repository maintainer with steps to reproduce.
