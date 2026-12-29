# Search Engine Crawlability & Webmaster Verification

This document tracks manual search-console setup and crawl boundaries for **dOTPost** (`https://dotpost.asf.run`).

## Crawlable Public Pages

Only the public landing and pricing/comparison pages are listed in [`public/sitemap.xml`](../public/sitemap.xml):

- `https://dotpost.asf.run/`
- `https://dotpost.asf.run/free-email-otp-api`

## Blocked Routes (`public/robots.txt`)

`OAI-SearchBot` and all general crawlers (`*`) are explicitly disallowed from crawling application, auth, and OTP API paths:

- `/otp` and `/otp/`
- `/api` and `/api/`
- `/auth` and `/auth/`
- `/dashboard` and `/dashboard/`
- `/studio`
- `/keys`
- `/login`
- `/signup`

## Manual Owner Verification Steps (Not a Code Task)

After deploying to `https://dotpost.asf.run`, verify domain ownership manually in both search consoles:

1. **Google Search Console**
   - Open [Google Search Console](https://search.google.com/search-console) and add a **Domain** property for `dotpost.asf.run` (recommended via DNS TXT record so no HTML meta tags or verification files need to be added to `public/`).
   - Once verified, open **Indexing → Sitemaps** and submit `https://dotpost.asf.run/sitemap.xml`.
   - Use **URL Inspection** on `/` and `/free-email-otp-api` to confirm indexing and verify `/robots.txt` is fetched cleanly.

2. **Bing Webmaster Tools**
   - Open [Bing Webmaster Tools](https://www.bing.com/webmasters) and add `https://dotpost.asf.run` (you can import directly from Google Search Console or verify with a DNS CNAME/TXT record).
   - Submit `https://dotpost.asf.run/sitemap.xml` under **Sitemaps**.
   - Check the **robots.txt Tester** to confirm `/otp/`, `/api/`, `/auth/`, and `/dashboard/` are blocked while public pages are allowed.
