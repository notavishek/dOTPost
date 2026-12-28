import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as htmlparser2 from 'htmlparser2';

// Vercel's serverless bytecode loader intercepts CJS Module._load and rejects require(esm)
// even on Node 22+/26, which causes sanitize-html@2.19+'s require('htmlparser2') to throw
// ERR_REQUIRE_ESM against pure-ESM htmlparser2@12. Pre-seeding require.cache from our
// standard ESM import satisfies sanitize-html cleanly across all runtimes.
const _require = createRequire(import.meta.url);
const sanitizeHtmlEntry = _require.resolve('sanitize-html');
const sanitizeHtmlRequire = createRequire(sanitizeHtmlEntry);
const htmlparser2Entry = sanitizeHtmlRequire.resolve('htmlparser2');
if (!_require.cache[htmlparser2Entry]) {
  _require.cache[htmlparser2Entry] = {
    id: htmlparser2Entry,
    filename: htmlparser2Entry,
    loaded: true,
    exports: { ...htmlparser2 },
  };
}
const { default: sanitizeHtml } = await import('sanitize-html');

// Default email wording lives in otp.config.json (callers can also override
// app_name, subject, message, footer, template_id and custom_html per request).

export const APP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,49}$/;
export const LIMITS = { subject: 150, message: 1000, footer: 500, customHtml: 10_000 };

const escapeHtml = (s) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const toHtml = (text) => escapeHtml(text).replace(/\r?\n/g, '<br>');

const pixelTag = (url) =>
  url
    ? `\n<img src="${escapeHtml(url)}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0;opacity:0" />`
    : '';

export const DEFAULT_CUSTOM_HTML = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:0 auto;padding:28px;border:1px solid #e5e7eb;border-radius:12px;background:#ffffff;color:#111827">
  <h2 style="margin:0 0 12px;font-size:20px">{app}</h2>
  <p style="margin:0 0 18px;font-size:15px;line-height:1.5;color:#374151">{message}</p>
  <div style="font-size:32px;font-weight:700;letter-spacing:8px;text-align:center;padding:16px;border-radius:8px;background:#eef2ff;color:#312e81;font-family:'Courier New',monospace;margin:0 0 18px">{code}</div>
  <p style="margin:0;font-size:13px;line-height:1.5;color:#6b7280">{footer}</p>
</div>`;

/**
 * 12 built-in visual email templates using inline CSS safe for Gmail, Outlook & Apple Mail.
 */
export const TEMPLATE_CATALOG = Object.freeze([
  {
    id: 'minimal-light',
    name: 'Clean Minimal',
    category: 'Minimal',
    accent: '#4f46e5',
    bg: '#ffffff',
    render: ({ appName, message, code, footer }) =>
      `<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#111827;background:#ffffff">
${message ? `<p style="font-size:16px;line-height:1.5;margin:0 0 16px">${toHtml(message)}</p>` : ''}
<div style="font-size:32px;font-weight:bold;letter-spacing:8px;text-align:center;background:#f3f4f6;border-radius:8px;padding:16px;margin:0 0 16px;font-family:'Courier New',monospace;color:#111827">${code}</div>
${footer ? `<p style="font-size:13px;line-height:1.5;color:#6b7280;margin:0">${toHtml(footer)}</p>` : ''}
</div>`,
  },
  {
    id: 'modern-card',
    name: 'Modern Indigo',
    category: 'SaaS',
    accent: '#4f46e5',
    bg: '#f3f4f6',
    render: ({ appName, message, code, footer }) =>
      `<div style="background:#f3f4f6;padding:32px 16px;font-family:Arial,Helvetica,sans-serif">
<div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e5e7eb">
  <div style="height:6px;background:#4f46e5"></div>
  <div style="padding:28px">
    <div style="font-size:13px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#4f46e5;margin:0 0 10px">${escapeHtml(appName)}</div>
    ${message ? `<p style="font-size:15px;line-height:1.6;color:#374151;margin:0 0 20px">${toHtml(message)}</p>` : ''}
    <div style="font-size:34px;font-weight:700;letter-spacing:10px;text-align:center;background:#eef2ff;color:#312e81;border:1px solid #c7d2fe;border-radius:10px;padding:18px;margin:0 0 20px;font-family:'Courier New',monospace">${code}</div>
    ${footer ? `<p style="font-size:12px;line-height:1.5;color:#6b7280;margin:0">${toHtml(footer)}</p>` : ''}
  </div>
</div>
</div>`,
  },
  {
    id: 'dark-mode',
    name: 'Midnight Dark',
    category: 'Modern',
    accent: '#38bdf8',
    bg: '#0f172a',
    render: ({ appName, message, code, footer }) =>
      `<div style="background:#0f172a;padding:32px 16px;font-family:Arial,Helvetica,sans-serif">
<div style="max-width:480px;margin:0 auto;background:#1e293b;border:1px solid #334155;border-radius:14px;padding:28px;color:#f8fafc">
  <div style="font-size:14px;font-weight:700;color:#38bdf8;letter-spacing:0.5px;margin:0 0 12px">${escapeHtml(appName)}</div>
  ${message ? `<p style="font-size:15px;line-height:1.6;color:#cbd5e1;margin:0 0 20px">${toHtml(message)}</p>` : ''}
  <div style="font-size:34px;font-weight:700;letter-spacing:10px;text-align:center;background:#0f172a;color:#38bdf8;border:1px solid #38bdf8;border-radius:10px;padding:18px;margin:0 0 20px;font-family:'Courier New',monospace">${code}</div>
  ${footer ? `<p style="font-size:12px;line-height:1.5;color:#94a3b8;margin:0">${toHtml(footer)}</p>` : ''}
</div>
</div>`,
  },
  {
    id: 'corporate-blue',
    name: 'Enterprise Blue',
    category: 'Business',
    accent: '#1d4ed8',
    bg: '#eff6ff',
    render: ({ appName, message, code, footer }) =>
      `<div style="background:#f8fafc;padding:28px 16px;font-family:Arial,Helvetica,sans-serif">
<div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #dbeafe;border-radius:8px;overflow:hidden">
  <div style="background:#1e3a8a;color:#ffffff;padding:18px 24px;font-size:17px;font-weight:700">${escapeHtml(appName)}</div>
  <div style="padding:24px;color:#1f2937">
    ${message ? `<p style="font-size:15px;line-height:1.6;margin:0 0 18px">${toHtml(message)}</p>` : ''}
    <div style="font-size:30px;font-weight:700;letter-spacing:8px;text-align:center;background:#eff6ff;color:#1e3a8a;border-left:4px solid #1d4ed8;padding:16px;margin:0 0 18px;font-family:'Courier New',monospace">${code}</div>
    ${footer ? `<p style="font-size:12px;line-height:1.5;color:#64748b;border-top:1px solid #e2e8f0;padding-top:14px;margin:0">${toHtml(footer)}</p>` : ''}
  </div>
</div>
</div>`,
  },
  {
    id: 'emerald-trust',
    name: 'Emerald Security',
    category: 'Security',
    accent: '#059669',
    bg: '#ecfdf5',
    render: ({ appName, message, code, footer }) =>
      `<div style="background:#f0fdf4;padding:28px 16px;font-family:Arial,Helvetica,sans-serif">
<div style="max-width:480px;margin:0 auto;background:#ffffff;border:1px solid #a7f3d0;border-radius:12px;padding:26px">
  <div style="display:inline-block;background:#ecfdf5;color:#047857;font-size:12px;font-weight:700;padding:4px 10px;border-radius:999px;margin:0 0 12px">SECURITY VERIFICATION · ${escapeHtml(appName)}</div>
  ${message ? `<p style="font-size:15px;line-height:1.6;color:#1f2937;margin:0 0 18px">${toHtml(message)}</p>` : ''}
  <div style="font-size:32px;font-weight:700;letter-spacing:8px;text-align:center;background:#ecfdf5;color:#065f46;border:1px dashed #10b981;border-radius:10px;padding:16px;margin:0 0 18px;font-family:'Courier New',monospace">${code}</div>
  ${footer ? `<p style="font-size:12px;line-height:1.5;color:#6b7280;margin:0">${toHtml(footer)}</p>` : ''}
</div>
</div>`,
  },
  {
    id: 'sunset-warm',
    name: 'Sunset Coral',
    category: 'Friendly',
    accent: '#ea580c',
    bg: '#fff7ed',
    render: ({ appName, message, code, footer }) =>
      `<div style="background:#fff7ed;padding:28px 16px;font-family:Arial,Helvetica,sans-serif">
<div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #fed7aa">
  <div style="background:linear-gradient(135deg,#f97316,#e11d48);color:#ffffff;padding:20px 24px">
    <div style="font-size:18px;font-weight:700">${escapeHtml(appName)}</div>
    <div style="font-size:12px;opacity:0.9;margin-top:2px">One-time verification code</div>
  </div>
  <div style="padding:24px;color:#1f2937">
    ${message ? `<p style="font-size:15px;line-height:1.6;margin:0 0 18px">${toHtml(message)}</p>` : ''}
    <div style="font-size:32px;font-weight:700;letter-spacing:8px;text-align:center;background:#fff7ed;color:#9a3412;border-radius:10px;padding:16px;margin:0 0 18px;font-family:'Courier New',monospace">${code}</div>
    ${footer ? `<p style="font-size:12px;line-height:1.5;color:#78716c;margin:0">${toHtml(footer)}</p>` : ''}
  </div>
</div>
</div>`,
  },
  {
    id: 'terminal-dev',
    name: 'Developer Terminal',
    category: 'Developer',
    accent: '#22c55e',
    bg: '#09090b',
    render: ({ appName, message, code, footer }) =>
      `<div style="background:#09090b;padding:28px 16px;font-family:'Courier New',Courier,monospace">
<div style="max-width:500px;margin:0 auto;background:#18181b;border:1px solid #27272a;border-radius:10px;overflow:hidden;color:#e4e4e7">
  <div style="background:#27272a;padding:10px 16px;font-size:12px;color:#a1a1aa">$ auth --app="${escapeHtml(appName)}"</div>
  <div style="padding:22px">
    ${message ? `<p style="font-size:14px;line-height:1.6;color:#d4d4d8;margin:0 0 16px">&gt; ${toHtml(message)}</p>` : ''}
    <div style="font-size:30px;font-weight:700;letter-spacing:10px;text-align:center;background:#09090b;color:#4ade80;border:1px solid #22c55e;border-radius:6px;padding:16px;margin:0 0 16px">${code}</div>
    ${footer ? `<p style="font-size:12px;line-height:1.5;color:#71717a;margin:0"># ${toHtml(footer)}</p>` : ''}
  </div>
</div>
</div>`,
  },
  {
    id: 'split-header',
    name: 'Split Accent',
    category: 'Editorial',
    accent: '#7c3aed',
    bg: '#ffffff',
    render: ({ appName, message, code, footer }) =>
      `<div style="font-family:Arial,Helvetica,sans-serif;max-width:500px;margin:0 auto;padding:24px;background:#ffffff">
<div style="border-left:5px solid #7c3aed;padding-left:20px">
  <div style="font-size:18px;font-weight:700;color:#111827;margin:0 0 8px">${escapeHtml(appName)}</div>
  ${message ? `<p style="font-size:15px;line-height:1.6;color:#4b5563;margin:0 0 18px">${toHtml(message)}</p>` : ''}
  <div style="font-size:34px;font-weight:700;letter-spacing:8px;color:#5b21b6;background:#f5f3ff;border-radius:8px;padding:14px 20px;display:inline-block;margin:0 0 18px;font-family:'Courier New',monospace">${code}</div>
  ${footer ? `<p style="font-size:12px;line-height:1.5;color:#6b7280;margin:0">${toHtml(footer)}</p>` : ''}
</div>
</div>`,
  },
  {
    id: 'soft-pastel',
    name: 'Soft Lavender',
    category: 'Friendly',
    accent: '#8b5cf6',
    bg: '#faf5ff',
    render: ({ appName, message, code, footer }) =>
      `<div style="background:#faf5ff;padding:32px 16px;font-family:Arial,Helvetica,sans-serif">
<div style="max-width:460px;margin:0 auto;background:#ffffff;border-radius:20px;padding:28px;text-align:center;border:1px solid #e9d5ff">
  <div style="font-size:14px;font-weight:700;color:#7c3aed;margin:0 0 10px">${escapeHtml(appName)}</div>
  ${message ? `<p style="font-size:15px;line-height:1.6;color:#4b5563;margin:0 0 20px">${toHtml(message)}</p>` : ''}
  <div style="font-size:34px;font-weight:700;letter-spacing:9px;background:#f3e8ff;color:#581c87;border-radius:14px;padding:16px;margin:0 0 20px;font-family:'Courier New',monospace">${code}</div>
  ${footer ? `<p style="font-size:12px;line-height:1.5;color:#6b7280;margin:0">${toHtml(footer)}</p>` : ''}
</div>
</div>`,
  },
  {
    id: 'high-contrast',
    name: 'High-Contrast Bold',
    category: 'Accessible',
    accent: '#111827',
    bg: '#ffffff',
    render: ({ appName, message, code, footer }) =>
      `<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;padding:24px;background:#ffffff;color:#000000">
<div style="border:3px solid #000000;padding:24px">
  <div style="font-size:16px;font-weight:900;text-transform:uppercase;letter-spacing:1.5px;margin:0 0 12px">${escapeHtml(appName)}</div>
  ${message ? `<p style="font-size:16px;line-height:1.5;color:#000000;margin:0 0 18px">${toHtml(message)}</p>` : ''}
  <div style="font-size:38px;font-weight:900;letter-spacing:10px;text-align:center;background:#000000;color:#ffffff;padding:18px;margin:0 0 18px;font-family:'Courier New',monospace">${code}</div>
  ${footer ? `<p style="font-size:13px;line-height:1.5;color:#111827;margin:0">${toHtml(footer)}</p>` : ''}
</div>
</div>`,
  },
  {
    id: 'receipt-style',
    name: 'Ticket / Receipt',
    category: 'Minimal',
    accent: '#334155',
    bg: '#f8fafc',
    render: ({ appName, message, code, footer }) =>
      `<div style="background:#f1f5f9;padding:28px 16px;font-family:'Courier New',Courier,monospace">
<div style="max-width:440px;margin:0 auto;background:#ffffff;border:1px solid #cbd5e1;padding:24px;color:#0f172a">
  <div style="text-align:center;font-size:15px;font-weight:700;padding-bottom:12px;border-bottom:2px dashed #cbd5e1;margin-bottom:16px">${escapeHtml(appName)} · VERIFICATION</div>
  ${message ? `<p style="font-size:13px;line-height:1.6;color:#334155;margin:0 0 16px">${toHtml(message)}</p>` : ''}
  <div style="font-size:32px;font-weight:700;letter-spacing:10px;text-align:center;padding:14px;border-top:1px dashed #94a3b8;border-bottom:1px dashed #94a3b8;margin:0 0 16px;color:#0f172a">${code}</div>
  ${footer ? `<p style="font-size:11px;line-height:1.5;color:#64748b;margin:0">${toHtml(footer)}</p>` : ''}
</div>
</div>`,
  },
  {
    id: 'compact-clean',
    name: 'Compact Quick-Read',
    category: 'Minimal',
    accent: '#0284c7',
    bg: '#ffffff',
    render: ({ appName, message, code, footer }) =>
      `<div style="font-family:Arial,Helvetica,sans-serif;max-width:420px;margin:0 auto;padding:18px;color:#111827;background:#ffffff;border:1px solid #e5e7eb;border-radius:10px">
<div style="font-size:12px;color:#0284c7;font-weight:700;margin:0 0 6px">${escapeHtml(appName)}</div>
${message ? `<p style="font-size:14px;line-height:1.45;margin:0 0 12px;color:#374151">${toHtml(message)}</p>` : ''}
<div style="font-size:28px;font-weight:700;letter-spacing:6px;text-align:center;background:#f0f9ff;color:#0369a1;border-radius:6px;padding:12px;margin:0 0 12px;font-family:'Courier New',monospace">${code}</div>
${footer ? `<p style="font-size:11px;line-height:1.4;color:#6b7280;margin:0">${toHtml(footer)}</p>` : ''}
</div>`,
  },
]);

const TEMPLATE_BY_ID = new Map(TEMPLATE_CATALOG.map((t) => [t.id, t]));

/** Safe metadata list sent to the UI (excludes render functions). */
export const TEMPLATE_LIST = Object.freeze(
  TEMPLATE_CATALOG.map(({ id, name, category, accent, bg }) => ({ id, name, category, accent, bg })),
);

export const DEFAULT_TEMPLATE = Object.freeze({
  appName: 'MyApp',
  subject: 'Your {app} verification code',
  message: 'Use this code to verify your email for {app}:',
  footer: "This code expires in 5 minutes. If you didn't request it, you can safely ignore this email.",
  templateId: 'minimal-light',
  customHtml: '',
});

const CSS_COLOR_RE =
  /^(?:#[0-9a-f]{3,8}|rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\)|rgba\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*(?:0|1|0?\.\d+)\s*\)|transparent|inherit|currentColor|[a-z]{3,20})$/i;
const CSS_SPACING_RE =
  /^(?:0|auto|(?:\d+(?:\.\d+)?(?:px|em|rem|%))(?:\s+(?:0|auto|\d+(?:\.\d+)?(?:px|em|rem|%))){0,3})$/i;
const CSS_SIZE_RE = /^(?:0|auto|\d+(?:\.\d+)?(?:px|em|rem|%))$/i;
const CSS_BORDER_RE =
  /^(?:none|0|\d+(?:\.\d+)?px\s+(?:solid|dashed|dotted)\s+(?:#[0-9a-f]{3,8}|rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\)|[a-z]{3,20}))$/i;

const URL_TEXT_RE = /https?:\/\/|(?<![a-z0-9@])\bwww\.[a-z0-9-]+/i;

export function containsUrl(text) {
  return typeof text === 'string' && URL_TEXT_RE.test(text);
}

function isAllowedHostUrl(rawUrl, allowedHost) {
  if (!rawUrl || !allowedHost) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    const target = allowedHost.toLowerCase();
    return host === target || host.endsWith(`.${target}`);
  } catch {
    return false;
  }
}

const BASE_ALLOWED_TAGS = [
  'div', 'p', 'span', 'br', 'hr',
  'h1', 'h2', 'h3', 'h4',
  'strong', 'b', 'em', 'i', 'u', 'small', 'code', 'pre', 'blockquote',
  'ul', 'ol', 'li',
  'table', 'thead', 'tbody', 'tr', 'td', 'th',
];

function buildSanitizeOptions({ allowLinks = false, allowedHost = '' } = {}) {
  return {
    nestingLimit: 20,
    allowedTags: allowLinks ? [...BASE_ALLOWED_TAGS, 'a', 'img'] : BASE_ALLOWED_TAGS,
    nonTextTags: [
      'script', 'style', 'textarea', 'option', 'noscript',
      'iframe', 'object', 'embed', 'applet', 'svg', 'math', 'form', 'template',
    ],
    allowedAttributes: {
      '*': ['style', 'dir', 'lang'],
      ...(allowLinks
        ? {
            a: ['href', 'title', 'target', 'rel', 'style'],
            img: ['src', 'alt', 'width', 'height', 'style'],
          }
        : {}),
      table: ['align', 'width', 'cellpadding', 'cellspacing', 'border', 'bgcolor', 'role', 'style'],
      tr: ['align', 'valign', 'bgcolor', 'style'],
      td: ['align', 'valign', 'width', 'bgcolor', 'colspan', 'rowspan', 'style'],
      th: ['align', 'valign', 'width', 'bgcolor', 'colspan', 'rowspan', 'style'],
    },
    allowedSchemes: ['https', 'mailto'],
    allowedSchemesByTag: {
      img: ['https'],
    },
    allowProtocolRelative: false,
    allowedStyles: {
      '*': {
        color: [CSS_COLOR_RE],
        background: [CSS_COLOR_RE],
        'background-color': [CSS_COLOR_RE],
        'font-family': [/^[a-zA-Z0-9,\s'"-]+$/],
        'font-size': [/^\d+(?:\.\d+)?(?:px|em|rem|%)$/i],
        'font-weight': [/^(?:normal|bold|bolder|lighter|[1-9]00)$/i],
        'font-style': [/^(?:normal|italic)$/i],
        'line-height': [/^(?:normal|\d+(?:\.\d+)?(?:px|em|rem|%)?)$/i],
        'letter-spacing': [/^(?:normal|-?\d+(?:\.\d+)?(?:px|em|rem))$/i],
        'text-align': [/^(?:left|right|center|justify)$/i],
        'text-decoration': [/^(?:none|underline|line-through)$/i],
        'text-transform': [/^(?:none|uppercase|lowercase|capitalize)$/i],
        margin: [CSS_SPACING_RE],
        'margin-top': [CSS_SIZE_RE],
        'margin-bottom': [CSS_SIZE_RE],
        'margin-left': [CSS_SIZE_RE],
        'margin-right': [CSS_SIZE_RE],
        padding: [CSS_SPACING_RE],
        'padding-top': [CSS_SIZE_RE],
        'padding-bottom': [CSS_SIZE_RE],
        'padding-left': [CSS_SIZE_RE],
        'padding-right': [CSS_SIZE_RE],
        border: [CSS_BORDER_RE],
        'border-top': [CSS_BORDER_RE],
        'border-bottom': [CSS_BORDER_RE],
        'border-left': [CSS_BORDER_RE],
        'border-right': [CSS_BORDER_RE],
        'border-radius': [CSS_SPACING_RE],
        width: [CSS_SIZE_RE],
        'max-width': [CSS_SIZE_RE],
        display: [/^(?:block|inline|inline-block|table|table-cell|none)$/i],
        opacity: [/^(?:0|1|0?\.\d+)$/],
      },
    },
    transformTags: allowLinks
      ? {
          a: (tagName, attribs) => {
            if (allowedHost && !isAllowedHostUrl(attribs.href, allowedHost)) {
              const { href: _drop, target: _t, rel: _r, ...rest } = attribs;
              return { tagName: 'span', attribs: rest };
            }
            return {
              tagName,
              attribs:
                attribs.target === '_blank'
                  ? { ...attribs, rel: 'noopener noreferrer' }
                  : attribs,
            };
          },
          img: (tagName, attribs) => {
            if (allowedHost && !isAllowedHostUrl(attribs.src, allowedHost)) {
              return { tagName: 'span', attribs: {} };
            }
            return { tagName, attribs };
          },
        }
      : {},
  };
}

/**
 * Sanitizes user-supplied custom HTML templates using sanitize-html with a strict
 * allowlist. Strips <a> and <img> by default (allowLinks=false); when links are
 * enabled with allowedHost, restricts href/src to https:// on allowedHost.
 */
export function sanitizeCustomHtml(html, opts = {}) {
  return sanitizeHtml(String(html), buildSanitizeOptions(opts)).trim();
}

/**
 * Checks a template object. Missing fields fall back to the defaults.
 * @returns {{ template: typeof DEFAULT_TEMPLATE } | { errors: Record<string, string> }}
 */
export function validateTemplate(
  input = {},
  { allowLinks = false, allowTextUrls = false, allowedHost = '' } = {},
) {
  const merged = { ...DEFAULT_TEMPLATE, ...input };
  const errors = {};
  const template = {};

  for (const field of ['appName', 'subject', 'message', 'footer', 'templateId', 'customHtml']) {
    if (typeof merged[field] !== 'string') {
      errors[field] = 'Must be text.';
      continue;
    }
    template[field] = merged[field].trim();
  }
  if (Object.keys(errors).length) return { errors };

  // Subjects are a single header line.
  template.subject = template.subject.replace(/[\r\n]+/g, ' ');

  if (!APP_NAME_RE.test(template.appName)) {
    errors.appName = 'Use 1–50 letters, numbers, spaces, "_", "." or "-". Must start with a letter or number.';
  }
  if (!template.subject) errors.subject = 'Subject is required.';
  for (const field of ['subject', 'message', 'footer']) {
    if (template[field].length > LIMITS[field]) {
      errors[field] = `Keep it under ${LIMITS[field]} characters.`;
    } else if (!allowTextUrls && containsUrl(template[field])) {
      errors[field] = 'Links/URLs are not allowed in OTP text fields.';
    }
  }

  if (template.templateId !== 'custom' && !TEMPLATE_BY_ID.has(template.templateId)) {
    errors.templateId = 'Unknown template_id. Pick one of the 12 built-in templates or "custom".';
  }

  if (template.customHtml.length > LIMITS.customHtml) {
    errors.customHtml = `Keep custom HTML under ${LIMITS.customHtml} characters.`;
  } else if (template.templateId === 'custom') {
    const cleaned = sanitizeCustomHtml(template.customHtml, { allowLinks, allowedHost });
    if (!cleaned) {
      errors.customHtml = 'Custom HTML is required when template_id is "custom".';
    } else if (!cleaned.includes('{code}')) {
      errors.customHtml = 'Custom HTML must include the {code} placeholder so the 6-digit OTP is shown.';
    } else {
      template.customHtml = cleaned;
    }
  }

  return Object.keys(errors).length ? { errors } : { template };
}

/** Reads otp.config.json. A missing file means "use the defaults". */
export async function loadTemplate(filePath) {
  let raw;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { ...DEFAULT_TEMPLATE };
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${filePath} is not valid JSON.`);
  }
  const result = validateTemplate(parsed);
  if (result.errors) {
    const details = Object.entries(result.errors).map(([k, v]) => `${k}: ${v}`).join('; ');
    throw new Error(`${filePath} has invalid values (${details}).`);
  }
  return result.template;
}

/**
 * Builds the email using one of the 12 built-in visual templates or sanitized
 * custom HTML. Template text fields are always HTML-escaped.
 *
 * @param {typeof DEFAULT_TEMPLATE} template
 * @param {{ code: string, appName?: string, trackingPixelUrl?: string }} values
 */
export function renderEmail(
  template,
  { code, appName = template.appName, trackingPixelUrl = '', allowLinks = false, allowedHost = '' },
) {
  const fill = (s) => (s || '').replaceAll('{app}', appName);
  const subject = fill(template.subject);
  const message = fill(template.message);
  const footer = fill(template.footer);

  const text = [message, code, footer].filter(Boolean).join('\n\n');

  let bodyHtml;
  const tplId = template.templateId || 'minimal-light';
  if (tplId === 'custom' && template.customHtml) {
    const safeHtml = sanitizeCustomHtml(template.customHtml, { allowLinks, allowedHost });
    bodyHtml = safeHtml
      .replaceAll('{app}', escapeHtml(appName))
      .replaceAll('{message}', toHtml(message))
      .replaceAll('{footer}', toHtml(footer))
      .replaceAll('{code}', escapeHtml(String(code)));
  } else {
    const entry = TEMPLATE_BY_ID.get(tplId) || TEMPLATE_BY_ID.get('minimal-light');
    bodyHtml = entry.render({ appName, message, code: escapeHtml(String(code)), footer });
  }

  const html = bodyHtml + pixelTag(trackingPixelUrl);
  return { subject, text, html };
}
