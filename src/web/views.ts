import { FREE_NOTICE } from "../services/onboarding.js";
import { assetUrl } from "./site/assets.js";
import { MARK } from "./site/mark.js";

/** Tiny server-rendered pages for setup, billing and history. The public site has its own frame in ./site/layout.ts. */

export function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Tagged template that escapes interpolations unless they are already-rendered `Html`. */
export class Html {
  constructor(public readonly value: string) {}
  toString(): string {
    return this.value;
  }
}
export function html(strings: TemplateStringsArray, ...values: unknown[]): Html {
  let out = strings[0] ?? "";
  values.forEach((v, i) => {
    const rendered = Array.isArray(v) ? v.map((x) => (x instanceof Html ? x.value : esc(x))).join("") : v instanceof Html ? v.value : esc(v);
    out += rendered + (strings[i + 1] ?? "");
  });
  return new Html(out);
}

const CSS = `
:root{color-scheme:light dark;--bg:#f1f1ee;--card:#fff;--text:#16181d;--muted:#4c515c;--line:#cfd1d6;--field:#7d828e;--accent:#1f3fbf;--accent-text:#fff;--warn:#b3261e}
@media (prefers-color-scheme:dark){:root{--bg:#141518;--card:#1e2025;--text:#eeeff2;--muted:#a9adb7;--line:#3a3d45;--field:#7d828e;--accent:#9db4ff;--accent-text:#10183a;--warn:#ff9d92}}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%;text-size-adjust:100%}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
.top{background:#ffd84a;color:#16181d;border-bottom:1.5px solid #16181d}.top a{max-width:640px;margin:0 auto;padding:12px 16px;display:flex;align-items:center;gap:10px;color:inherit;text-decoration:none;font-weight:800;font-size:1.1rem;letter-spacing:-.02em}.top a:focus-visible{outline-color:#16181d;outline-offset:-5px}
main{max-width:640px;margin:0 auto;padding:24px 16px 48px}h1{font-size:1.6rem;margin:.2em 0 .4em}h2{font-size:1.15rem;margin:1.6em 0 .5em}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px;margin:16px 0}
label{display:block;font-weight:600;margin:14px 0 4px}input[type=text],input[type=tel],input[type=email],select{width:100%;padding:12px;border:1px solid var(--field);border-radius:8px;background:var(--bg);color:var(--text);font-size:16px}
button,input,select{font-family:inherit}button,.btn{display:inline-block;background:var(--accent);color:var(--accent-text);border:0;border-radius:8px;padding:12px 18px;font-size:16px;font-weight:600;text-decoration:none;cursor:pointer;margin-top:16px}
.btn-quiet{background:transparent;color:var(--text);border:1px solid var(--field)}form[data-sent] button{opacity:.6}.danger{color:var(--warn)}
.muted{color:var(--muted);font-size:.92rem}.error{color:var(--warn);font-weight:600}.check{display:flex;gap:12px;align-items:flex-start;font-weight:400;margin:4px 0;padding:10px 0}.check input{width:20px;height:20px;margin:2px 0 0;flex:none}
ul.log{list-style:none;padding:0;margin:0}ul.log li{border-top:1px solid var(--line);padding:10px 0}.tag{font-size:.8rem;color:var(--muted)}
footer{max-width:640px;margin:0 auto;padding:0 16px 32px;color:var(--muted);font-size:.85rem}footer a{display:inline-block;padding:14px 4px}
a{color:var(--accent)}a.btn{color:var(--accent-text)}a.btn-quiet{color:var(--text)}a.danger{color:var(--warn)}
:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
.banner{border-left:4px solid var(--warn);background:var(--card);border-radius:8px;padding:12px 16px;margin:16px 0}.banner.ok{border-left-color:var(--accent)}
p>a:not(.btn),li>a{padding:12px 0}.link{background:none;color:var(--accent);padding:12px 0;margin:0;font-weight:400;font-size:inherit;text-decoration:underline}
.code{display:block;font-size:1.25rem;user-select:all;-webkit-user-select:all}.copy{margin-top:8px}
[hidden]{display:none!important}fieldset{min-width:0;border:0;padding:0;margin:14px 0 0}legend{font-weight:600;padding:0}.text{white-space:pre-line}main{overflow-wrap:anywhere}
.inline{display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end}.inline input{flex:1 1 200px}.inline button{margin-top:0}
`;

export function page(title: string, body: Html): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}${title.includes("Profile Pilot") ? "" : " | Profile Pilot"}</title><meta name="theme-color" content="#ffd84a"><link rel="icon" href="/site/favicon.svg" type="image/svg+xml"><style>${CSS}</style></head><body><header class="top"><a href="/">${MARK}Profile Pilot</a></header><main>${body.value}</main>
<footer>${esc(FREE_NOTICE)} <a href="/terms">Terms</a> · <a href="/privacy">Privacy</a></footer><script src="${assetUrl("forms.js")}" defer></script></body></html>`;
}

/** What went wrong and the button that gets them going again. Give a title when it isn't our fault, so it doesn't sound like it. */
export function errorPage(message: string, back: { href: string; label: string } = { href: "/", label: "Back" }, title = "Something went wrong"): string {
  return page(title, html`<h1>${title}</h1><div class="card"><p class="error" role="alert">${message}</p><a class="btn btn-quiet" href="${back.href}">${back.label}</a></div>`);
}
