import crypto from 'node:crypto';
import pg from 'pg';

const SWEEP_INTERVAL_MS = 10 * 60 * 1000;
export const MAX_LOGS = 500;
const MAX_EVENTS_PER_LOG = 25;
const MAX_AUDIT_LOGS = 500;
const LOG_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days in Redis

const OPEN_STATUSES = new Set(['First opening', 'Opened', 'Loaded by proxy']);

function summarizeRow(entry) {
  const { htmlPreview: _omit, ...rest } = entry;
  return rest;
}

function applyLogEvent(entry, event, nextStatus) {
  const events = Array.isArray(entry.events) ? [...entry.events] : [];
  if (events.length < MAX_EVENTS_PER_LOG) {
    events.push(event);
  }
  // Never downgrade a terminal "Verified" status back to an open/proxy status.
  let status = entry.status;
  if (nextStatus) {
    if (entry.status !== 'Verified' || nextStatus === 'Verified') {
      status = nextStatus;
    }
  }
  return { ...entry, status, events };
}

function filterAndSummarizeLogs(
  allEntries,
  { limit = 50, offset = 0, status = '', from = '', search = '', tag = '', since = 0, userId = null } = {},
) {
  // Multi-tenant isolation: when userId is provided, only consider that user's logs.
  const entries = userId
    ? allEntries.filter((e) => e.userId === userId)
    : allEntries;

  // Build per-sender dashboard summaries across all visible logs in a single pass.
  const senderMap = new Map();
  for (const e of entries) {
    if (!e.from) continue;
    const key = e.from.toLowerCase();
    let cur = senderMap.get(key);
    if (!cur) {
      cur = {
        email: e.from,
        count: 0,
        sent: 0,
        opened: 0,
        verified: 0,
        failed: 0,
        locked: 0,
        lastActivityAt: e.createdAt || 0,
        apps: [],
      };
      senderMap.set(key, cur);
    }
    cur.count += 1;
    if (e.status === 'Sent') cur.sent += 1;
    else if (OPEN_STATUSES.has(e.status)) cur.opened += 1;
    else if (e.status === 'Verified') cur.verified += 1;
    else if (e.status === 'Failed') cur.failed += 1;
    else if (e.status === 'Locked') cur.locked += 1;
    if ((e.createdAt || 0) > cur.lastActivityAt) cur.lastActivityAt = e.createdAt;
    if (e.appName && !cur.apps.includes(e.appName) && cur.apps.length < 3) {
      cur.apps.push(e.appName);
    }
  }
  const senders = [...senderMap.values()].sort(
    (a, b) => b.lastActivityAt - a.lastActivityAt || b.count - a.count,
  );

  const fromFilter = from.trim().toLowerCase();
  const sinceMs = Number(since) > 0 ? Number(since) : 0;
  const scopedBySender = entries.filter((e) => {
    if (fromFilter && (e.from || '').toLowerCase() !== fromFilter) return false;
    if (sinceMs > 0 && (Number(e.createdAt) || 0) < sinceMs) return false;
    return true;
  });

  const stats = {
    total: scopedBySender.length,
    sent: 0,
    opened: 0,
    verified: 0,
    failed: 0,
    locked: 0,
  };
  for (const e of scopedBySender) {
    if (e.status === 'Sent') stats.sent += 1;
    else if (OPEN_STATUSES.has(e.status)) stats.opened += 1;
    else if (e.status === 'Verified') stats.verified += 1;
    else if (e.status === 'Failed') stats.failed += 1;
    else if (e.status === 'Locked') stats.locked += 1;
  }

  const q = search.trim().toLowerCase();
  const statusFilter = status.trim().toLowerCase();
  const tagFilter = tag.trim().toLowerCase();

  const filtered = scopedBySender.filter((e) => {
    if (statusFilter && statusFilter !== 'all') {
      if (statusFilter === 'opened-any') {
        if (!OPEN_STATUSES.has(e.status)) return false;
      } else if (e.status.toLowerCase() !== statusFilter) {
        return false;
      }
    }
    if (tagFilter) {
      const tags = Array.isArray(e.tags) ? e.tags : [];
      if (!tags.some((t) => t.toLowerCase() === tagFilter)) return false;
    }
    if (q) {
      const hay = [
        e.subject,
        e.from,
        e.to,
        e.appName,
        e.status,
        ...(Array.isArray(e.tags) ? e.tags : []),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const safeOffset = Math.max(0, Number(offset) || 0);
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
  const page = filtered.slice(safeOffset, safeOffset + safeLimit).map(summarizeRow);

  return {
    total: entries.length,
    filteredTotal: filtered.length,
    senders,
    stats,
    logs: page,
  };
}

/**
 * In-memory store for local development, self-hosted default, and deterministic tests.
 * Implements both OTP/rate-limit operations and SaaS multi-tenant models.
 */
export function createMemoryStore({ now = Date.now } = {}) {
  const otps = new Map();
  const challenges = new Map();
  const activeChallengeByScope = new Map();
  const failures = new Map();
  const rateLimits = new Map();
  const logList = [];
  const logsById = new Map();

  // SaaS multi-tenant tables in memory
  const usersById = new Map();
  const usersByEmail = new Map();
  const sessionsById = new Map();
  const sessionsByHash = new Map();
  const senderConfigsById = new Map();
  const apiKeysById = new Map();
  const apiKeysByHash = new Map();
  const passwordResetTokensByHash = new Map();
  const auditLogs = [];

  setInterval(() => {
    const t = now();
    for (const [k, r] of otps) {
      if (t > r.expiresAt) otps.delete(k);
    }
    for (const [id, r] of challenges) {
      if (t > r.expiresAt) challenges.delete(id);
    }
    for (const [h, r] of passwordResetTokensByHash) {
      if (r.usedAt || t >= r.expiresAt) passwordResetTokensByHash.delete(h);
    }
    for (const [k, r] of failures) {
      if (t >= r.resetAt) failures.delete(k);
    }
    for (const [k, r] of rateLimits) {
      const cutoff = t - r.windowMs;
      while (r.timestamps.length > 0 && r.timestamps[0] <= cutoff) {
        r.timestamps.shift();
      }
      if (r.timestamps.length === 0) rateLimits.delete(k);
    }
  }, SWEEP_INTERVAL_MS).unref();

  const checkSlidingWindow = (map, key, { windowMs, limit }) => {
    const t = now();
    const cutoff = t - windowMs;
    let record = map.get(key);
    if (!record) {
      record = { timestamps: [], windowMs };
      map.set(key, record);
    } else {
      record.windowMs = windowMs;
      while (record.timestamps.length > 0 && record.timestamps[0] <= cutoff) {
        record.timestamps.shift();
      }
    }
    if (record.timestamps.length >= limit) {
      const oldest = record.timestamps[0];
      return {
        allowed: false,
        used: record.timestamps.length,
        limit,
        retryAfterSec: Math.max(1, Math.ceil((oldest + windowMs - t) / 1000)),
      };
    }
    record.timestamps.push(t);
    return { allowed: true, used: record.timestamps.length, limit };
  };

  return {
    // ---------- OTPs (atomic takeOtp eliminates TOCTOU race) ----------
    async getOtp(key) {
      const record = otps.get(key);
      return record ? { ...record } : null;
    },

    async takeOtp(key) {
      // Synchronous read + delete before any await guarantees single-winner consumption.
      const record = otps.get(key);
      if (!record) return null;
      otps.delete(key);
      return { ...record };
    },

    async setOtp(key, record) {
      otps.set(key, { ...record });
    },

    async deleteOtp(key) {
      otps.delete(key);
    },

    // ---------- Challenge-bound OTPs (atomic check + attempt count + consume) ----------
    async createChallenge(challengeId, record, _ttlMs, { replaceKey } = {}) {
      if (replaceKey) {
        const prevId = activeChallengeByScope.get(replaceKey);
        if (prevId) challenges.delete(prevId);
        activeChallengeByScope.set(replaceKey, challengeId);
      }
      challenges.set(challengeId, { ...record, attempts: Number(record.attempts) || 0 });
    },

    async attemptChallenge(challengeId, { candidateHashHex, maxAttempts = 5, now: nowMs = now() }) {
      // Runs synchronously before returning Promise: strictly atomic across concurrent callers.
      const record = challenges.get(challengeId);
      if (!record) return { status: 'missing' };
      if (nowMs > record.expiresAt) {
        challenges.delete(challengeId);
        return { status: 'expired', record: { ...record } };
      }
      const expected = Buffer.from(record.hashHex, 'hex');
      const actual = Buffer.from(candidateHashHex, 'hex');
      if (expected.length === actual.length && crypto.timingSafeEqual(actual, expected)) {
        challenges.delete(challengeId);
        return { status: 'ok', record: { ...record } };
      }
      record.attempts = (Number(record.attempts) || 0) + 1;
      const snapshot = { ...record };
      if (record.attempts >= maxAttempts) {
        challenges.delete(challengeId);
        return { status: 'exhausted', record: snapshot };
      }
      return { status: 'wrong', record: snapshot };
    },

    // ---------- Failures & Rate Limits ----------
    async getFailure(key) {
      const record = failures.get(key);
      if (!record) return null;
      if (now() >= record.resetAt) {
        failures.delete(key);
        return null;
      }
      return { ...record };
    },

    async recordFailure(key, windowMs) {
      let record = failures.get(key);
      if (!record || now() >= record.resetAt) {
        record = { count: 0, resetAt: now() + windowMs };
        failures.set(key, record);
      }
      record.count += 1;
      return { ...record };
    },

    async clearFailure(key) {
      failures.delete(key);
    },

    async checkRateLimit(bucketKey, opts) {
      return checkSlidingWindow(rateLimits, bucketKey, opts);
    },

    async releaseRateLimit(bucketKey) {
      const record = rateLimits.get(bucketKey);
      if (!record) return;
      const cutoff = now() - record.windowMs;
      while (record.timestamps.length > 0 && record.timestamps[0] <= cutoff) {
        record.timestamps.shift();
      }
      record.timestamps.pop();
      if (record.timestamps.length === 0) rateLimits.delete(bucketKey);
    },

    async checkSendLimit(key, opts) {
      return checkSlidingWindow(rateLimits, `rl:send:${key}`, opts);
    },

    async checkPersonalDailyLimit(senderEmail, opts) {
      return checkSlidingWindow(rateLimits, `rl:gmail:${senderEmail.toLowerCase()}`, opts);
    },

    async checkAuthLimit(key, opts) {
      return checkSlidingWindow(rateLimits, `rl:auth:${key}`, opts);
    },

    // ---------- OTP Logs ----------
    async addLog(entry) {
      const copy = {
        userId: null,
        ...entry,
        events: [...(entry.events || [])],
        tags: [...(entry.tags || [])],
      };
      logList.unshift(copy);
      logsById.set(copy.id, copy);
      while (logList.length > MAX_LOGS) {
        const evicted = logList.pop();
        if (evicted) logsById.delete(evicted.id);
      }
    },

    async getLog(id) {
      const entry = logsById.get(id);
      return entry ? { ...entry, events: [...entry.events], tags: [...entry.tags] } : null;
    },

    async appendLogEvent(id, event, nextStatus) {
      const entry = logsById.get(id);
      if (!entry) return null;
      const updated = applyLogEvent(entry, event, nextStatus);
      logsById.set(id, updated);
      const idx = logList.findIndex((item) => item.id === id);
      if (idx !== -1) logList[idx] = updated;
      return updated;
    },

    async listLogs(query = {}) {
      return filterAndSummarizeLogs(logList, query);
    },

    async getSenderStats(senderEmail, { userId = null } = {}) {
      const res = filterAndSummarizeLogs(logList, { from: senderEmail, userId, limit: 1 });
      const match = res.senders.find((s) => s.email.toLowerCase() === senderEmail.toLowerCase());
      return match || { email: senderEmail, count: 0, sent: 0, opened: 0, verified: 0, failed: 0, locked: 0 };
    },

    async getUserLogStats(userId) {
      const res = filterAndSummarizeLogs(logList, { userId, limit: 1 });
      return {
        count: res.stats.total,
        sent: res.stats.sent,
        opened: res.stats.opened,
        verified: res.stats.verified,
        failed: res.stats.failed,
        locked: res.stats.locked,
      };
    },

    // ---------- SaaS Users ----------
    async createUser(user) {
      const key = user.email.toLowerCase();
      if (usersByEmail.has(key)) {
        const err = new Error('User already exists');
        err.code = 'DUPLICATE_EMAIL';
        throw err;
      }
      const copy = {
        status: 'active',
        suspendedReason: null,
        suspendedAt: null,
        dailyQuota: null,
        tokenVersion: 0,
        ...user,
        email: key,
      };
      usersById.set(copy.id, copy);
      usersByEmail.set(key, copy);
      return { ...copy };
    },

    async getUserByEmail(email) {
      const u = usersByEmail.get(String(email || '').toLowerCase());
      return u ? { ...u } : null;
    },

    async getUserById(id) {
      const u = usersById.get(id);
      return u ? { ...u } : null;
    },

    async markUserEmailVerified(userId, at = now()) {
      const u = usersById.get(userId);
      if (!u) return null;
      u.emailVerified = true;
      u.updatedAt = at;
      return { ...u };
    },

    async updateUserPassword(userId, passwordHash, at = now()) {
      const u = usersById.get(userId);
      if (!u) return null;
      u.passwordHash = passwordHash;
      u.tokenVersion = Number(u.tokenVersion || 0) + 1;
      u.updatedAt = at;
      return { ...u };
    },

    async setUserStatus(userId, { status, reason = null, at = now() }) {
      const u = usersById.get(userId);
      if (!u) return null;
      u.status = status;
      u.suspendedReason = status === 'suspended' ? reason : null;
      u.suspendedAt = status === 'suspended' ? at : null;
      u.updatedAt = at;
      return { ...u };
    },

    async deleteUser(userId) {
      const u = usersById.get(userId);
      if (!u) return false;
      usersById.delete(userId);
      usersByEmail.delete(u.email.toLowerCase());
      for (const [sid, s] of sessionsById.entries()) {
        if (s.userId === userId) {
          sessionsById.delete(sid);
          sessionsByHash.delete(s.refreshTokenHash);
        }
      }
      for (const [cfgId, cfg] of senderConfigsById.entries()) {
        if (cfg.userId === userId) senderConfigsById.delete(cfgId);
      }
      for (const [keyId, k] of apiKeysById.entries()) {
        if (k.userId === userId) {
          apiKeysById.delete(keyId);
          apiKeysByHash.delete(k.keyHash);
        }
      }
      for (const [h, r] of passwordResetTokensByHash.entries()) {
        if (r.userId === userId) passwordResetTokensByHash.delete(h);
      }
      return true;
    },

    // ---------- Password Reset Tokens (hashed, expiring, single-use) ----------
    async createPasswordResetToken(record) {
      const t = record.createdAt || now();
      for (const existing of passwordResetTokensByHash.values()) {
        if (existing.userId === record.userId && !existing.usedAt) {
          existing.usedAt = t;
        }
      }
      const copy = { ...record, usedAt: null, createdAt: t };
      passwordResetTokensByHash.set(copy.tokenHash, copy);
      return { ...copy };
    },

    async consumePasswordResetToken(tokenHash, at = now()) {
      const rec = passwordResetTokensByHash.get(tokenHash);
      if (!rec || rec.usedAt || at >= rec.expiresAt) return null;
      rec.usedAt = at;
      return { ...rec };
    },

    // ---------- SaaS Sessions ----------
    async createSession(session) {
      const copy = { ...session };
      sessionsById.set(copy.id, copy);
      sessionsByHash.set(copy.refreshTokenHash, copy);
      return { ...copy };
    },

    async getSessionByRefreshHash(hash) {
      const s = sessionsByHash.get(hash);
      return s ? { ...s } : null;
    },

    async revokeSession(sessionId, at = now()) {
      const s = sessionsById.get(sessionId);
      if (s && !s.revokedAt) s.revokedAt = at;
    },

    async revokeAllUserSessions(userId, at = now()) {
      for (const s of sessionsById.values()) {
        if (s.userId === userId && !s.revokedAt) s.revokedAt = at;
      }
    },

    // ---------- SaaS Sender Configs ----------
    async upsertSenderConfig(cfg) {
      const emailLower = cfg.email.toLowerCase();
      let existing = null;
      for (const item of senderConfigsById.values()) {
        if (item.userId === cfg.userId && item.email.toLowerCase() === emailLower) {
          existing = item;
          break;
        }
      }
      if (existing) {
        existing.appPasswordEncrypted = cfg.appPasswordEncrypted;
        existing.domain = cfg.domain;
        existing.verifiedAt = cfg.verifiedAt ?? existing.verifiedAt;
        return { ...existing };
      }
      const copy = { ...cfg, email: emailLower };
      senderConfigsById.set(copy.id, copy);
      return { ...copy };
    },

    async listSenderConfigs(userId) {
      return [...senderConfigsById.values()]
        .filter((s) => s.userId === userId)
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .map((s) => ({ ...s }));
    },

    async getSenderConfigByEmail(userId, email) {
      const target = String(email || '').toLowerCase();
      for (const item of senderConfigsById.values()) {
        if (item.userId === userId && item.email.toLowerCase() === target) {
          return { ...item };
        }
      }
      return null;
    },

    async getSenderConfigById(userId, id) {
      const item = senderConfigsById.get(id);
      if (!item || item.userId !== userId) return null;
      return { ...item };
    },

    async markSenderVerified(userId, id, at = now()) {
      const item = senderConfigsById.get(id);
      if (!item || item.userId !== userId) return null;
      item.verifiedAt = at;
      return { ...item };
    },

    async deleteSenderConfig(userId, id) {
      const item = senderConfigsById.get(id);
      if (!item || item.userId !== userId) return false;
      senderConfigsById.delete(id);
      return true;
    },

    // ---------- SaaS API Keys ----------
    async createApiKey(keyRecord) {
      const copy = { ...keyRecord };
      apiKeysById.set(copy.id, copy);
      apiKeysByHash.set(copy.keyHash, copy);
      return { ...copy };
    },

    async listApiKeys(userId) {
      return [...apiKeysById.values()]
        .filter((k) => k.userId === userId)
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .map((k) => ({ ...k }));
    },

    async getApiKeyByHash(keyHash) {
      const k = apiKeysByHash.get(keyHash);
      return k ? { ...k } : null;
    },

    async touchApiKey(id, at = now()) {
      const k = apiKeysById.get(id);
      if (k) k.lastUsedAt = at;
    },

    async deleteApiKey(userId, id) {
      const k = apiKeysById.get(id);
      if (!k || k.userId !== userId) return false;
      apiKeysById.delete(id);
      apiKeysByHash.delete(k.keyHash);
      return true;
    },

    async deleteAllUserApiKeys(userId) {
      let deleted = 0;
      for (const [keyId, k] of apiKeysById.entries()) {
        if (k.userId === userId) {
          apiKeysById.delete(keyId);
          apiKeysByHash.delete(k.keyHash);
          deleted += 1;
        }
      }
      return deleted;
    },

    // ---------- Audit Logs ----------
    async addAuditLog(entry) {
      auditLogs.unshift({ ...entry, createdAt: entry.createdAt || now() });
      if (auditLogs.length > MAX_AUDIT_LOGS) auditLogs.length = MAX_AUDIT_LOGS;
    },

    async listAuditLogs(userId, { limit = 50 } = {}) {
      const rows = userId ? auditLogs.filter((a) => a.userId === userId) : auditLogs;
      return rows.slice(0, limit).map((a) => ({ ...a }));
    },
  };
}

/**
 * Upstash Redis REST store for serverless OTPs, rate limits, locks, and rolling logs.
 * Uses native fetch() — zero extra npm packages needed.
 */
export function createUpstashStore({ url, token, fetchImpl = fetch, now = Date.now }) {
  if (!url || !token) {
    throw new Error('Upstash store requires url and token');
  }
  const baseUrl = url.replace(/\/+$/, '');
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  async function command(args) {
    const res = await fetchImpl(baseUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(10_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) {
      throw new Error(`Upstash Redis error: ${data.error || `HTTP ${res.status}`}`);
    }
    return data.result;
  }

  async function pipeline(commands) {
    const res = await fetchImpl(`${baseUrl}/pipeline`, {
      method: 'POST',
      headers,
      body: JSON.stringify(commands),
      signal: AbortSignal.timeout(10_000),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !Array.isArray(data)) {
      throw new Error(`Upstash Redis pipeline error: HTTP ${res.status}`);
    }
    return data.map((item) => {
      if (item?.error) throw new Error(`Upstash Redis error: ${item.error}`);
      return item?.result;
    });
  }

  // Atomic increment + PEXPIRE + self-healing TTL in a single Redis Lua script.
  const ATOMIC_INCR_EXPIRE_LUA = [
    "local c = redis.call('INCR', KEYS[1])",
    'if c == 1 then',
    "  redis.call('PEXPIRE', KEYS[1], ARGV[1])",
    '  return {c, tonumber(ARGV[1])}',
    'end',
    "local ttl = redis.call('PTTL', KEYS[1])",
    'if ttl < 0 then',
    "  redis.call('PEXPIRE', KEYS[1], ARGV[1])",
    '  ttl = tonumber(ARGV[1])',
    'end',
    'return {c, ttl}',
  ].join('\n');

  // Atomic sliding-window rate limit using a Redis sorted set (ZSET).
  // Prunes expired timestamps, checks cardinality, and records a unique member only when allowed.
  const SLIDING_LIMIT_LUA = [
    '-- otp:sliding_limit',
    'local key = KEYS[1]',
    'local now = tonumber(ARGV[1])',
    'local window = tonumber(ARGV[2])',
    'local limit = tonumber(ARGV[3])',
    'local member = ARGV[4]',
    "redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)",
    "local count = redis.call('ZCARD', key)",
    'if count >= limit then',
    "  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')",
    '  local wait = window',
    '  if oldest and oldest[2] then',
    '    wait = math.max(1, tonumber(oldest[2]) + window - now)',
    '  end',
    '  return {0, count, wait}',
    'end',
    "redis.call('ZADD', key, now, member)",
    "redis.call('PEXPIRE', key, window)",
    'return {1, count + 1, window}',
  ].join('\n');

  // Give back the most recently held sliding-window slot without creating the key or touching TTL.
  const SLIDING_RELEASE_LUA = [
    '-- otp:sliding_release',
    'local key = KEYS[1]',
    "local top = redis.call('ZREVRANGE', key, 0, 0)",
    'if top and top[1] then',
    "  return redis.call('ZREM', key, top[1])",
    'end',
    'return 0',
  ].join('\n');

  // Atomic OTP challenge check, attempt increment, and consumption in one Redis Lua script.
  const ATTEMPT_CHALLENGE_LUA = [
    '-- otp:attempt_challenge',
    "local raw = redis.call('GET', KEYS[1])",
    "if not raw then return {'missing'} end",
    'local rec = cjson.decode(raw)',
    'if tonumber(ARGV[2]) > tonumber(rec.expiresAt) then',
    "  redis.call('DEL', KEYS[1])",
    "  return {'expired', raw}",
    'end',
    'if rec.hashHex == ARGV[1] then',
    "  redis.call('DEL', KEYS[1])",
    "  return {'ok', raw}",
    'end',
    'rec.attempts = (tonumber(rec.attempts) or 0) + 1',
    'local updated = cjson.encode(rec)',
    'if rec.attempts >= tonumber(ARGV[3]) then',
    "  redis.call('DEL', KEYS[1])",
    "  return {'exhausted', updated}",
    'end',
    "local ttl = redis.call('PTTL', KEYS[1])",
    'if ttl <= 0 then',
    "  redis.call('DEL', KEYS[1])",
    "  return {'expired', raw}",
    'end',
    "redis.call('SET', KEYS[1], updated, 'PX', ttl)",
    "return {'wrong', updated}",
  ].join('\n');

  async function atomicIncrWithExpiry(redisKey, windowMs) {
    const res = await command(['EVAL', ATOMIC_INCR_EXPIRE_LUA, '1', redisKey, String(windowMs)]);
    const count = Number(Array.isArray(res) ? res[0] : res);
    const pttl = Number(Array.isArray(res) ? res[1] : windowMs);
    return { count, pttl: pttl > 0 ? pttl : windowMs };
  }

  let slidingSeq = 0;

  async function checkRedisLimit(redisKey, { windowMs, limit }) {
    const nowMs = now();
    slidingSeq = (slidingSeq + 1) % 1_000_000;
    const member = `${nowMs}:${slidingSeq}:${crypto.randomBytes(6).toString('hex')}`;
    const res = await command([
      'EVAL',
      SLIDING_LIMIT_LUA,
      '1',
      `sw:${redisKey}`,
      String(nowMs),
      String(windowMs),
      String(limit),
      member,
    ]);
    const allowed = Number(Array.isArray(res) ? res[0] : 0) === 1;
    const used = Number(Array.isArray(res) ? res[1] : 0);
    const waitMs = Number(Array.isArray(res) ? res[2] : windowMs);
    if (allowed) return { allowed: true, used, limit };
    return {
      allowed: false,
      used,
      limit,
      retryAfterSec: Math.max(1, Math.ceil(Math.max(1, waitMs) / 1000)),
    };
  }

  const memFallback = createMemoryStore({ now });

  return {
    ...memFallback,

    async getOtp(key) {
      const raw = await command(['GET', `otp:${key}`]);
      if (!raw) return null;
      return JSON.parse(raw);
    },

    async takeOtp(key) {
      // Atomic GETDEL eliminates verify TOCTOU race across serverless instances.
      const raw = await command(['GETDEL', `otp:${key}`]);
      if (!raw) return null;
      return JSON.parse(raw);
    },

    async setOtp(key, record, ttlMs) {
      const px = Math.max(1, Math.ceil(ttlMs));
      await command(['SET', `otp:${key}`, JSON.stringify(record), 'PX', String(px)]);
    },

    async deleteOtp(key) {
      await command(['DEL', `otp:${key}`]);
    },

    async createChallenge(challengeId, record, ttlMs, { replaceKey } = {}) {
      const px = Math.max(1, Math.ceil(ttlMs));
      const cmds = [];
      if (replaceKey) {
        const prevId = await command(['GET', `otp:active:${replaceKey}`]);
        if (prevId) cmds.push(['DEL', `otp:chal:${prevId}`]);
        cmds.push(['SET', `otp:active:${replaceKey}`, challengeId, 'PX', String(px)]);
      }
      cmds.push([
        'SET',
        `otp:chal:${challengeId}`,
        JSON.stringify({ ...record, attempts: Number(record.attempts) || 0 }),
        'PX',
        String(px),
      ]);
      await pipeline(cmds);
    },

    async attemptChallenge(challengeId, { candidateHashHex, maxAttempts = 5, now: nowMs = now() }) {
      const res = await command([
        'EVAL',
        ATTEMPT_CHALLENGE_LUA,
        '1',
        `otp:chal:${challengeId}`,
        candidateHashHex,
        String(nowMs),
        String(maxAttempts),
      ]);
      const status = Array.isArray(res) ? res[0] : 'missing';
      const raw = Array.isArray(res) ? res[1] : null;
      let record = null;
      if (raw) {
        try {
          record = JSON.parse(raw);
        } catch {
          record = null;
        }
      }
      return record ? { status, record } : { status };
    },

    async getFailure(key) {
      const redisKey = `fail:${key}`;
      const [raw, pttl] = await pipeline([
        ['GET', redisKey],
        ['PTTL', redisKey],
      ]);
      if (raw === null || raw === undefined) return null;
      const ttl = Number(pttl);
      if (ttl <= 0) return null;
      return { count: Number(raw), resetAt: now() + ttl };
    },

    async recordFailure(key, windowMs) {
      const { count, pttl } = await atomicIncrWithExpiry(`fail:${key}`, windowMs);
      return { count, resetAt: now() + pttl };
    },

    async clearFailure(key) {
      await command(['DEL', `fail:${key}`]);
    },

    async checkRateLimit(bucketKey, opts) {
      return checkRedisLimit(bucketKey, opts);
    },

    async releaseRateLimit(bucketKey) {
      await command(['EVAL', SLIDING_RELEASE_LUA, '1', `sw:${bucketKey}`]);
    },

    async checkSendLimit(key, opts) {
      return checkRedisLimit(`rl:send:${key}`, opts);
    },

    async checkPersonalDailyLimit(senderEmail, opts) {
      return checkRedisLimit(`rl:gmail:${senderEmail.toLowerCase()}`, opts);
    },

    async checkAuthLimit(key, opts) {
      return checkRedisLimit(`rl:auth:${key}`, opts);
    },

    async addLog(entry) {
      await pipeline([
        ['SET', `log:item:${entry.id}`, JSON.stringify(entry), 'PX', String(LOG_TTL_MS)],
        ['LPUSH', 'log:ids', entry.id],
        ['LTRIM', 'log:ids', '0', String(MAX_LOGS - 1)],
      ]);
    },

    async getLog(id) {
      const raw = await command(['GET', `log:item:${id}`]);
      if (!raw) return null;
      return JSON.parse(raw);
    },

    async appendLogEvent(id, event, nextStatus) {
      const raw = await command(['GET', `log:item:${id}`]);
      if (!raw) return null;
      const entry = JSON.parse(raw);
      const updated = applyLogEvent(entry, event, nextStatus);
      await command(['SET', `log:item:${id}`, JSON.stringify(updated), 'PX', String(LOG_TTL_MS)]);
      return updated;
    },

    async listLogs(query = {}) {
      const ids = await command(['LRANGE', 'log:ids', '0', String(MAX_LOGS - 1)]);
      if (!Array.isArray(ids) || ids.length === 0) {
        return filterAndSummarizeLogs([], query);
      }
      const keys = ids.map((id) => `log:item:${id}`);
      const raws = await command(['MGET', ...keys]);
      const entries = (Array.isArray(raws) ? raws : [])
        .filter(Boolean)
        .map((r) => {
          try {
            return JSON.parse(r);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
      return filterAndSummarizeLogs(entries, query);
    },

    async getSenderStats(senderEmail, { userId = null } = {}) {
      const res = await this.listLogs({ from: senderEmail, userId, limit: 1 });
      const match = res.senders.find((s) => s.email.toLowerCase() === senderEmail.toLowerCase());
      return match || { email: senderEmail, count: 0, sent: 0, opened: 0, verified: 0, failed: 0, locked: 0 };
    },

    async getUserLogStats(userId) {
      const res = await this.listLogs({ userId, limit: 1 });
      return {
        count: res.stats.total,
        sent: res.stats.sent,
        opened: res.stats.opened,
        verified: res.stats.verified,
        failed: res.stats.failed,
        locked: res.stats.locked,
      };
    },
  };
}

function decodeCaCert(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes('-----BEGIN CERTIFICATE-----')) {
    return trimmed.replace(/\\n/g, '\n');
  }
  try {
    const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
    if (decoded.includes('-----BEGIN CERTIFICATE-----')) return decoded;
  } catch {
    // Fall through
  }
  return trimmed;
}

export function buildPoolConfig(connectionString, env = process.env) {
  const cfg = {
    connectionString,
    max: 5,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
  };
  try {
    const parsed = new URL(connectionString);
    const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    const sslMode = parsed.searchParams.get('sslmode');
    if (!isLocal && sslMode !== 'disable') {
      parsed.searchParams.delete('sslmode');
      cfg.connectionString = parsed.toString();
      const insecure = env?.DATABASE_SSL_INSECURE === 'true';
      const ca = decodeCaCert(env?.DATABASE_CA_CERT);
      cfg.ssl = {
        rejectUnauthorized: !insecure,
        ...(ca ? { ca } : {}),
      };
    }
  } catch {
    // Keep raw connectionString as provided
  }
  return cfg;
}

/**
 * PostgreSQL adapter for SaaS track (users, sessions, sender_configs, api_keys,
 * audit_logs, and durable otp_logs). Compatible with Vercel Postgres / Neon / Supabase.
 */
export function createPostgresStore({ connectionString, pool: providedPool, env = process.env, now = Date.now }) {
  const pool = providedPool || new pg.Pool(buildPoolConfig(connectionString, env));

  const mapUser = (r) =>
    r
      ? {
          id: r.id,
          email: r.email,
          passwordHash: r.password_hash,
          emailVerified: Boolean(r.email_verified),
          status: r.status || 'active',
          suspendedReason: r.suspended_reason || null,
          suspendedAt: r.suspended_at ? new Date(r.suspended_at).getTime() : null,
          dailyQuota: r.daily_quota ?? null,
          tokenVersion: Number(r.token_version || 0),
          createdAt: new Date(r.created_at).getTime(),
          updatedAt: new Date(r.updated_at).getTime(),
        }
      : null;

  const mapSession = (r) =>
    r
      ? {
          id: r.id,
          userId: r.user_id,
          refreshTokenHash: r.refresh_token_hash,
          expiresAt: new Date(r.expires_at).getTime(),
          revokedAt: r.revoked_at ? new Date(r.revoked_at).getTime() : null,
          createdAt: new Date(r.created_at).getTime(),
        }
      : null;

  const mapSender = (r) =>
    r
      ? {
          id: r.id,
          userId: r.user_id,
          email: r.email,
          appPasswordEncrypted: r.app_password_encrypted,
          domain: r.domain,
          verifiedAt: r.verified_at ? new Date(r.verified_at).getTime() : null,
          createdAt: new Date(r.created_at).getTime(),
        }
      : null;

  const mapApiKey = (r) =>
    r
      ? {
          id: r.id,
          userId: r.user_id,
          keyHash: r.key_hash,
          keyPrefix: r.key_prefix,
          name: r.name,
          lastUsedAt: r.last_used_at ? new Date(r.last_used_at).getTime() : null,
          expiresAt: r.expires_at ? new Date(r.expires_at).getTime() : null,
          createdAt: new Date(r.created_at).getTime(),
        }
      : null;

  const mapLog = (r) =>
    r
      ? {
          id: r.id,
          userId: r.user_id || null,
          from: r.smtp_user,
          to: r.recipient,
          subject: r.subject,
          appName: r.app_name,
          templateId: r.template_id,
          status: r.status,
          tags: Array.isArray(r.tags) ? r.tags : [],
          events: Array.isArray(r.events) ? r.events : [],
          htmlPreview: r.html_preview || '',
          error: r.error || undefined,
          createdAt: new Date(r.created_at).getTime(),
        }
      : null;

  return {
    pool,

    async close() {
      await pool.end();
    },

    // ---------- Users ----------
    async createUser(user) {
      try {
        const { rows } = await pool.query(
          `INSERT INTO users (id, email, password_hash, email_verified, created_at, updated_at)
           VALUES ($1, $2, $3, $4, to_timestamp($5 / 1000.0), to_timestamp($6 / 1000.0))
           RETURNING *`,
          [
            user.id,
            user.email.toLowerCase(),
            user.passwordHash,
            Boolean(user.emailVerified),
            user.createdAt || now(),
            user.updatedAt || now(),
          ],
        );
        return mapUser(rows[0]);
      } catch (err) {
        if (err.code === '23505') {
          const dup = new Error('User already exists');
          dup.code = 'DUPLICATE_EMAIL';
          throw dup;
        }
        throw err;
      }
    },

    async getUserByEmail(email) {
      const { rows } = await pool.query('SELECT * FROM users WHERE email = $1 LIMIT 1', [
        String(email || '').toLowerCase(),
      ]);
      return mapUser(rows[0]);
    },

    async getUserById(id) {
      const { rows } = await pool.query('SELECT * FROM users WHERE id = $1 LIMIT 1', [id]);
      return mapUser(rows[0]);
    },

    async markUserEmailVerified(userId, at = now()) {
      const { rows } = await pool.query(
        `UPDATE users SET email_verified = TRUE, updated_at = to_timestamp($2 / 1000.0)
         WHERE id = $1 RETURNING *`,
        [userId, at],
      );
      return mapUser(rows[0]);
    },

    async updateUserPassword(userId, passwordHash, at = now()) {
      const { rows } = await pool.query(
        `UPDATE users
         SET password_hash = $2,
             token_version = COALESCE(token_version, 0) + 1,
             updated_at = to_timestamp($3 / 1000.0)
         WHERE id = $1 RETURNING *`,
        [userId, passwordHash, at],
      );
      return mapUser(rows[0]);
    },

    async setUserStatus(userId, { status, reason = null, at = now() }) {
      const { rows } = await pool.query(
        `UPDATE users
         SET status = $2,
             suspended_reason = $3,
             suspended_at = CASE WHEN $2 = 'suspended' THEN to_timestamp($4 / 1000.0) ELSE NULL END,
             updated_at = to_timestamp($4 / 1000.0)
         WHERE id = $1 RETURNING *`,
        [userId, status, status === 'suspended' ? reason : null, at],
      );
      return mapUser(rows[0]);
    },

    async deleteUser(userId) {
      const res = await pool.query('DELETE FROM users WHERE id = $1', [userId]);
      return res.rowCount > 0;
    },

    // ---------- Password Reset Tokens ----------
    async createPasswordResetToken(record) {
      const createdAt = record.createdAt || now();
      await pool.query(
        `UPDATE password_reset_tokens SET used_at = to_timestamp($2 / 1000.0)
         WHERE user_id = $1 AND used_at IS NULL`,
        [record.userId, createdAt],
      );
      const { rows } = await pool.query(
        `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, used_at, created_at)
         VALUES ($1, $2, $3, to_timestamp($4 / 1000.0), NULL, to_timestamp($5 / 1000.0))
         RETURNING *`,
        [record.id, record.userId, record.tokenHash, record.expiresAt, createdAt],
      );
      const r = rows[0];
      return {
        id: r.id,
        userId: r.user_id,
        tokenHash: r.token_hash,
        expiresAt: new Date(r.expires_at).getTime(),
        usedAt: r.used_at ? new Date(r.used_at).getTime() : null,
        createdAt: new Date(r.created_at).getTime(),
      };
    },

    async consumePasswordResetToken(tokenHash, at = now()) {
      const { rows } = await pool.query(
        `UPDATE password_reset_tokens
         SET used_at = to_timestamp($2 / 1000.0)
         WHERE token_hash = $1 AND used_at IS NULL AND expires_at > to_timestamp($2 / 1000.0)
         RETURNING *`,
        [tokenHash, at],
      );
      const r = rows[0];
      if (!r) return null;
      return {
        id: r.id,
        userId: r.user_id,
        tokenHash: r.token_hash,
        expiresAt: new Date(r.expires_at).getTime(),
        usedAt: r.used_at ? new Date(r.used_at).getTime() : null,
        createdAt: new Date(r.created_at).getTime(),
      };
    },

    // ---------- Sessions ----------
    async createSession(session) {
      const { rows } = await pool.query(
        `INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at, revoked_at, created_at)
         VALUES ($1, $2, $3, to_timestamp($4 / 1000.0), NULL, to_timestamp($5 / 1000.0))
         RETURNING *`,
        [
          session.id,
          session.userId,
          session.refreshTokenHash,
          session.expiresAt,
          session.createdAt || now(),
        ],
      );
      return mapSession(rows[0]);
    },

    async getSessionByRefreshHash(hash) {
      const { rows } = await pool.query(
        'SELECT * FROM sessions WHERE refresh_token_hash = $1 LIMIT 1',
        [hash],
      );
      return mapSession(rows[0]);
    },

    async revokeSession(sessionId, at = now()) {
      await pool.query(
        'UPDATE sessions SET revoked_at = to_timestamp($2 / 1000.0) WHERE id = $1 AND revoked_at IS NULL',
        [sessionId, at],
      );
    },

    async revokeAllUserSessions(userId, at = now()) {
      await pool.query(
        'UPDATE sessions SET revoked_at = to_timestamp($2 / 1000.0) WHERE user_id = $1 AND revoked_at IS NULL',
        [userId, at],
      );
    },

    // ---------- Sender Configs ----------
    async upsertSenderConfig(cfg) {
      const { rows } = await pool.query(
        `INSERT INTO sender_configs (id, user_id, email, app_password_encrypted, domain, verified_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7 / 1000.0))
         ON CONFLICT (user_id, email) DO UPDATE SET
           app_password_encrypted = EXCLUDED.app_password_encrypted,
           domain = EXCLUDED.domain,
           verified_at = COALESCE(EXCLUDED.verified_at, sender_configs.verified_at)
         RETURNING *`,
        [
          cfg.id,
          cfg.userId,
          cfg.email.toLowerCase(),
          cfg.appPasswordEncrypted,
          cfg.domain,
          cfg.verifiedAt ? new Date(cfg.verifiedAt) : null,
          cfg.createdAt || now(),
        ],
      );
      return mapSender(rows[0]);
    },

    async listSenderConfigs(userId) {
      const { rows } = await pool.query(
        'SELECT * FROM sender_configs WHERE user_id = $1 ORDER BY created_at DESC',
        [userId],
      );
      return rows.map(mapSender);
    },

    async getSenderConfigByEmail(userId, email) {
      const { rows } = await pool.query(
        'SELECT * FROM sender_configs WHERE user_id = $1 AND email = $2 LIMIT 1',
        [userId, String(email || '').toLowerCase()],
      );
      return mapSender(rows[0]);
    },

    async getSenderConfigById(userId, id) {
      const { rows } = await pool.query(
        'SELECT * FROM sender_configs WHERE id = $1 AND user_id = $2 LIMIT 1',
        [id, userId],
      );
      return mapSender(rows[0]);
    },

    async markSenderVerified(userId, id, at = now()) {
      const { rows } = await pool.query(
        'UPDATE sender_configs SET verified_at = to_timestamp($3 / 1000.0) WHERE id = $1 AND user_id = $2 RETURNING *',
        [id, userId, at],
      );
      return mapSender(rows[0]);
    },

    async deleteSenderConfig(userId, id) {
      const res = await pool.query('DELETE FROM sender_configs WHERE id = $1 AND user_id = $2', [
        id,
        userId,
      ]);
      return res.rowCount > 0;
    },

    // ---------- API Keys ----------
    async createApiKey(keyRecord) {
      const { rows } = await pool.query(
        `INSERT INTO api_keys (id, user_id, key_hash, key_prefix, name, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7 / 1000.0))
         RETURNING *`,
        [
          keyRecord.id,
          keyRecord.userId,
          keyRecord.keyHash,
          keyRecord.keyPrefix,
          keyRecord.name,
          keyRecord.expiresAt ? new Date(keyRecord.expiresAt) : null,
          keyRecord.createdAt || now(),
        ],
      );
      return mapApiKey(rows[0]);
    },

    async listApiKeys(userId) {
      const { rows } = await pool.query(
        'SELECT * FROM api_keys WHERE user_id = $1 ORDER BY created_at DESC',
        [userId],
      );
      return rows.map(mapApiKey);
    },

    async getApiKeyByHash(keyHash) {
      const { rows } = await pool.query('SELECT * FROM api_keys WHERE key_hash = $1 LIMIT 1', [
        keyHash,
      ]);
      return mapApiKey(rows[0]);
    },

    async touchApiKey(id, at = now()) {
      await pool.query('UPDATE api_keys SET last_used_at = to_timestamp($2 / 1000.0) WHERE id = $1', [
        id,
        at,
      ]);
    },

    async deleteApiKey(userId, id) {
      const res = await pool.query('DELETE FROM api_keys WHERE id = $1 AND user_id = $2', [
        id,
        userId,
      ]);
      return res.rowCount > 0;
    },

    async deleteAllUserApiKeys(userId) {
      const res = await pool.query('DELETE FROM api_keys WHERE user_id = $1', [userId]);
      return res.rowCount || 0;
    },

    // ---------- Durable OTP Logs ----------
    async addLog(entry) {
      await pool.query(
        `INSERT INTO otp_logs (id, user_id, smtp_user, recipient, subject, app_name, template_id, status, tags, events, html_preview, error, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, to_timestamp($13 / 1000.0))`,
        [
          entry.id,
          entry.userId || null,
          entry.from,
          entry.to,
          entry.subject,
          entry.appName || 'OTP Service',
          entry.templateId || 'minimal-light',
          entry.status,
          JSON.stringify(entry.tags || []),
          JSON.stringify(entry.events || []),
          entry.htmlPreview || '',
          entry.error || null,
          entry.createdAt || now(),
        ],
      );
    },

    async getLog(id) {
      const { rows } = await pool.query('SELECT * FROM otp_logs WHERE id = $1 LIMIT 1', [id]);
      return mapLog(rows[0]);
    },

    async appendLogEvent(id, event, nextStatus) {
      const existing = await this.getLog(id);
      if (!existing) return null;
      const updated = applyLogEvent(existing, event, nextStatus);
      await pool.query('UPDATE otp_logs SET status = $2, events = $3::jsonb WHERE id = $1', [
        id,
        updated.status,
        JSON.stringify(updated.events),
      ]);
      return updated;
    },

    async listLogs(query = {}) {
      const { userId = null } = query;
      const { rows } = userId
        ? await pool.query(
            'SELECT * FROM otp_logs WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2',
            [userId, MAX_LOGS],
          )
        : await pool.query('SELECT * FROM otp_logs ORDER BY created_at DESC LIMIT $1', [MAX_LOGS]);
      return filterAndSummarizeLogs(rows.map(mapLog), query);
    },

    async getSenderStats(senderEmail, { userId = null } = {}) {
      const res = await this.listLogs({ from: senderEmail, userId, limit: 1 });
      const match = res.senders.find((s) => s.email.toLowerCase() === senderEmail.toLowerCase());
      return match || { email: senderEmail, count: 0, sent: 0, opened: 0, verified: 0, failed: 0, locked: 0 };
    },

    async getUserLogStats(userId) {
      const res = await this.listLogs({ userId, limit: 1 });
      return {
        count: res.stats.total,
        sent: res.stats.sent,
        opened: res.stats.opened,
        verified: res.stats.verified,
        failed: res.stats.failed,
        locked: res.stats.locked,
      };
    },

    // ---------- Audit Logs ----------
    async addAuditLog(entry) {
      await pool.query(
        `INSERT INTO audit_logs (id, user_id, action, ip, metadata, created_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, to_timestamp($6 / 1000.0))`,
        [
          entry.id,
          entry.userId || null,
          entry.action,
          entry.ip || null,
          JSON.stringify(entry.metadata || {}),
          entry.createdAt || now(),
        ],
      );
    },

    async listAuditLogs(userId, { limit = 50 } = {}) {
      const { rows } = userId
        ? await pool.query(
            'SELECT * FROM audit_logs WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2',
            [userId, limit],
          )
        : await pool.query('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT $1', [limit]);
      return rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        action: r.action,
        ip: r.ip,
        metadata: r.metadata || {},
        createdAt: new Date(r.created_at).getTime(),
      }));
    },
  };
}

/**
 * Combines a fast KV store (Upstash Redis / Memory for OTPs & rate limits) with
 * a durable SQL store (PostgreSQL for SaaS users, sessions, keys, senders & logs).
 */
export function createCompositeStore({ kvStore, sqlStore }) {
  return {
    ...kvStore,
    createUser: sqlStore.createUser.bind(sqlStore),
    getUserByEmail: sqlStore.getUserByEmail.bind(sqlStore),
    getUserById: sqlStore.getUserById.bind(sqlStore),
    markUserEmailVerified: sqlStore.markUserEmailVerified.bind(sqlStore),
    updateUserPassword: sqlStore.updateUserPassword.bind(sqlStore),
    setUserStatus: sqlStore.setUserStatus.bind(sqlStore),
    deleteUser: sqlStore.deleteUser.bind(sqlStore),
    createPasswordResetToken: sqlStore.createPasswordResetToken.bind(sqlStore),
    consumePasswordResetToken: sqlStore.consumePasswordResetToken.bind(sqlStore),
    createSession: sqlStore.createSession.bind(sqlStore),
    getSessionByRefreshHash: sqlStore.getSessionByRefreshHash.bind(sqlStore),
    revokeSession: sqlStore.revokeSession.bind(sqlStore),
    revokeAllUserSessions: sqlStore.revokeAllUserSessions.bind(sqlStore),
    upsertSenderConfig: sqlStore.upsertSenderConfig.bind(sqlStore),
    listSenderConfigs: sqlStore.listSenderConfigs.bind(sqlStore),
    getSenderConfigByEmail: sqlStore.getSenderConfigByEmail.bind(sqlStore),
    getSenderConfigById: sqlStore.getSenderConfigById.bind(sqlStore),
    markSenderVerified: sqlStore.markSenderVerified.bind(sqlStore),
    deleteSenderConfig: sqlStore.deleteSenderConfig.bind(sqlStore),
    createApiKey: sqlStore.createApiKey.bind(sqlStore),
    listApiKeys: sqlStore.listApiKeys.bind(sqlStore),
    getApiKeyByHash: sqlStore.getApiKeyByHash.bind(sqlStore),
    touchApiKey: sqlStore.touchApiKey.bind(sqlStore),
    deleteApiKey: sqlStore.deleteApiKey.bind(sqlStore),
    deleteAllUserApiKeys: sqlStore.deleteAllUserApiKeys.bind(sqlStore),
    addLog: sqlStore.addLog.bind(sqlStore),
    getLog: sqlStore.getLog.bind(sqlStore),
    appendLogEvent: sqlStore.appendLogEvent.bind(sqlStore),
    listLogs: sqlStore.listLogs.bind(sqlStore),
    getSenderStats: sqlStore.getSenderStats.bind(sqlStore),
    getUserLogStats: sqlStore.getUserLogStats.bind(sqlStore),
    addAuditLog: sqlStore.addAuditLog.bind(sqlStore),
    listAuditLogs: sqlStore.listAuditLogs.bind(sqlStore),
  };
}

/**
 * Picks the right persistence backend based on environment variables:
 * - UPSTASH_* + DATABASE_URL -> composite (Upstash Redis + Postgres)
 * - DATABASE_URL only        -> composite (Memory KV + Postgres)
 * - UPSTASH_* only           -> Upstash Redis REST
 * - Neither                  -> Memory store
 */
export function createStoreFromEnv(env = process.env) {
  const hasUpstash = Boolean(env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN);
  const postgresUrl = env.DATABASE_URL || env.POSTGRES_URL || env.POSTGRES_PRISMA_URL || '';
  const hasPostgres = Boolean(postgresUrl);

  const kvStore = hasUpstash
    ? createUpstashStore({
        url: env.UPSTASH_REDIS_REST_URL,
        token: env.UPSTASH_REDIS_REST_TOKEN,
      })
    : createMemoryStore();

  if (hasPostgres) {
    const sqlStore = createPostgresStore({ connectionString: postgresUrl, env });
    return {
      kind: hasUpstash ? 'upstash+postgres' : 'memory+postgres',
      store: createCompositeStore({ kvStore, sqlStore }),
    };
  }

  return {
    kind: hasUpstash ? 'upstash' : 'memory',
    store: kvStore,
  };
}
