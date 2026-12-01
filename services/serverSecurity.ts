import crypto from "crypto";
import type { Request, Response } from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

const GAME_SESSION_TTL_MS = 4 * 60 * 60 * 1000;
const MAX_ACTIVE_SESSIONS = 2000;
const MAX_RATE_BUCKETS = 4000;

// In-memory fallback signing key ensures session tokens remain unpredictable even before env config
const EPHEMERAL_FALLBACK_SESSION_SECRET = crypto.randomBytes(32).toString("hex");

function getGameSessionSecret(): string {
  return process.env.GAME_SESSION_SECRET?.trim() || EPHEMERAL_FALLBACK_SESSION_SECRET;
}

export function getMcpAuthToken(): string {
  return process.env.MCP_AUTH_TOKEN?.trim() || "";
}

export function getMcpPairingCode(): string {
  return process.env.MCP_PAIRING_CODE?.trim() || "";
}

export function getMcpAllowedEmail(): string {
  return (process.env.MCP_ALLOWED_EMAIL || "").trim().toLowerCase();
}

export function isGeminiGoogleAuthRequired(): boolean {
  return process.env.GEMINI_REQUIRE_GOOGLE_AUTH === "true";
}

export function getGeminiMaxRpm(): number {
  const raw = Number(process.env.GEMINI_MAX_RPM || 60);
  if (!Number.isFinite(raw)) return 60;
  return Math.max(10, Math.min(600, Math.floor(raw)));
}

export function isProductionRuntime(): boolean {
  return process.env.NODE_ENV === "production" || process.env.RENDER === "true";
}

export function isSingleSessionLockEnabled(): boolean {
  if (process.env.MCP_SINGLE_SESSION_LOCK === "true") return true;
  if (process.env.MCP_SINGLE_SESSION_LOCK === "false") return false;
  return isProductionRuntime();
}

export function getAllowedOrigins(): Set<string> {
  const raw = process.env.ALLOWED_ORIGINS || "";
  const set = new Set<string>();
  for (const item of raw.split(",")) {
    const trimmed = item.trim().replace(/\/+$/, "");
    if (trimmed) set.add(trimmed);
  }
  return set;
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  if (!a || !b) return false;
  const hashA = crypto.createHash("sha256").update(a, "utf8").digest();
  const hashB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function extractBearerToken(req: Request): string {
  const raw = String(req.headers.authorization || "").trim();
  if (!raw) return "";
  const match = /^Bearer\s+(.+)$/i.exec(raw);
  return match ? match[1].trim() : "";
}

export function getClientIp(req: Request): string {
  return String(req.ip || req.socket?.remoteAddress || "unknown").slice(0, 128);
}

export function isDirectLoopbackRequest(req: Request): boolean {
  if (req.headers["x-forwarded-for"] || req.headers["forwarded"] || req.headers["x-real-ip"]) {
    return false;
  }
  const remote = req.socket?.remoteAddress || "";
  return remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
}

export function verifyBrowserSameOrigin(req: Request): { ok: boolean; reason?: string } {
  const allowedOrigins = getAllowedOrigins();
  const originHeader = typeof req.headers.origin === "string" ? req.headers.origin.trim().replace(/\/+$/, "") : "";
  const secFetchSite = typeof req.headers["sec-fetch-site"] === "string" ? req.headers["sec-fetch-site"].trim().toLowerCase() : "";

  if (originHeader && allowedOrigins.has(originHeader)) {
    return { ok: true };
  }

  if (secFetchSite === "cross-site") {
    return { ok: false, reason: "Cross-site requests are not allowed" };
  }

  if (originHeader) {
    let originHost = "";
    try {
      const parsed = new URL(originHeader);
      originHost = parsed.host.toLowerCase();
    } catch {
      return { ok: false, reason: "Malformed Origin header" };
    }

    const forwardedHost = typeof req.headers["x-forwarded-host"] === "string"
      ? req.headers["x-forwarded-host"].split(",")[0].trim().toLowerCase()
      : "";
    const hostHeader = typeof req.headers.host === "string" ? req.headers.host.trim().toLowerCase() : "";

    const matchesHost =
      (forwardedHost && originHost === forwardedHost) ||
      (hostHeader && originHost === hostHeader);

    if (!matchesHost) {
      return { ok: false, reason: "Origin mismatch" };
    }
  }

  return { ok: true };
}

export function applyCorsHeadersIfAllowlisted(req: Request, res: Response, methods: string, headers: string): void {
  const origin = typeof req.headers.origin === "string" ? req.headers.origin.trim().replace(/\/+$/, "") : "";
  if (!origin) return;
  const allowed = getAllowedOrigins();
  if (allowed.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", methods);
    res.setHeader("Access-Control-Allow-Headers", headers);
  }
}

// --- Sliding-window in-memory rate limiter ---
interface RateBucket {
  timestamps: number[];
  lastSeen: number;
}

const rateBuckets = new Map<string, RateBucket>();

export function checkRateLimit(
  namespace: string,
  key: string,
  maxRequests: number,
  windowMs: number
): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const bucketKey = `${namespace}:${key}`;
  const cutoff = now - windowMs;

  if (rateBuckets.size >= MAX_RATE_BUCKETS && !rateBuckets.has(bucketKey)) {
    for (const [k, v] of rateBuckets.entries()) {
      if (v.lastSeen < cutoff) {
        rateBuckets.delete(k);
      }
      if (rateBuckets.size < MAX_RATE_BUCKETS * 0.8) break;
    }
    if (rateBuckets.size >= MAX_RATE_BUCKETS) {
      const oldestKey = rateBuckets.keys().next().value;
      if (oldestKey) rateBuckets.delete(oldestKey);
    }
  }

  let bucket = rateBuckets.get(bucketKey);
  if (!bucket) {
    bucket = { timestamps: [], lastSeen: now };
    rateBuckets.set(bucketKey, bucket);
  }

  while (bucket.timestamps.length > 0 && bucket.timestamps[0] <= cutoff) {
    bucket.timestamps.shift();
  }
  bucket.lastSeen = now;

  if (bucket.timestamps.length >= maxRequests) {
    const oldestInWindow = bucket.timestamps[0] ?? now;
    const retryAfterSec = Math.max(1, Math.ceil((oldestInWindow + windowMs - now) / 1000));
    return { allowed: false, retryAfterSec };
  }

  bucket.timestamps.push(now);
  return { allowed: true, retryAfterSec: 0 };
}

// --- Ephemeral Server-Issued Game Session Tokens ---
export interface GameSessionRecord {
  sessionId: string;
  issuedAt: number;
  expiresAt: number;
  ip: string;
}

const activeSessions = new Map<string, GameSessionRecord>();

function signSessionPayload(payloadB64: string): string {
  return crypto
    .createHmac("sha256", getGameSessionSecret())
    .update(payloadB64)
    .digest("base64url");
}

function pruneExpiredSessions(now = Date.now()) {
  for (const [sid, rec] of activeSessions.entries()) {
    if (rec.expiresAt <= now) {
      activeSessions.delete(sid);
    }
  }
  while (activeSessions.size >= MAX_ACTIVE_SESSIONS) {
    const oldest = activeSessions.keys().next().value;
    if (!oldest) break;
    activeSessions.delete(oldest);
  }
}

export function issueGameSession(req: Request): {
  token: string;
  sessionId: string;
  expiresAt: number;
  pairingRequired: boolean;
} {
  const now = Date.now();
  pruneExpiredSessions(now);

  const sessionId = crypto.randomUUID();
  const expiresAt = now + GAME_SESSION_TTL_MS;
  activeSessions.set(sessionId, {
    sessionId,
    issuedAt: now,
    expiresAt,
    ip: getClientIp(req),
  });

  const payloadB64 = Buffer.from(
    JSON.stringify({ sid: sessionId, iat: now, exp: expiresAt }),
    "utf8"
  ).toString("base64url");
  const sig = signSessionPayload(payloadB64);

  return {
    token: `${payloadB64}.${sig}`,
    sessionId,
    expiresAt,
    pairingRequired: Boolean(getMcpPairingCode() || getMcpAllowedEmail()),
  };
}

export function verifyGameSessionToken(token: string): GameSessionRecord | null {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts;
  if (!payloadB64 || !sig) return null;

  const expectedSig = signSessionPayload(payloadB64);
  if (!timingSafeEqualStrings(sig, expectedSig)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as {
      sid?: string;
      exp?: number;
    };
    if (!parsed?.sid || typeof parsed.exp !== "number") return null;
    if (Date.now() > parsed.exp) {
      activeSessions.delete(parsed.sid);
      return null;
    }
    const record = activeSessions.get(parsed.sid);
    if (!record || Date.now() > record.expiresAt) {
      activeSessions.delete(parsed.sid);
      return null;
    }
    return record;
  } catch {
    return null;
  }
}

export function requireGameSession(req: Request, res: Response): GameSessionRecord | null {
  const token = extractBearerToken(req);
  const session = verifyGameSessionToken(token);
  if (!session) {
    res.status(401).json({
      ok: false,
      error: "Sesión de juego inválida o expirada. Recarga la sesión desde el cliente.",
    });
    return null;
  }
  return session;
}

export function requireMcpAuth(
  req: Request,
  res: Response,
  options: { jsonRpcId?: string | number | null; isPost?: boolean } = {}
): boolean {
  const configuredToken = getMcpAuthToken();
  const ip = getClientIp(req);

  if (!configuredToken) {
    if (options.isPost) {
      res.status(503).json({
        jsonrpc: "2.0",
        id: options.jsonRpcId ?? null,
        error: {
          code: -32001,
          message: "MCP_AUTH_TOKEN is not configured on the server.",
        },
      });
    } else {
      res.status(503).json({
        ok: false,
        error: "MCP_AUTH_TOKEN is not configured on the server.",
      });
    }
    return false;
  }

  const provided = extractBearerToken(req);
  if (!provided || !timingSafeEqualStrings(provided, configuredToken)) {
    const rl = checkRateLimit("mcp-auth-fail", ip, 30, 60_000);
    if (!rl.allowed) {
      res.setHeader("Retry-After", String(rl.retryAfterSec));
      res.status(429).json({ ok: false, error: "Too many failed authentication attempts." });
      return false;
    }

    res.setHeader("WWW-Authenticate", 'Bearer realm="Infdev-MCP"');
    if (options.isPost) {
      res.status(401).json({
        jsonrpc: "2.0",
        id: options.jsonRpcId ?? null,
        error: {
          code: -32001,
          message: "Unauthorized: valid Bearer MCP_AUTH_TOKEN required.",
        },
      });
    } else {
      res.status(401).json({
        ok: false,
        error: "Unauthorized: valid Bearer MCP_AUTH_TOKEN required.",
      });
    }
    return false;
  }

  return true;
}

export function isAuthorizedInternalOrMcpCaller(req: Request): boolean {
  const configuredToken = getMcpAuthToken();
  const provided = extractBearerToken(req);
  if (configuredToken && provided && timingSafeEqualStrings(provided, configuredToken)) {
    return true;
  }
  if (!configuredToken && !isProductionRuntime() && isDirectLoopbackRequest(req)) {
    return true;
  }
  return false;
}

// --- Optional Firebase ID Token cryptographic verification (using Google public x509 certs) ---
let cachedFirebaseProjectId: string | null = null;
function getFirebaseProjectId(): string {
  if (process.env.FIREBASE_PROJECT_ID?.trim()) {
    return process.env.FIREBASE_PROJECT_ID.trim();
  }
  if (cachedFirebaseProjectId !== null) return cachedFirebaseProjectId;
  try {
    const cfgPath = path.join(ROOT_DIR, "firebase-applet-config.json");
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      if (typeof cfg?.projectId === "string" && cfg.projectId.trim()) {
        cachedFirebaseProjectId = cfg.projectId.trim();
        return cachedFirebaseProjectId;
      }
    }
  } catch {}
  cachedFirebaseProjectId = "";
  return "";
}

let cachedCerts: Record<string, string> = {};
let cachedCertsExpiresAt = 0;

async function getFirebasePublicCerts(): Promise<Record<string, string>> {
  if (Date.now() < cachedCertsExpiresAt && Object.keys(cachedCerts).length > 0) {
    return cachedCerts;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(
      "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com",
      { signal: controller.signal }
    );
    if (!res.ok) {
      throw new Error(`Cert fetch failed with HTTP ${res.status}`);
    }
    const json = (await res.json()) as Record<string, string>;
    const cc = res.headers.get("cache-control") || "";
    const maxAgeMatch = /max-age=(\d+)/i.exec(cc);
    const maxAgeSec = maxAgeMatch ? Math.max(60, Math.min(86400, Number(maxAgeMatch[1]))) : 3600;
    cachedCerts = json;
    cachedCertsExpiresAt = Date.now() + maxAgeSec * 1000;
    return cachedCerts;
  } finally {
    clearTimeout(timer);
  }
}

export interface VerifiedFirebaseUser {
  uid: string;
  email: string | null;
  emailVerified: boolean;
}

export async function verifyFirebaseIdToken(idToken: string): Promise<VerifiedFirebaseUser | null> {
  if (!idToken || typeof idToken !== "string") return null;
  const projectId = getFirebaseProjectId();
  if (!projectId) return null;

  const segments = idToken.split(".");
  if (segments.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = segments;

  try {
    const header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8")) as {
      alg?: string;
      kid?: string;
    };
    if (header.alg !== "RS256" || !header.kid) return null;

    const certs = await getFirebasePublicCerts();
    const pem = certs[header.kid];
    if (!pem) return null;

    const verifier = crypto.createVerify("RSA-SHA256");
    verifier.update(`${headerB64}.${payloadB64}`);
    verifier.end();
    const signature = Buffer.from(sigB64, "base64url");
    if (!verifier.verify(pem, signature)) return null;

    const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as {
      aud?: string;
      iss?: string;
      sub?: string;
      exp?: number;
      iat?: number;
      email?: string;
      email_verified?: boolean;
    };

    const nowSec = Math.floor(Date.now() / 1000);
    if (payload.aud !== projectId) return null;
    if (payload.iss !== `https://securetoken.google.com/${projectId}`) return null;
    if (!payload.sub || typeof payload.sub !== "string" || payload.sub.length > 128) return null;
    if (typeof payload.exp !== "number" || payload.exp <= nowSec) return null;
    if (typeof payload.iat !== "number" || payload.iat > nowSec + 300) return null;

    return {
      uid: payload.sub,
      email: typeof payload.email === "string" ? payload.email.toLowerCase() : null,
      emailVerified: Boolean(payload.email_verified),
    };
  } catch {
    return null;
  }
}
