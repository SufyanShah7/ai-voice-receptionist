// Dashboard password, sessions, request-origin checks, security headers and rate limits.
import crypto from "node:crypto";
import { store } from "./store.js";

// ---------------------------------------------------------------- password (scrypt)
export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt:${salt.toString("hex")}:${hash.toString("hex")}`;
}
export function verifyPassword(pw, stored) {
  const [kind, saltHex, hashHex] = String(stored || "").split(":");
  if (kind !== "scrypt" || !saltHex || !hashHex) return false;
  const hash = crypto.scryptSync(String(pw), Buffer.from(saltHex, "hex"), 64, { N: 16384, r: 8, p: 1 });
  const want = Buffer.from(hashHex, "hex");
  return hash.length === want.length && crypto.timingSafeEqual(hash, want);
}
export const passwordSet = () => !!store.config.dashboardPasswordHash;

// ---------------------------------------------------------------- sessions
const SESSION_COOKIE = "sb_session";
const SESSION_TTL = 7 * 24 * 3600 * 1000;
const sessions = new Map(); // token -> expiresAt

export function createSession(res) {
  const token = crypto.randomBytes(32).toString("hex");
  sessions.set(token, Date.now() + SESSION_TTL);
  res.setHeader("Set-Cookie", `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL / 1000}`);
}
export function endSession(req, res) {
  const t = cookies(req)[SESSION_COOKIE];
  if (t) sessions.delete(t);
  res.setHeader("Set-Cookie", `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
}
export function endAllSessions() {
  sessions.clear();
}
function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
export function isAuthed(req) {
  if (!passwordSet()) return true;
  const t = cookies(req)[SESSION_COOKIE];
  const exp = t && sessions.get(t);
  if (!exp) return false;
  if (exp < Date.now()) {
    sessions.delete(t);
    return false;
  }
  return true;
}

// ---------------------------------------------------------------- origin check
// Stops other websites you visit from quietly sending commands to this app (CSRF),
// and from opening a call to it in the background.
export function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // same-origin GETs and non-browser tools don't send it
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- headers
export function securityHeaders(req, res, next) {
  res.setHeader(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      "script-src 'self' 'wasm-unsafe-eval'",
      "worker-src 'self' blob:",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com",
      "img-src 'self' data:",
      "media-src 'self' blob:",
      "connect-src 'self' ws: wss:",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'self'",
    ].join("; "),
  );
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(), geolocation=(), microphone=(self)");
  next();
}

// ---------------------------------------------------------------- rate limits
const buckets = new Map();
export function allow(name, key, max, windowMs) {
  const id = `${name}|${key}`;
  const now = Date.now();
  let b = buckets.get(id);
  if (!b || b.reset < now) b = { count: 0, reset: now + windowMs };
  b.count++;
  buckets.set(id, b);
  if (buckets.size > 5000) for (const [k, v] of buckets) if (v.reset < now) buckets.delete(k);
  return b.count <= max;
}
export const limiter = (name, max, windowMs, message) => (req, res, next) =>
  allow(name, req.socket.remoteAddress, max, windowMs) ? next() : res.status(429).json({ error: message || "Too many requests. Wait a minute and try again." });
