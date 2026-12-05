import type { FastifyReply, FastifyRequest } from "fastify";
import type { AppContext } from "../context.js";
import { hmac, randomToken, safeEqual, sha256 } from "../lib/crypto.js";

const COOKIE = "pp_session";
const FORM_COOKIE = "pp_form";
const OAUTH_COOKIE = "pp_oauth";
const MAX_AGE_S = 30 * 24 * 3600;

const secure = (ctx: AppContext) => ctx.config.PUBLIC_BASE_URL.startsWith("https://");

/**
 * Signed session cookie: accountId.version.expiry.signature. No session table: bumping
 * accounts.session_version (sign out, cancel) invalidates every cookie issued before.
 */
export function setSession(ctx: AppContext, reply: FastifyReply, accountId: string, version: number): void {
  const exp = Math.floor(ctx.clock.now().getTime() / 1000) + MAX_AGE_S;
  const value = `${accountId}.${version}.${exp}`;
  reply.setCookie(COOKIE, `${value}.${hmac(ctx.sessionSecret, `session:${value}`)}`, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: secure(ctx),
    maxAge: MAX_AGE_S,
  });
}

export function clearSession(reply: FastifyReply): void {
  reply.clearCookie(COOKIE, { path: "/" });
}

export function readSession(ctx: AppContext, req: FastifyRequest): { accountId: string; version: number } | null {
  const raw = req.cookies[COOKIE];
  if (!raw) return null;
  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  const [id, ver, exp, sig] = parts as [string, string, string, string];
  if (!safeEqual(sig, hmac(ctx.sessionSecret, `session:${id}.${ver}.${exp}`))) return null;
  if (Number(exp) * 1000 < ctx.clock.now().getTime()) return null;
  if (!/^[0-9a-f-]{36}$/i.test(id) || !/^\d+$/.test(ver)) return null;
  return { accountId: id, version: Number(ver) };
}

/** Per-session CSRF token for POST forms; changes when the session version does. */
export function csrfToken(ctx: AppContext, accountId: string, version: number): string {
  return hmac(ctx.sessionSecret, `csrf:${accountId}:${version}`);
}

export function checkCsrf(ctx: AppContext, accountId: string, version: number, token: unknown): boolean {
  return typeof token === "string" && safeEqual(token, csrfToken(ctx, accountId, version));
}

/**
 * Double-submit token for forms shown before there is a session (sign-up): a random cookie,
 * echoed in a hidden field. A cross-site form can't read the cookie, so it can't match it.
 */
export function formToken(ctx: AppContext, req: FastifyRequest, reply: FastifyReply): string {
  let v = req.cookies[FORM_COOKIE];
  if (!v || v.length < 20) {
    v = randomToken();
    reply.setCookie(FORM_COOKIE, v, { path: "/", httpOnly: true, sameSite: "lax", secure: secure(ctx), maxAge: 24 * 3600 });
  }
  return v;
}

export function checkFormToken(req: FastifyRequest, token: unknown): boolean {
  const v = req.cookies[FORM_COOKIE];
  return typeof token === "string" && typeof v === "string" && v.length >= 20 && safeEqual(token, v);
}

/**
 * Binds a Google OAuth flow to the browser that started it: a nonce cookie whose hash is
 * stored with the state. Without it, an attacker could finish their own Google sign-in in
 * a victim's browser (login CSRF) and the victim would be signed in as the attacker.
 */
export function startOAuthBinding(ctx: AppContext, reply: FastifyReply): string {
  const nonce = randomToken();
  reply.setCookie(OAUTH_COOKIE, nonce, { path: "/auth/google", httpOnly: true, sameSite: "lax", secure: secure(ctx), maxAge: 3600 });
  return sha256(nonce);
}

export function oauthBindingMatches(req: FastifyRequest, storedHash: string | null): boolean {
  const nonce = req.cookies[OAUTH_COOKIE];
  return Boolean(nonce && storedHash && safeEqual(sha256(nonce), storedHash));
}

export function clearOAuthBinding(reply: FastifyReply): void {
  reply.clearCookie(OAUTH_COOKIE, { path: "/auth/google" });
}
