import { readFileSync } from "node:fs";

/**
 * Just enough of a page to run public/site/site.js: the elements of our own HTML, plain selectors, events and focus.
 * It lays nothing out and knows no styles. For checking what the script does, not how anything looks.
 */

const VOID = new Set(["meta", "link", "input", "img", "br"]);
const text = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

type Handler = (e: Record<string, unknown>) => void;

export class El {
  attrs = new Map<string, string>();
  nodes: Array<El | string> = [];
  parent: El | null = null;
  dataset: Record<string, string> = {};
  handlers = new Map<string, Handler[]>();
  scrollTop = 0;
  scrollHeight = 0;
  constructor(
    readonly tag: string,
    readonly doc: Doc,
  ) {}
  // What a script reads and sets as properties.
  get id() { return this.attrs.get("id") ?? ""; }
  set id(v: string) { this.attrs.set("id", v); }
  get className() { return this.attrs.get("class") ?? ""; }
  set className(v: string) { this.attrs.set("class", v); }
  get value() { return this.attrs.get("value") ?? (this.tag === "select" ? (this.querySelector("option")?.value ?? "") : ""); }
  set value(v: string) { this.attrs.set("value", v); }
  get checked() { return this.attrs.has("checked"); }
  get hidden() { return this.attrs.has("hidden"); }
  set hidden(v: boolean) { if (v) this.attrs.set("hidden", ""); else this.attrs.delete("hidden"); }
  get open() { return this.attrs.has("open"); }
  set open(v: boolean) { if (v) this.attrs.set("open", ""); else this.attrs.delete("open"); }
  get children(): El[] { return this.nodes.filter((n): n is El => n instanceof El); }
  get parentElement() { return this.parent; }
  get textContent(): string { return this.nodes.map((n) => (typeof n === "string" ? n : n.textContent)).join(""); }
  set textContent(v: string) { this.nodes = [v]; }
  get classList() {
    const set = () => new Set(this.className.split(/\s+/).filter(Boolean));
    const save = (s: Set<string>) => (this.className = [...s].join(" "));
    return {
      add: (c: string) => save(set().add(c)),
      contains: (c: string) => set().has(c),
      toggle: (c: string, on?: boolean) => {
        const s = set();
        if (on ?? !s.has(c)) s.add(c);
        else s.delete(c);
        save(s);
      },
    };
  }
  setAttribute(k: string, v: string) { this.attrs.set(k, v); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  removeAttribute(k: string) { this.attrs.delete(k); }

  private adopt(list: Array<El | string>) {
    for (const n of list) if (n instanceof El) { n.remove(); n.parent = this; }
    return list;
  }
  append(...list: Array<El | string>) { this.nodes.push(...this.adopt(list)); }
  prepend(...list: Array<El | string>) { this.nodes.unshift(...this.adopt(list)); }
  replaceChildren(...list: Array<El | string>) {
    for (const c of this.children) { if (c.contains(this.doc.activeElement)) this.doc.activeElement = this.doc.body; c.parent = null; }
    this.nodes = [];
    this.append(...list);
  }
  remove() {
    if (!this.parent) return;
    if (this.contains(this.doc.activeElement)) this.doc.activeElement = this.doc.body;
    this.parent.nodes = this.parent.nodes.filter((n) => n !== this);
    this.parent = null;
  }
  cloneNode(): El {
    const c = new El(this.tag, this.doc);
    c.attrs = new Map(this.attrs);
    c.append(...this.nodes.map((n) => (n instanceof El ? n.cloneNode() : n)));
    return c;
  }
  contains(o: El | null): boolean { for (let e = o; e; e = e.parent) if (e === this) return true; return false; }

  matches(selector: string): boolean {
    const m = /^([a-z][a-z0-9]*)?((?:[#.][\w-]+)*)(:checked)?$/.exec(selector);
    if (!m) throw new Error(`selector ${selector} isn't supported here`);
    if (m[1] && m[1] !== this.tag) return false;
    if (m[3] && !this.checked) return false;
    return (m[2]!.match(/[#.][\w-]+/g) ?? []).every((p) => (p[0] === "#" ? this.id === p.slice(1) : this.classList.contains(p.slice(1))));
  }
  querySelectorAll(selector: string): El[] {
    const [last, ...above] = selector.split(" ").reverse() as [string, ...string[]];
    const under = (e: El) => {
      let at = e.parent;
      for (const s of above) { while (at && !at.matches(s)) at = at.parent; if (!at) return false; at = at.parent; }
      return true;
    };
    const out: El[] = [];
    const walk = (e: El) => { for (const c of e.children) { if (c.matches(last) && under(c)) out.push(c); walk(c); } };
    walk(this);
    return out;
  }
  querySelector(selector: string): El | null { return this.querySelectorAll(selector)[0] ?? null; }
  closest(selector: string): El | null { for (let e: El | null = this; e; e = e.parent) if (e.matches(selector)) return e; return null; }

  addEventListener(type: string, fn: Handler) { this.handlers.set(type, [...(this.handlers.get(type) ?? []), fn]); }
  /** Fires here and on everything around it, the way events bubble. */
  fire(type: string, more: Record<string, unknown> = {}) {
    for (let e: El | null = this; e; e = e.parent) for (const fn of e.handlers.get(type) ?? []) fn({ target: this, preventDefault() {}, ...more });
  }
  focus() { this.doc.activeElement = this; }
  select() {}
  scrollTo() {}
  scrollIntoView() {}
}

export class Doc extends El {
  activeElement: El = this;
  body: El = this;
  constructor() { super("document", undefined as never); (this as { doc: Doc }).doc = this; }
  get documentElement() { return this.querySelector("html")!; }
  getElementById(id: string) { return this.querySelector(`#${id}`); }
  createElement(tag: string) { return new El(tag, this); }
}

export function parse(page: string): Doc {
  const doc = new Doc();
  let at: El = doc;
  for (const [, comment, close, tag, attrs, self, words] of page.matchAll(/<(?:(![^>]*)|(\/)?([a-zA-Z][\w-]*)((?:\s+[\w:-]+(?:="[^"]*")?)*)\s*(\/)?)>|([^<]+)/g)) {
    if (comment) continue;
    if (words !== undefined) { at.nodes.push(text(words)); continue; }
    if (close) { at = at.closest(tag!)?.parent ?? at; continue; }
    const e = doc.createElement(tag!);
    for (const [, k, v] of attrs!.matchAll(/([\w:-]+)(?:="([^"]*)")?/g)) e.attrs.set(k!, text(v ?? ""));
    at.append(e);
    if (!self && !VOID.has(tag!)) at = e;
  }
  doc.body = doc.querySelector("body")!;
  doc.activeElement = doc.body;
  return doc;
}

/** The page with its script running. Waits are skipped: `settle()` runs whatever the script put off. */
export function run(page: string, opts: { hash?: string } = {}) {
  const doc = parse(page);
  let later: Array<() => void> = [];
  const win = new El("window", doc);
  const js = readFileSync("public/site/site.js", "utf8");
  new Function("document", "location", "matchMedia", "addEventListener", "setTimeout", "clearTimeout", js)(
    doc,
    { hash: opts.hash ?? "" },
    () => ({ matches: false }),
    win.addEventListener.bind(win),
    (fn: () => void) => later.push(fn),
    () => undefined,
  );
  const settle = () => {
    while (later.length) {
      const now = later;
      later = [];
      for (const fn of now) fn();
    }
  };
  settle();
  const $ = (id: string) => doc.getElementById(id)!;
  return {
    settle,
    doc,
    win,
    $,
    buttons: () => $("chips").children.map((b) => b.textContent),
    press: (label: string) => {
      const b = $("chips").children.find((x) => x.textContent === label);
      if (!b) throw new Error(`no button ${label}: ${$("chips").textContent}`);
      b.focus();
      b.fire("click");
      settle();
    },
    say: (words: string) => {
      $("say-text").value = words;
      $("say").fire("submit");
      settle();
    },
    /** The last text on the phone, without the name read out to screen readers. */
    last: () => $("thread").querySelectorAll(".msg").at(-1)!.nodes.slice(1).map((n) => (typeof n === "string" ? n : n.textContent)).join(""),
  };
}
