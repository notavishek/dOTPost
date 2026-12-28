import crypto from 'node:crypto';
import { Algorithm, hash as argon2Hash, verify as argon2Verify } from '@node-rs/argon2';

export const ACCESS_TOKEN_TTL_SEC = 15 * 60; // 15 minutes
export const REFRESH_TOKEN_TTL_SEC = 14 * 24 * 60 * 60; // 14 days
export const ACCESS_COOKIE_NAME = 'otp_access';
export const REFRESH_COOKIE_NAME = 'otp_refresh';
export const API_KEY_PREFIX = 'otp_live_';

// OWASP-aligned Argon2id parameters (fast enough for serverless, memory-hard against GPU attacks).
const ARGON2_OPTIONS = {
  algorithm: Algorithm.Argon2id,
  memoryCost: 19456, // 19 MiB
  timeCost: 2,
  parallelism: 1,
};

const PASSWORD_MIN_LENGTH = 10;
const PASSWORD_MAX_LENGTH = 128;

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function sha256Buf(value) {
  return crypto.createHash('sha256').update(value).digest();
}

export function validatePasswordStrength(password) {
  if (typeof password !== 'string') return 'Password is required';
  if (password.length < PASSWORD_MIN_LENGTH) {
    return `Password must be at least ${PASSWORD_MIN_LENGTH} characters`;
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    return `Password must be at most ${PASSWORD_MAX_LENGTH} characters`;
  }
  if (!/[A-Z]/.test(password)) return 'Password must include an uppercase letter (A–Z)';
  if (!/[a-z]/.test(password)) return 'Password must include a lowercase letter (a–z)';
  if (!/[0-9]/.test(password)) return 'Password must include a number (0–9)';
  if (!/[^A-Za-z0-9]/.test(password)) return 'Password must include a symbol (!@#$…)';
  return null;
}

export async function hashPassword(password) {
  return argon2Hash(password, ARGON2_OPTIONS);
}

export async function verifyPassword(passwordHash, password) {
  if (!passwordHash || typeof password !== 'string') return false;
  try {
    return await argon2Verify(passwordHash, password);
  } catch {
    return false;
  }
}

// ---------- Compact HS256 JWT (zero external JWT dependencies, immune to alg:none) ----------
const JWT_HEADER_B64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');

function signJwt(payload, secretBuf) {
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const data = `${JWT_HEADER_B64}.${payloadB64}`;
  const sig = crypto.createHmac('sha256', secretBuf).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifyJwt(token, secretBuf, nowMs) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;
  if (headerB64 !== JWT_HEADER_B64) return null;
  const expected = crypto
    .createHmac('sha256', secretBuf)
    .update(`${headerB64}.${payloadB64}`)
    .digest('base64url');
  const a = Buffer.from(sigB64);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    const nowSec = Math.floor(nowMs / 1000);
    if (typeof payload.exp !== 'number' || nowSec >= payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

export function signAccessToken(user, secretBuf, now = Date.now) {
  const iat = Math.floor(now() / 1000);
  return signJwt(
    {
      sub: user.id,
      email: user.email,
      ver: Boolean(user.emailVerified),
      tv: Number(user.tokenVersion || 0),
      typ: 'access',
      iat,
      exp: iat + ACCESS_TOKEN_TTL_SEC,
    },
    secretBuf,
  );
}

export function verifyAccessToken(token, secretBuf, now = Date.now) {
  const payload = verifyJwt(token, secretBuf, now());
  if (!payload || payload.typ !== 'access' || typeof payload.sub !== 'string') return null;
  return {
    id: payload.sub,
    email: payload.email,
    emailVerified: Boolean(payload.ver),
    tokenVersion: typeof payload.tv === 'number' ? payload.tv : 0,
  };
}

export function generateRefreshToken() {
  return crypto.randomBytes(32).toString('base64url');
}

export function generateApiKey() {
  return `${API_KEY_PREFIX}${crypto.randomBytes(24).toString('hex')}`;
}

// ---------- Authenticated Encryption (AES-256-GCM) for stored sender app passwords ----------
export function encryptSecret(plaintext, secretBuf) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', secretBuf, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

export function decryptSecret(encoded, secretBuf) {
  if (typeof encoded !== 'string' || !encoded.startsWith('v1:')) {
    throw new Error('Unsupported encrypted secret format');
  }
  const [, ivB64, tagB64, dataB64] = encoded.split(':');
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    secretBuf,
    Buffer.from(ivB64, 'base64url'),
  );
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64url')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

// ---------- Cookie Helpers ----------
export function readCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

export function buildAuthCookies(req, { accessToken, refreshToken }) {
  const secure = req.secure || req.get('x-forwarded-proto') === 'https' ? '; Secure' : '';
  return [
    `${ACCESS_COOKIE_NAME}=${encodeURIComponent(accessToken)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${ACCESS_TOKEN_TTL_SEC}${secure}`,
    `${REFRESH_COOKIE_NAME}=${encodeURIComponent(refreshToken)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${REFRESH_TOKEN_TTL_SEC}${secure}`,
  ];
}

export function clearAuthCookies(req) {
  const secure = req.secure || req.get('x-forwarded-proto') === 'https' ? '; Secure' : '';
  return [
    `${ACCESS_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`,
    `${REFRESH_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`,
  ];
}

// ---------- Auth Service (Sessions + Rotation + Middleware) ----------
export function createAuthService({ store, jwtSecret, encryptionKey, now = Date.now }) {
  const secretBuf = sha256Buf(jwtSecret);
  const encKeyBuf = sha256Buf(encryptionKey || `enc:${jwtSecret}`);

  async function createSession(user) {
    const refreshToken = generateRefreshToken();
    const refreshTokenHash = sha256Hex(refreshToken);
    const expiresAt = now() + REFRESH_TOKEN_TTL_SEC * 1000;
    const session = await store.createSession({
      id: crypto.randomUUID(),
      userId: user.id,
      refreshTokenHash,
      expiresAt,
      revokedAt: null,
      createdAt: now(),
    });
    const accessToken = signAccessToken(user, secretBuf, now);
    return { session, accessToken, refreshToken };
  }

  async function rotateRefreshToken(rawRefreshToken) {
    if (!rawRefreshToken || typeof rawRefreshToken !== 'string') return null;
    const tokenHash = sha256Hex(rawRefreshToken);
    const session = await store.getSessionByRefreshHash(tokenHash);
    if (!session) return null;

    // Replay detection: a revoked refresh token being reused signals theft — revoke all user sessions.
    if (session.revokedAt) {
      await store.revokeAllUserSessions(session.userId, now());
      return null;
    }
    if (now() >= session.expiresAt) {
      await store.revokeSession(session.id, now());
      return null;
    }

    const user = await store.getUserById(session.userId);
    if (!user) return null;

    // One-time use: revoke old session before issuing replacement.
    await store.revokeSession(session.id, now());
    const next = await createSession(user);
    return { user, ...next };
  }

  async function revokeRefreshToken(rawRefreshToken) {
    if (!rawRefreshToken || typeof rawRefreshToken !== 'string') return null;
    const session = await store.getSessionByRefreshHash(sha256Hex(rawRefreshToken));
    if (!session) return null;
    await store.revokeSession(session.id, now());
    return session;
  }

  const toAuthUser = (user) => ({
    id: user.id,
    email: user.email,
    emailVerified: Boolean(user.emailVerified),
    status: user.status || 'active',
    dailyQuota: user.dailyQuota ?? null,
    createdAt: user.createdAt || now(),
  });

  async function resolveRequestAuth(req) {
    // 1. Check X-API-Key header or Authorization: Bearer otp_live_...
    const headerApiKey = (req.get('x-api-key') || '').trim();
    const authHeader = (req.get('authorization') || '').trim();
    const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';

    const rawApiKey = headerApiKey || (bearer.startsWith(API_KEY_PREFIX) ? bearer : '');
    if (rawApiKey && rawApiKey.startsWith(API_KEY_PREFIX)) {
      const apiKey = await store.getApiKeyByHash(sha256Hex(rawApiKey));
      if (!apiKey) return { invalid: true };
      if (apiKey.expiresAt && now() >= apiKey.expiresAt) return { invalid: true };
      const user = await store.getUserById(apiKey.userId);
      if (!user) return { invalid: true };
      if (user.status === 'suspended') {
        return { suspended: true, reason: user.suspendedReason || null };
      }
      await store.touchApiKey(apiKey.id, now()).catch(() => {});
      return {
        user: toAuthUser(user),
        via: 'api_key',
        apiKeyId: apiKey.id,
      };
    }

    // 2. Check Bearer JWT or HttpOnly access cookie
    const token = bearer || readCookie(req, ACCESS_COOKIE_NAME);
    if (!token) return { user: null };
    const decoded = verifyAccessToken(token, secretBuf, now);
    if (!decoded) return { invalid: true };
    const user = await store.getUserById(decoded.id);
    if (!user) return { invalid: true };
    if (decoded.tokenVersion !== Number(user.tokenVersion || 0)) return { invalid: true };
    if (user.status === 'suspended') {
      return { suspended: true, reason: user.suspendedReason || null };
    }
    return {
      user: toAuthUser(user),
      via: bearer ? 'bearer' : 'cookie',
    };
  }

  const optionalAuth = async (req, res, next) => {
    try {
      const result = await resolveRequestAuth(req);
      if (result.suspended) {
        req.authSuspended = true;
        req.authSuspendedReason = result.reason || null;
      } else if (result.user) {
        req.user = result.user;
        req.authVia = result.via;
      } else if (result.invalid) {
        req.authInvalid = true;
      }
      next();
    } catch (err) {
      next(err);
    }
  };

  const requireUser = async (req, res, next) => {
    try {
      const result = await resolveRequestAuth(req);
      if (result.suspended) {
        return res.status(403).json({
          error: 'Account is suspended.',
          code: 'ACCOUNT_SUSPENDED',
        });
      }
      if (!result.user) {
        return res.status(401).json({ error: 'Authentication required' });
      }
      req.user = result.user;
      req.authVia = result.via;
      next();
    } catch (err) {
      next(err);
    }
  };

  // Account-management routes (senders, API keys, profile, email verification) require
  // an interactive user session (cookie or JWT), never a scoped X-API-Key.
  const requireSessionUser = async (req, res, next) => {
    try {
      const result = await resolveRequestAuth(req);
      if (result.suspended) {
        return res.status(403).json({
          error: 'Account is suspended.',
          code: 'ACCOUNT_SUSPENDED',
        });
      }
      if (!result.user) {
        return res.status(401).json({ error: 'Authentication required' });
      }
      if (result.via === 'api_key') {
        return res.status(403).json({
          error: 'API keys cannot manage account settings, senders, or API keys. Sign in with a user session.',
          code: 'SESSION_AUTH_REQUIRED',
        });
      }
      req.user = result.user;
      req.authVia = result.via;
      next();
    } catch (err) {
      next(err);
    }
  };

  return {
    createSession,
    rotateRefreshToken,
    revokeRefreshToken,
    optionalAuth,
    requireUser,
    requireSessionUser,
    encryptAppPassword: (plain) => encryptSecret(plain, encKeyBuf),
    decryptAppPassword: (enc) => decryptSecret(enc, encKeyBuf),
    signAccessToken: (user) => signAccessToken(user, secretBuf, now),
    verifyAccessToken: (token) => verifyAccessToken(token, secretBuf, now),
  };
}
