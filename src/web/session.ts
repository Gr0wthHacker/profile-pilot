import type { FastifyReply, FastifyRequest } from "fastify";
import type { AppContext } from "../context.js";
import { hmac, safeEqual } from "../lib/crypto.js";

const COOKIE = "pp_session";
const MAX_AGE_S = 30 * 24 * 3600;

/** Signed session cookie: accountId.expiry.signature. No session table needed. */
export function setSession(ctx: AppContext, reply: FastifyReply, accountId: string): void {
  const exp = Math.floor(ctx.clock.now().getTime() / 1000) + MAX_AGE_S;
  const value = `${accountId}.${exp}`;
  reply.setCookie(COOKIE, `${value}.${hmac(ctx.sessionSecret, value)}`, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: ctx.config.PUBLIC_BASE_URL.startsWith("https://"),
    maxAge: MAX_AGE_S,
  });
}

export function clearSession(reply: FastifyReply): void {
  reply.clearCookie(COOKIE, { path: "/" });
}

export function sessionAccountId(ctx: AppContext, req: FastifyRequest): string | null {
  const raw = req.cookies[COOKIE];
  if (!raw) return null;
  const parts = raw.split(".");
  if (parts.length !== 3) return null;
  const [id, exp, sig] = parts as [string, string, string];
  if (!safeEqual(sig, hmac(ctx.sessionSecret, `${id}.${exp}`))) return null;
  if (Number(exp) * 1000 < ctx.clock.now().getTime()) return null;
  return id;
}

/** Per-session CSRF token for POST forms. */
export function csrfToken(ctx: AppContext, accountId: string): string {
  return hmac(ctx.sessionSecret, `csrf:${accountId}`);
}

export function checkCsrf(ctx: AppContext, accountId: string, token: unknown): boolean {
  return typeof token === "string" && safeEqual(token, csrfToken(ctx, accountId));
}
