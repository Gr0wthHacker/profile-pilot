/**
 * The whole public site as one self-contained HTML file, to look at or share before anything is
 * deployed. Links work between pages; sign-up and sign-in only say what they would do.
 *   npm run preview:site            writes preview/index.html
 *   npm run preview:site -- pilot   the same with Pilot + Calls switched off
 */
import { mkdirSync, writeFileSync } from "node:fs";
import type { AppContext } from "../src/context.js";
import { loadConfig } from "../src/config.js";
import { privacyPage, termsPage } from "../src/web/legal.js";
import { siteAssets } from "../src/web/site/assets.js";
import { callsPage, checkEmailPage, guidePage, homePage, howPage, plainPage, pricingPage, questionsPage, startPage } from "../src/web/site/pages.js";
import { siteFacts } from "../src/web/site/routes.js";
import { html } from "../src/web/views.js";

const calls = !process.argv.includes("pilot");
const f = siteFacts({ config: loadConfig({ CALLS_TIER_ENABLED: String(calls), PUBLIC_BASE_URL: "https://profilepilot.example" }) } as AppContext);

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
  "/signup": checkEmailPage(f).replace("</h1>", "</h1><p><strong>This is a preview, so nothing was sent and no account was made.</strong> On the real site you'd see this:</p>"),
  "/login": plainPage(f, "/login", "Sign in", "", html`<h1>Sign in</h1><p>On the real site this goes to Google's sign-in. It isn't connected in this preview.</p><a class="btn" href="/">Back to the site</a>`),
};

const slug = (path: string) => `page-${path === "/" ? "home" : path.slice(1)}`;
const pages = Object.fromEntries(
  Object.entries(docs).map(([path, doc]) => {
    const body = /<body class="([^"]*)">([\s\S]*)<\/body>/.exec(doc)!;
    const markup = body[2]!
      .replace(/<script src=[^>]*><\/script>/, "")
      .replace(/href="(\/[a-z-]*)(#[\w-]+)?"/g, (_m, p: string, h?: string) => `href="${h ?? `#${slug(p)}`}"`);
    return [slug(path), { title: /<title>([^<]*)</.exec(doc)![1]!.replace(/&#39;/g, "'").replace(/&amp;/g, "&"), top: body[1], markup, ids: [...markup.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]) }];
  }),
);

const files = siteAssets();
const uri = (name: string) => `data:${files.get(name)!.type.split(";")[0]};base64,${files.get(name)!.body.toString("base64")}`;
const pictures = Object.fromEntries([...files.keys()].filter((k) => k.endsWith(".svg")).map((k) => [k, uri(k)]));
const css = files.get("site.css")!.body.toString().replace(/\/site\/archivo\.woff2\?v=\w+/, uri("archivo.woff2"));
const json = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");

const router = `{
const pages=${json(pages)},pictures=${json(pictures)},site=${json(files.get("site.js")!.body.toString())};
let now="";
const find=(h)=>pages[h]?h:pages[now]?.ids.includes(h)?now:Object.keys(pages).find((k)=>pages[k].ids.includes(h))??"page-home";
const go=()=>{
  const h=decodeURIComponent(location.hash.slice(1)),k=find(h);
  if(k!==now){
    now=k;const p=pages[k];
    document.title=p.title;document.body.className=p.top;
    document.body.innerHTML=p.markup.replace(/\\/site\\/([\\w.-]+)\\?v=\\w+/g,(m,n)=>pictures[n]??m);
    const s=document.createElement("script");s.textContent=site;document.body.append(s);
    scrollTo(0,0);
  }
  if(h&&h!==k)document.getElementById(h)?.scrollIntoView();else scrollTo(0,0);
};
addEventListener("hashchange",go);
document.addEventListener("submit",(e)=>{if(e.target.id==="signup"){e.preventDefault();location.hash="page-signup"}});
go();
}`;

const out = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Profile Pilot site preview</title>
<meta name="claude:search" content="Click-through preview of the Profile Pilot marketing website: home page with a working text-message demo, how it works, missed calls, pricing, questions, sign-up form, terms and privacy. Yellow, white and pink job-paperwork look. Also called landing page, website mock-up, product site.">
<style>${css}</style></head><body><noscript>This preview needs JavaScript.</noscript>
<script>${router.replace(/<\/script/g, "<\\/script")}</script></body></html>
`;
mkdirSync("preview", { recursive: true });
writeFileSync("preview/index.html", out);
console.log(`preview/index.html: ${Object.keys(pages).length} pages, ${Math.round(out.length / 1024)} KB`);
