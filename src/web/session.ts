import type { FastifyReply, FastifyRequest } from "fastify";
import { type AppContext, signedByUs } from "../context.js";
import { hmac, randomToken, safeEqual, sha256 } from "../lib/crypto.js";
import { type Account, getAccount } from "../services/accounts.js";
import { looksPersonal } from "../services/invites.js";

const MAX_AGE_S = 30 * 24 * 3600;

const secure = (ctx: AppContext) => ctx.config.PUBLIC_BASE_URL.startsWith("https://");

/**
 * Cookie names. On https they carry the __Host- prefix: the browser then refuses the cookie unless it is Secure,
 * for this exact host and for the whole site, so nothing on a sibling subdomain can plant one of ours.
 */
export function cookieName(ctx: AppContext, kind: "session" | "form" | "oauth" | "ops" | "ops_next" | "invite"): string {
  return `${secure(ctx) ? "__Host-" : ""}pp_${kind}`;
}

const attributes = (ctx: AppContext) => ({ path: "/", httpOnly: true, sameSite: "lax", secure: secure(ctx) }) as const;

/** The account signed in on this browser, or null. A closed account or an older session version doesn't count. */
export async function currentAccount(ctx: AppContext, req: FastifyRequest): Promise<Account | null> {
  const s = readSession(ctx, req);
  if (!s) return null;
  const a = await getAccount(ctx, s.accountId);
  return a && a.status !== "deleted" && a.session_version === s.version ? a : null;
}

/**
 * The fields of a posted form or query string as plain strings. A field sent twice, or a body that isn't a form,
 * reads as empty instead of crashing the page.
 */
export function fields(source: unknown): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries((source ?? {}) as Record<string, unknown>)) if (typeof v === "string") out[k] = v.replace(/\u0000/g, "");
  return out;
}

/**
 * Whether a browser sent this request from another website. Every form here has its own token too; this also
 * covers the forms used before there is a session, like the button behind an emailed link.
 */
export function crossSite(ctx: AppContext, req: FastifyRequest): boolean {
  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string") return site === "cross-site" || site === "same-site";
  const origin = req.headers.origin;
  return typeof origin === "string" && origin !== new URL(ctx.config.PUBLIC_BASE_URL).origin;
}

/**
 * Signed session cookie: accountId.version.expiry.signature. No session table: bumping
 * accounts.session_version (sign out, cancel) invalidates every cookie issued before.
 */
export function setSession(ctx: AppContext, reply: FastifyReply, accountId: string, version: number): void {
  const exp = Math.floor(ctx.clock.now().getTime() / 1000) + MAX_AGE_S;
  const value = `${accountId}.${version}.${exp}`;
  reply.setCookie(cookieName(ctx, "session"), `${value}.${hmac(ctx.sessionSecret, `session:${value}`)}`, { ...attributes(ctx), maxAge: MAX_AGE_S });
}

export function clearSession(ctx: AppContext, reply: FastifyReply): void {
  // Same attributes as when it was set: a browser ignores a __Host- cookie, even one that clears it, without Secure.
  reply.clearCookie(cookieName(ctx, "session"), attributes(ctx));
}

export function readSession(ctx: AppContext, req: FastifyRequest): { accountId: string; version: number } | null {
  const raw = req.cookies[cookieName(ctx, "session")];
  if (!raw) return null;
  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  const [id, ver, exp, sig] = parts as [string, string, string, string];
  if (!signedByUs(ctx, `session:${id}.${ver}.${exp}`, sig)) return null;
  if (Number(exp) * 1000 < ctx.clock.now().getTime()) return null;
  if (!/^[0-9a-f-]{36}$/i.test(id) || !/^\d+$/.test(ver)) return null;
  return { accountId: id, version: Number(ver) };
}

/** Per-session CSRF token for POST forms; changes when the session version does. */
export function csrfToken(ctx: AppContext, accountId: string, version: number): string {
  return hmac(ctx.sessionSecret, `csrf:${accountId}:${version}`);
}

export function checkCsrf(ctx: AppContext, accountId: string, version: number, token: unknown): boolean {
  return typeof token === "string" && signedByUs(ctx, `csrf:${accountId}:${version}`, token);
}

/**
 * Double-submit token for forms shown before there is a session (sign-up): a random cookie,
 * echoed in a hidden field. A cross-site form can't read the cookie, so it can't match it.
 */
export function formToken(ctx: AppContext, req: FastifyRequest, reply: FastifyReply): string {
  let v = req.cookies[cookieName(ctx, "form")];
  if (!v || v.length < 20) {
    v = randomToken();
    reply.setCookie(cookieName(ctx, "form"), v, { ...attributes(ctx), maxAge: 24 * 3600 });
  }
  return v;
}

const MAX_INVITE = 60;

/**
 * The code from an invite link (?invite=CODE), so whoever was sent one has nothing to type. Kept in a cookie, because people
 * look at the prices first and come back to the form by another link. A personal invite is kept whether or not sign-up asks for a code.
 */
export function inviteCode(ctx: AppContext, req: FastifyRequest, reply: FastifyReply): string | undefined {
  const name = cookieName(ctx, "invite");
  const wanted = (code: string | undefined) => (code && (ctx.config.SIGNUP_INVITE_CODE || looksPersonal(code)) ? code : undefined);
  const given = wanted(fields(req.query).invite?.trim().slice(0, MAX_INVITE));
  if (!given) return wanted(req.cookies[name]?.slice(0, MAX_INVITE));
  reply.setCookie(name, given, { ...attributes(ctx), maxAge: MAX_AGE_S });
  return given;
}

export function checkFormToken(ctx: AppContext, req: FastifyRequest, token: unknown): boolean {
  const v = req.cookies[cookieName(ctx, "form")];
  return typeof token === "string" && typeof v === "string" && v.length >= 20 && safeEqual(token, v);
}

/**
 * Binds a Google OAuth flow to the browser that started it: a nonce cookie whose hash is
 * stored with the state. Without it, an attacker could finish their own Google sign-in in
 * a victim's browser (login CSRF) and the victim would be signed in as the attacker.
 */
export function startOAuthBinding(ctx: AppContext, reply: FastifyReply): string {
  const nonce = randomToken();
  reply.setCookie(cookieName(ctx, "oauth"), nonce, { ...attributes(ctx), maxAge: 3600 });
  return sha256(nonce);
}

export function oauthBindingMatches(ctx: AppContext, req: FastifyRequest, storedHash: string | null): boolean {
  const nonce = req.cookies[cookieName(ctx, "oauth")];
  return Boolean(nonce && storedHash && safeEqual(sha256(nonce), storedHash));
}

export function clearOAuthBinding(ctx: AppContext, reply: FastifyReply): void {
  reply.clearCookie(cookieName(ctx, "oauth"), attributes(ctx));
}
