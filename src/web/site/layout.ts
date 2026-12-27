import { FREE_NOTICE } from "../../services/onboarding.js";
import { esc, Html, html } from "../views.js";
import { assetUrl } from "./assets.js";
import type { SiteFacts } from "./content.js";
import { MARK, MARK_LIGHT } from "./mark.js";

/** The frame around every public page: head tags, header, footer. */

export type PageMeta = {
  path: string;
  title: string;
  description: string;
  /** Colour the page opens on, so the header sits in the same field. */
  top?: "canary" | "pink" | "white" | "bond";
  /** Structured data for search engines. */
  jsonLd?: unknown[];
  noindex?: boolean;
};

export function nav(f: SiteFacts): Array<[string, string]> {
  return [
    ["/how-it-works", "How it works"],
    ...(f.calls ? ([["/missed-calls", "Missed calls"]] as Array<[string, string]>) : []),
    ["/pricing", "Pricing"],
    ["/questions", "Questions"],
  ];
}

export function sitePage(f: SiteFacts, meta: PageMeta, body: Html): string {
  const url = `${f.baseUrl}${meta.path === "/" ? "/" : meta.path}`;
  const links = nav(f);
  const here = (p: string) => (p === meta.path ? html` aria-current="page"` : "");
  const ld = (meta.jsonLd ?? []).map((d) => `<script type="application/ld+json">${JSON.stringify(d).replace(/</g, "\\u003c")}</script>`).join("");
  const header = html`<header class="site-head"><div class="wrap">
<a class="brand" href="/">${new Html(MARK)}<span>Profile Pilot</span></a>
<nav class="nav" aria-label="Main">${links.map(([p, l]) => html`<a href="${p}"${here(p)}>${l}</a>`)}</nav>
<div class="head-end"><a class="signin" href="/login">Sign in</a><a class="btn btn-sm" href="/start"${here("/start")}><span>Start free<span class="long"> trial</span></span></a></div>
<details class="menu"><summary>Menu</summary><nav aria-label="Menu">${links.map(([p, l]) => html`<a href="${p}"${here(p)}>${l}</a>`)}<a href="/login">Sign in</a></nav></details>
</div></header>`;
  const footer = html`<footer class="site-foot"><div class="wrap">
<div class="foot-brand"><a class="brand" href="/">${new Html(MARK_LIGHT)}<span>Profile Pilot</span></a><p>Google reviews answered by text, and job photos posted for you.</p></div>
<nav aria-label="Pages"><h2>Pages</h2>${links.map(([p, l]) => html`<a href="${p}">${l}</a>`)}<a href="/reply-to-google-reviews">How to reply to reviews</a><a href="/start">Start free trial</a></nav>
<nav aria-label="Account and legal"><h2>Account</h2><a href="/login">Sign in</a><a href="/terms">Terms</a><a href="/privacy">Privacy</a><a href="mailto:${f.supportEmail}">${f.supportEmail}</a></nav>
${f.companyName ? html`<p class="notice">Profile Pilot is run by ${[f.companyName, f.companyAddress].filter(Boolean).join(", ")}.</p>` : ""}
<p class="notice">${FREE_NOTICE} Before you hire anyone to look after your profile, read <a href="https://support.google.com/business/answer/7163406" rel="noopener">Google's notice on working with a third party</a>.</p>
</div></footer>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(meta.title)}</title>
<meta name="description" content="${esc(meta.description)}">
${meta.noindex ? '<meta name="robots" content="noindex">' : `<link rel="canonical" href="${esc(url)}">`}
<meta property="og:type" content="website"><meta property="og:site_name" content="Profile Pilot">
<meta property="og:title" content="${esc(meta.title)}"><meta property="og:description" content="${esc(meta.description)}">
${meta.noindex ? "" : `<meta property="og:url" content="${esc(url)}">`}<meta property="og:image" content="${esc(f.baseUrl + assetUrl("og.png"))}">
<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:alt" content="Profile Pilot: your Google reviews, answered by text">
<meta name="twitter:card" content="summary_large_image"><meta name="theme-color" content="#ffd84a"><meta name="color-scheme" content="light">
<link rel="icon" href="${assetUrl("favicon.svg")}" type="image/svg+xml"><link rel="apple-touch-icon" href="${assetUrl("apple-touch-icon.png")}">
<link rel="preload" href="${assetUrl("archivo.woff2")}" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="${assetUrl("site.css")}">
${ld}</head><body class="top-${meta.top ?? "white"}"><a class="skip" href="#main">Skip to content</a>
${header.value}
<main id="main">${body.value}</main>
${footer.value}
<script src="${assetUrl("site.js")}" defer></script></body></html>`;
}
