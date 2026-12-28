import { promises as dns } from 'node:dns';

const PERSONAL_GMAIL_RE = /@(gmail\.com|googlemail\.com)$/i;
const EMAIL_BASIC_RE = /^[^\s@<>"'(),;:\\]+@[^\s@<>"'(),;:\\]+\.[^\s@<>"'(),;:\\]+$/;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

const SPAM_PHRASES = [
  { re: /\bACT NOW\b/i, label: 'Contains high-pressure phrase ("ACT NOW")', penalty: 20 },
  { re: /\bURGENT\b/i, label: 'Contains urgency trigger ("URGENT")', penalty: 10 },
  { re: /\bFREE MONEY\b|\bWINNER\b|\bCLICK HERE\b|\b100% FREE\b/i, label: 'Contains common spam trigger phrase', penalty: 25 },
  { re: /!!!+/, label: 'Contains repeated exclamation marks ("!!!")', penalty: 15 },
  { re: /\$\d+|\$\$/, label: 'Contains dollar-sign promotional pattern ("$")', penalty: 15 },
];

export const RECOMMENDED_DNS_RECORDS = {
  spf: 'v=spf1 include:_spf.google.com ~all',
  dkim: 'Generate in Google Admin Console -> Apps -> Google Workspace -> Gmail -> Authenticate email (add TXT at google._domainkey.<yourdomain>)',
  dmarc: 'v=DMARC1; p=quarantine; rua=mailto:dmarc-reports@yourdomain.com',
  postmasterUrl: 'https://postmaster.google.com',
};

/**
 * Returns true if the address is a personal consumer Gmail mailbox.
 */
export function isPersonalGmail(email) {
  return typeof email === 'string' && PERSONAL_GMAIL_RE.test(email.trim());
}

/**
 * Returns true when `email` uses a non-consumer business/custom domain
 * (rejects @gmail.com and @googlemail.com unless `allowPersonal` is true).
 */
export function isBusinessDomain(email, { allowPersonal = false } = {}) {
  if (typeof email !== 'string') return false;
  const trimmed = email.trim();
  if (!EMAIL_BASIC_RE.test(trimmed)) return false;
  if (allowPersonal) return true;
  return !isPersonalGmail(trimmed);
}

/**
 * Extracts and validates the domain portion of an email address or raw hostname.
 */
export function extractDomain(input) {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim().toLowerCase();
  const domain = trimmed.includes('@') ? trimmed.split('@').pop() : trimmed;
  if (!domain || !DOMAIN_RE.test(domain)) return null;
  return domain;
}

/**
 * Looks up SPF, DMARC, and Google Workspace DKIM TXT records for a sender domain.
 * Accepts an injectable `resolveTxt` function for deterministic unit tests.
 */
export async function validateDnsRecords(
  domainInput,
  { resolveTxt = dns.resolveTxt, dkimSelector = 'google' } = {},
) {
  const domain = extractDomain(domainInput);
  if (!domain) {
    return { valid: false, error: 'Invalid domain name' };
  }

  const lookup = async (host) => {
    try {
      const records = await resolveTxt(host);
      return records.map((chunks) => (Array.isArray(chunks) ? chunks.join('') : String(chunks)));
    } catch {
      return [];
    }
  };

  const [rootTxt, dmarcTxt, dkimTxt] = await Promise.all([
    lookup(domain),
    lookup(`_dmarc.${domain}`),
    lookup(`${dkimSelector}._domainkey.${domain}`),
  ]);

  const spfRecord = rootTxt.find((r) => /^v=spf1\b/i.test(r.trim())) || null;
  const spfIncludesGoogle = Boolean(spfRecord && /include:_spf\.google\.com/i.test(spfRecord));

  const dmarcRecord = dmarcTxt.find((r) => /^v=DMARC1\b/i.test(r.trim())) || null;
  const dmarcPolicyMatch = dmarcRecord?.match(/\bp=(none|quarantine|reject)\b/i);
  const dmarcPolicy = dmarcPolicyMatch ? dmarcPolicyMatch[1].toLowerCase() : null;

  const dkimRecord = dkimTxt.find((r) => /v=DKIM1|k=rsa|p=[A-Za-z0-9+/=]{16,}/i.test(r)) || null;

  const warnings = [];
  if (!spfRecord) {
    warnings.push(`Missing SPF record. Add TXT: ${RECOMMENDED_DNS_RECORDS.spf}`);
  } else if (!spfIncludesGoogle) {
    warnings.push('SPF record found, but it does not include _spf.google.com.');
  }
  if (!dkimRecord) {
    warnings.push(`No DKIM record detected at ${dkimSelector}._domainkey.${domain}. Enable DKIM in Google Admin Console.`);
  }
  if (!dmarcRecord) {
    warnings.push(`Missing DMARC record at _dmarc.${domain}. Add TXT: v=DMARC1; p=quarantine; rua=mailto:dmarc-reports@${domain}`);
  } else if (dmarcPolicy === 'none') {
    warnings.push('DMARC policy is p=none (monitoring only). Consider p=quarantine or p=reject once verified.');
  }

  const score =
    (spfRecord ? (spfIncludesGoogle ? 35 : 20) : 0) +
    (dkimRecord ? 35 : 0) +
    (dmarcRecord ? (dmarcPolicy && dmarcPolicy !== 'none' ? 30 : 20) : 0);

  return {
    valid: true,
    domain,
    score,
    spf: { found: Boolean(spfRecord), includesGoogle: spfIncludesGoogle, record: spfRecord },
    dkim: { found: Boolean(dkimRecord), selector: dkimSelector, record: dkimRecord },
    dmarc: { found: Boolean(dmarcRecord), policy: dmarcPolicy, record: dmarcRecord },
    warnings,
    recommended: {
      spf: RECOMMENDED_DNS_RECORDS.spf,
      dkimHost: `${dkimSelector}._domainkey.${domain}`,
      dmarcHost: `_dmarc.${domain}`,
      dmarc: `v=DMARC1; p=quarantine; rua=mailto:dmarc-reports@${domain}`,
    },
  };
}

/**
 * Scores an email subject + HTML + plain text for primary-inbox deliverability.
 * Penalizes marketing/spam signals (ALL CAPS subject, spam words, excess links,
 * tracking pixels, heavy images with little text).
 */
export function scoreTemplate({ subject = '', html = '', text = '' } = {}) {
  let score = 100;
  const warnings = [];

  const cleanSubject = String(subject || '').trim();
  const lettersOnly = cleanSubject.replace(/[^A-Za-z]/g, '');
  if (lettersOnly.length >= 6 && lettersOnly === lettersOnly.toUpperCase()) {
    score -= 20;
    warnings.push('Subject line is ALL CAPS — use normal sentence case for transactional OTP mail.');
  }

  const combined = `${cleanSubject}\n${text || ''}\n${String(html || '').replace(/<[^>]+>/g, ' ')}`;
  for (const rule of SPAM_PHRASES) {
    if (rule.re.test(combined)) {
      score -= rule.penalty;
      warnings.push(rule.label);
    }
  }

  const htmlStr = String(html || '');
  const linkCount = (htmlStr.match(/<a\b[^>]*href=/gi) || []).length;
  if (linkCount > 2) {
    score -= Math.min(25, (linkCount - 2) * 8);
    warnings.push(`Contains ${linkCount} hyperlinks — keep transactional OTP emails minimal (0–2 links).`);
  }

  const imgTags = htmlStr.match(/<img\b[^>]*>/gi) || [];
  const hasTrackingPixel = imgTags.some((tag) => /width\s*=\s*["']?1["']?|\/t\/[0-9a-f]{24}\.gif/i.test(tag));
  if (hasTrackingPixel) {
    score -= 10;
    warnings.push('Open-tracking pixel detected — set TRACK_OPENS=false for best primary-inbox placement.');
  }

  const visibleText = htmlStr.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  if (imgTags.length > 1 && visibleText.length < 120) {
    score -= 15;
    warnings.push('High image-to-text ratio — include clear plain text alongside any images.');
  }

  if (!String(text || '').trim()) {
    score -= 15;
    warnings.push('Missing plain-text fallback part.');
  }

  const finalScore = Math.max(0, Math.min(100, score));
  const grade =
    finalScore >= 90 ? 'A' : finalScore >= 75 ? 'B' : finalScore >= 60 ? 'C' : 'D';

  return {
    score: finalScore,
    grade,
    linkCount,
    imageCount: imgTags.length,
    hasTrackingPixel,
    warnings,
  };
}

/**
 * Evaluates a sender's failure/bounce rate to decide if auto-pause should trigger.
 */
export function evaluateSenderHealth(
  senderStats,
  { failRateThreshold = 0.5, minSamples = 10 } = {},
) {
  if (!senderStats || failRateThreshold <= 0) {
    return { paused: false, failRate: 0, samples: 0 };
  }
  const samples = Number(senderStats.count) || 0;
  const failed = Number(senderStats.failed) || 0;
  const failRate = samples > 0 ? failed / samples : 0;
  const paused = samples >= minSamples && failRate >= failRateThreshold;
  return { paused, failRate, samples, failed, threshold: failRateThreshold };
}
