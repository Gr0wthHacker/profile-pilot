import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { SCENES, sceneSvg } from "./scenes.js";

/**
 * The marketing site's own files: stylesheet, script, font, icons, the share picture and the drawn
 * example photos. Read once at start, compressed once, and served under /site/ with a content hash
 * in the address so browsers can keep them for a year.
 */
export type Asset = { body: Buffer; type: string; hash: string; br?: Buffer; gz?: Buffer };

const TYPES: Record<string, string> = {
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  woff2: "font/woff2",
};

const FILES = ["site.css", "site.js", "print.js", "forms.js", "archivo.woff2", "favicon.svg", "apple-touch-icon.png", "og.png"];

/** public/site next to package.json: the same place from src/ (tsx, vitest) and dist/ (production). */
function publicDir(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(dir, "package.json"))) {
    const up = dirname(dir);
    if (up === dir) throw new Error("public/site not found");
    dir = up;
  }
  return join(dir, "public", "site");
}

function asset(name: string, body: Buffer): Asset {
  const ext = name.split(".").pop() ?? "";
  const text = ext === "css" || ext === "js" || ext === "svg";
  return {
    body,
    type: TYPES[ext] ?? "application/octet-stream",
    hash: createHash("sha256").update(body).digest("hex").slice(0, 10),
    ...(text ? { br: brotliCompressSync(body), gz: gzipSync(body) } : {}),
  };
}

let cache: Map<string, Asset> | undefined;

export function siteAssets(): Map<string, Asset> {
  if (cache) return cache;
  const dir = publicDir();
  const m = new Map<string, Asset>();
  for (const s of SCENES) m.set(`job-${s}.svg`, asset(`job-${s}.svg`, Buffer.from(sceneSvg(s))));
  for (const f of FILES) if (f !== "site.css") m.set(f, asset(f, readFileSync(join(dir, f))));
  // The stylesheet names the font, so give it the hashed address too.
  const css = readFileSync(join(dir, "site.css"), "utf8").replace("/site/archivo.woff2", `/site/archivo.woff2?v=${m.get("archivo.woff2")!.hash}`);
  m.set("site.css", asset("site.css", Buffer.from(css)));
  cache = m;
  return m;
}

/** Address of a site file, with its hash. */
export function assetUrl(name: string): string {
  const a = siteAssets().get(name);
  if (!a) throw new Error(`Unknown site file: ${name}`);
  return `/site/${name}?v=${a.hash}`;
}

/** Picks brotli or gzip when the browser takes it. */
export function encodingFor(accept: unknown): "br" | "gzip" | null {
  const a = String(accept ?? "");
  return /\bbr\b/.test(a) ? "br" : /\bgzip\b/.test(a) ? "gzip" : null;
}

/** A page's HTML, compressed for this browser. For pages that don't repeat back anything the visitor typed. */
export function compressHtml(accept: unknown, html: string): { body: string | Buffer; encoding: string | null } {
  const encoding = encodingFor(accept);
  if (encoding === "br") return { body: brotliCompressSync(html, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }), encoding };
  if (encoding === "gzip") return { body: gzipSync(html), encoding };
  return { body: html, encoding };
}
