/**
 * Everything there is to look at, as one self-contained HTML file, before anything is deployed: the public site,
 * and under "Inside the app" the owner's pages and the operator console with made-up customers (preview-app.ts).
 * Links work between pages. Anything that would send, charge or save only says what it would do.
 *   npm run preview:site            writes preview/index.html
 *   npm run preview:site -- pilot   the same with Pilot + Calls switched off on the site
 *   npm run preview:site -- pilot --out some/folder
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AppContext } from "../src/context.js";
import { loadConfig } from "../src/config.js";
import { privacyPage, termsPage } from "../src/web/legal.js";
import { siteAssets } from "../src/web/site/assets.js";
import { callsPage, checkEmailPage, guidePage, homePage, howPage, plainPage, pricingPage, questionsPage, startPage } from "../src/web/site/pages.js";
import { siteFacts } from "../src/web/site/routes.js";
import { esc } from "../src/web/views.js";
import { appPages, type AppPage, placeOf, PREVIEW_ENV, sitePageId } from "./preview-app.js";

type SitePage = { title: string; top: string; markup: string; ids: string[] };
export type Preview = { html: string; pages: Record<string, SitePage>; app: AppPage[]; script: string };

function sitePages(calls: boolean): Record<string, SitePage> {
  const f = siteFacts({ config: loadConfig({ ...PREVIEW_ENV, CALLS_TIER_ENABLED: String(calls) }) } as AppContext);
  const docs: Record<string, string> = {
    "/": homePage(f, "preview"),
    "/how-it-works": howPage(f),
    ...(calls ? { "/missed-calls": callsPage(f) } : {}),
    "/pricing": pricingPage(f),
    "/questions": questionsPage(f),
    "/reply-to-google-reviews": guidePage(f),
    "/start": startPage(f, "preview"),
    "/terms": plainPage(f, "/terms", "Terms of service", "", termsPage(f)),
    "/privacy": plainPage(f, "/privacy", "Privacy policy", "", privacyPage(f)),
    "/signup": checkEmailPage(f).replace("</h1>", `</h1><p><strong>This is a preview, so nothing was sent and no account was made.</strong> <a href="/resume">See where the emailed link goes</a>. On the real site you'd see this:</p>`),
  };
  /** An address of the site or the app, as a place in this file. One that is neither stops the build. */
  const place = (path: string, from: string) => {
    const id = path in docs ? sitePageId(path) : path === "/resume" ? "app-setup-1" : placeOf(path);
    if (!id) throw new Error(`${from} links to ${path}, which isn't in the preview`);
    return id;
  };
  return Object.fromEntries(
    Object.entries(docs).map(([path, doc]) => {
      const body = /<body class="([^"]*)">([\s\S]*)<\/body>/.exec(doc)!;
      const markup = body[2]!
        .replace(/<script src=[^>]*><\/script>/, "")
        .replace(/href="(\/[^"#]*)(#[\w-]+)?"/g, (_m, p: string, h?: string) => `href="${h ?? `#${place(p, path)}`}"`);
      const title = /<title>([^<]*)</.exec(doc)![1]!.replace(/&#39;/g, "'").replace(/&amp;/g, "&");
      return [sitePageId(path), { title, top: body[1]!, markup, ids: [...markup.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]!) }];
    }),
  );
}

/** The frame around the previewed pages. Every rule is for a pv- class, and the site's own styles are off while it shows. */
const FRAME_CSS = `
.pv-bar{display:flex;flex-wrap:wrap;align-items:center;gap:6px 14px;padding:8px 16px;background:#16181d;color:#fff;font:14px/1.4 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
.pv-bar a{color:#fff;text-decoration:none;padding:5px 12px;border:1px solid #6b7180;border-radius:99px;font-weight:600}.pv-bar a[aria-current]{background:#ffd84a;border-color:#ffd84a;color:#16181d}
.pv-bar :focus-visible,.pv :focus-visible,.pv-say :focus-visible{outline:3px solid #6f9bff;outline-offset:2px}
.pv{--pv-bg:#fafaf8;--pv-ink:#16181d;--pv-soft:#4c515c;--pv-line:#cfd1d6;--pv-link:#1f3fbf;max-width:980px;margin:0 auto;padding:20px 16px 90px;color:var(--pv-ink);font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
.pv *{box-sizing:border-box}.pv h1{font-size:1.6rem;line-height:1.25;margin:.2em 0 .3em}.pv h2{font-size:1.1rem;margin:1.8em 0 .4em}.pv p{margin:.4em 0;color:var(--pv-soft)}.pv a{color:var(--pv-link)}
.pv-list{list-style:none;margin:0;padding:0;border-top:1px solid var(--pv-line)}.pv-list li{border-bottom:1px solid var(--pv-line);padding:10px 0}.pv-list a{font-weight:600}.pv-list span{display:block;color:var(--pv-soft);font-size:.94rem}
.pv-pick{display:flex;flex-wrap:wrap;gap:8px;align-items:center}.pv-pick select{flex:1 1 320px;min-width:0;font:inherit;padding:10px;border:1px solid #7d828e;border-radius:8px;background:var(--pv-bg);color:var(--pv-ink)}
.pv-btn{font:inherit;font-weight:600;padding:9px 14px;border:1px solid #7d828e;border-radius:8px;background:transparent;color:var(--pv-ink)!important;text-decoration:none;cursor:pointer}
.pv-stage{margin:14px auto 0;border:1.5px solid var(--pv-ink);border-radius:12px;overflow:hidden;background:var(--pv-bg)}.pv-stage iframe{display:block;width:100%;height:600px;border:0}.pv-stage.pv-phone{max-width:393px}
.pv-say{position:fixed;left:12px;right:12px;bottom:12px;z-index:50;max-width:620px;margin:0 auto;display:flex;flex-wrap:wrap;gap:8px 14px;align-items:center;padding:12px 14px;border-radius:12px;background:#16181d;color:#fff;border:1px solid #6b7180;font:15px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
.pv-say[hidden]{display:none}.pv-say p{margin:0;flex:1 1 220px}.pv-say a,.pv-say button{font:inherit;font-weight:600;color:#16181d;background:#ffd84a;border:0;border-radius:8px;padding:8px 12px;text-decoration:none;cursor:pointer}.pv-say button{background:transparent;color:#fff;border:1px solid #6b7180}
html.pv-in{color-scheme:light dark;background:#fafaf8}html.pv-in body{margin:0;background:none}
@media(max-width:700px){.pv-wide{display:none}}
@media(prefers-color-scheme:dark){html.pv-in{background:#141518}.pv{--pv-bg:#1e2025;--pv-ink:#eeeff2;--pv-soft:#a9adb7;--pv-line:#3a3d45;--pv-link:#9db4ff}}
@media print{.pv-bar,.pv-say{display:none}}
`;

const bar = (inApp: boolean) =>
  `<nav class="pv-bar" aria-label="Preview"><span>Preview. Nothing here is live.</span><a href="#page-home"${inApp ? "" : ` aria-current="true"`}>The website</a><a href="#app"${inApp ? ` aria-current="true"` : ""}>Inside the app</a></nav>`;

function appFrame(app: AppPage[]): { index: string; viewer: string } {
  const groups = [...new Set(app.map((p) => p.group))].map((g) => ({ g, pages: app.filter((p) => p.group === g) }));
  return {
    index: `<main class="pv"><h1>Inside the app</h1><p>What an owner sees after signing up, and the console you run it from. The pages are the real ones. The businesses, people, reviews and numbers are made up, and buttons only say what they would do.</p>${groups
      .map((x) => `<h2>${esc(x.g)}</h2><ul class="pv-list">${x.pages.map((p) => `<li><a href="#${p.id}">${esc(p.label)}</a><span>${esc(p.note)}</span></li>`).join("")}</ul>`)
      .join("")}</main>`,
    viewer: `<main class="pv"><p><a href="#app">All pages</a></p><h1 id="pv-name"></h1><p id="pv-note"></p><div class="pv-pick"><select id="pv-sel" aria-label="Page">${groups
      .map((x) => `<optgroup label="${esc(x.g)}">${x.pages.map((p) => `<option value="${p.id}">${esc(p.label)}</option>`).join("")}</optgroup>`)
      .join("")}</select><a class="pv-btn" id="pv-prev">Back one</a><a class="pv-btn" id="pv-next">Next</a><button class="pv-btn pv-wide" id="pv-size" type="button">Phone size</button></div><div class="pv-stage" id="pv-stage"></div></main>`,
  };
}

/**
 * Runs inside each framed page, which is sandboxed: it can run this and nothing else, not open, send or save.
 * It passes on what was pressed (the page around it knows what that would do) and how tall the page is.
 */
const INSIDE = `addEventListener("click",(e)=>{
  const el=e.target.closest("a,button");
  if(!el)return;
  let key;
  if(el.tagName==="A"){const h=el.getAttribute("href")??"";if(h[0]==="#")return;key="GET "+h}
  else if(el.type==="submit"&&el.form)key=(el.form.getAttribute("method")||"get").toUpperCase()+" "+el.form.getAttribute("action");
  else key="BUTTON "+el.id;
  e.preventDefault();
  parent.postMessage({pvPressed:key},"*");
});
const tall=()=>parent.postMessage({pvTall:Math.ceil(document.body.getBoundingClientRect().height)},"*");
new ResizeObserver(tall).observe(document.body);tall();`;

export async function buildPreview(opts: { calls: boolean }): Promise<Preview> {
  const pages = sitePages(opts.calls);
  const app = await appPages();
  const files = siteAssets();
  const uri = (name: string) => `data:${files.get(name)!.type.split(";")[0]};base64,${files.get(name)!.body.toString("base64")}`;
  const pictures = Object.fromEntries([...files.keys()].filter((k) => k.endsWith(".svg")).map((k) => [k, uri(k)]));
  const css = files.get("site.css")!.body.toString().replace(/\/site\/archivo\.woff2\?v=\w+/, uri("archivo.woff2"));
  // The owner's pages share one stylesheet and the console another: each is in the file once.
  const styles = [...new Set(app.map((p) => p.style))];
  const inner = Object.fromEntries(app.map((p) => [p.id, { label: p.label, note: p.note, title: p.title, style: styles.indexOf(p.style), body: p.body, acts: p.acts }]));
  const json = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");

  const script = `{
const pages=${json(pages)},app=${json(inner)},styles=${json(styles)},pictures=${json(pictures)},site=${json(files.get("site.js")!.body.toString())},inside=${json(INSIDE)};
const bars=${json([bar(false), bar(true)])},index=${json(appFrame(app).index)},viewer=${json(appFrame(app).viewer)},order=Object.keys(app);
const $=(id)=>document.getElementById(id);
let now="",frame=null,phone=false;
const find=(h)=>pages[h]?h:pages[now]?.ids.includes(h)?now:Object.keys(pages).find((k)=>pages[k].ids.includes(h))??"page-home";
const say=document.createElement("div");
say.className="pv-say";say.hidden=true;
say.innerHTML='<p role="status"></p><a hidden>Show me</a><button type="button">Close</button>';
say.querySelector("button").addEventListener("click",()=>{say.hidden=true});
const pressed=(key)=>{
  const act=app[now]?.acts[key];
  if(!act)return;
  if(!act.say){location.hash=act.go;return}
  const a=say.querySelector("a");
  say.hidden=false;
  say.querySelector("p").textContent="In the real app this "+act.say;
  a.hidden=!act.go;
  if(act.go)a.setAttribute("href","#"+act.go);
};
addEventListener("message",(e)=>{
  if(!frame||e.source!==frame.contentWindow||!e.data)return;
  if(typeof e.data.pvPressed==="string")pressed(e.data.pvPressed);
  if(e.data.pvTall>0)frame.style.height=Math.min(e.data.pvTall,30000)+"px";
});
const paint=(inApp,markup)=>{
  $("site-css").disabled=inApp;
  document.documentElement.classList.toggle("pv-in",inApp);
  document.body.innerHTML=bars[inApp?1:0]+markup;
  document.body.append(say);
  say.hidden=true;frame=null;
};
const openApp=(id)=>{
  document.body.className="";
  if(id==="app"){document.title="Inside the app";return paint(true,index)}
  const p=app[id],i=order.indexOf(id);
  document.title=p.label+" (preview)";
  paint(true,viewer);
  $("pv-name").textContent=p.label;$("pv-note").textContent=p.note;
  const sel=$("pv-sel");sel.value=id;sel.addEventListener("change",()=>{location.hash=sel.value});
  $("pv-prev").setAttribute("href","#"+(order[i-1]??"app"));$("pv-next").setAttribute("href","#"+(order[i+1]??"app"));
  const size=()=>{$("pv-stage").classList.toggle("pv-phone",phone);$("pv-size").textContent=phone?"Full width":"Phone size"};
  $("pv-size").addEventListener("click",()=>{phone=!phone;size()});size();
  frame=document.createElement("iframe");
  frame.setAttribute("sandbox","allow-scripts");
  frame.setAttribute("title",p.label);
  frame.setAttribute("srcdoc","<!doctype html><html lang=en><head><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><title>Preview</title><style>"+styles[p.style]+"</style></head><body>"+p.body+"<script>"+inside+"</"+"script></body></html>");
  $("pv-stage").append(frame);
};
const openSite=(k)=>{
  const p=pages[k];
  document.title=p.title;document.body.className=p.top;
  paint(false,p.markup.replace(/\\/site\\/([\\w.-]+)\\?v=\\w+/g,(m,n)=>pictures[n]??m));
  const s=document.createElement("script");s.textContent=site;document.body.append(s);
};
const go=()=>{
  const h=decodeURIComponent(location.hash.slice(1)),k=h==="app"||app[h]?h:find(h);
  if(k!==now){
    now=k;
    if(k==="app"||app[k])openApp(k);else openSite(k);
    scrollTo(0,0);
  }
  if(h&&h!==k)$(h)?.scrollIntoView();else scrollTo(0,0);
};
addEventListener("hashchange",go);
document.addEventListener("submit",(e)=>{if(e.target.id==="signup"){e.preventDefault();location.hash="page-signup"}});
go();
}`;

  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Profile Pilot preview</title>
<meta name="claude:search" content="Click-through preview of Profile Pilot: the marketing website (home page with a working text-message demo, how it works, pricing, questions, sign-up, terms, privacy) and the app itself (setup steps, history, QR card, account, cancel, operator console with made-up customers). Also called landing page, website mock-up, product demo, admin console.">
<style id="site-css">${css}</style><style>${FRAME_CSS}</style></head><body><noscript>This preview needs JavaScript.</noscript>
<script>${script.replace(/<\/script/g, "<\\/script")}</script></body></html>
`;
  return { html, pages, app, script };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = process.argv.includes("--out") ? process.argv[process.argv.indexOf("--out") + 1]! : "preview";
  const { html, pages, app } = await buildPreview({ calls: !process.argv.includes("pilot") });
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "index.html"), html);
  console.log(`${join(out, "index.html")}: ${Object.keys(pages).length} site pages, ${app.length} app pages, ${Math.round(Buffer.byteLength(html) / 1024)} KB`);
  process.exit(0); // the in-process databases would keep it open
}
