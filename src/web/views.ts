import { FREE_NOTICE } from "../services/onboarding.js";

/** Tiny server-rendered pages. The web app is only for setup, billing and history; everything else happens by text. */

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
:root{--bg:#f7f7f5;--card:#fff;--text:#1d1d1b;--muted:#6b6b66;--line:#e4e4df;--field:#85857d;--accent:#1f6f50;--accent-text:#fff;--warn:#9a3b12}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--card:#1e1e1c;--text:#ededea;--muted:#a3a39d;--line:#33332f;--field:#85857d;--accent:#4fb487;--accent-text:#0d1f17;--warn:#f0a07a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:640px;margin:0 auto;padding:24px 16px 48px}h1{font-size:1.6rem;margin:.2em 0 .4em}h2{font-size:1.15rem;margin:1.6em 0 .5em}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px;margin:16px 0}
label{display:block;font-weight:600;margin:14px 0 4px}input[type=text],input[type=tel],input[type=email],select{width:100%;padding:12px;border:1px solid var(--field);border-radius:8px;background:var(--bg);color:var(--text);font-size:16px}
button,.btn{display:inline-block;background:var(--accent);color:var(--accent-text);border:0;border-radius:8px;padding:12px 18px;font-size:16px;font-weight:600;text-decoration:none;cursor:pointer;margin-top:16px}
.btn-quiet{background:transparent;color:var(--text);border:1px solid var(--line)}.danger{color:var(--warn)}
.muted{color:var(--muted);font-size:.92rem}.error{color:var(--warn);font-weight:600}.check{display:flex;gap:10px;align-items:flex-start;font-weight:400}.check input{margin-top:5px}
ul.log{list-style:none;padding:0;margin:0}ul.log li{border-top:1px solid var(--line);padding:10px 0}.tag{font-size:.8rem;color:var(--muted)}
footer{max-width:640px;margin:0 auto;padding:0 16px 32px;color:var(--muted);font-size:.85rem}
a{color:var(--accent)}a.btn{color:var(--accent-text)}a.btn-quiet{color:var(--text)}
:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
.banner{border-left:4px solid var(--warn);background:var(--card);border-radius:8px;padding:12px 16px;margin:16px 0}.banner.ok{border-left-color:var(--accent)}
fieldset{border:0;padding:0;margin:14px 0 0}legend{font-weight:600;padding:0}.text{white-space:pre-line}ul.log,.card,.banner{overflow-wrap:anywhere}
.inline{display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end}.inline input{flex:1 1 200px}.inline button{margin-top:0}
`;

export function page(title: string, body: Html): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${CSS}</style></head><body><main>${body.value}</main>
<footer>${esc(FREE_NOTICE)} <a href="/terms">Terms</a> · <a href="/privacy">Privacy</a></footer></body></html>`;
}

export function errorPage(message: string): string {
  return page("Something went wrong", html`<h1>Something went wrong</h1><div class="card"><p class="error" role="alert">${message}</p><a class="btn btn-quiet" href="/">Back</a></div>`);
}
