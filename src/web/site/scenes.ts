import type { SceneName } from "./content.js";

/**
 * Example job photos, drawn rather than photographed: there are no real customers yet and the
 * site doesn't pretend otherwise. 640 x 480, light from the top left, one flat shadow each.
 */

const rows = <T,>(n: number, f: (i: number) => T): string => Array.from({ length: n }, (_, i) => f(i)).join("");

function heater(): string {
  const block = (x: number, y: number) => `<rect x="${x}" y="${y}" width="126" height="54" fill="#d5d3cc"/><path d="M${x} ${y + 54}v-54h126" fill="none" stroke="#e6e4de" stroke-width="3"/>`;
  return `
<defs>
<linearGradient id="he-w" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#cfcdc6"/><stop offset="1" stop-color="#b3b1aa"/></linearGradient>
<linearGradient id="he-b" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#fbfbfa"/><stop offset=".72" stop-color="#e9eaeb"/><stop offset="1" stop-color="#c9ccd0"/></linearGradient>
<linearGradient id="he-c" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#8f4a22"/><stop offset=".35" stop-color="#f0a672"/><stop offset="1" stop-color="#a4552a"/></linearGradient>
<linearGradient id="he-f" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#8d8b86"/><stop offset="1" stop-color="#6f6d69"/></linearGradient>
</defs>
<rect width="640" height="480" fill="url(#he-w)"/>
${rows(7, (r) => rows(6, (c) => block(c * 132 - (r % 2 ? 66 : 0), r * 60 - 4)))}
<rect width="640" height="480" fill="url(#he-w)" opacity=".38"/>
<path d="M0 418h640v62H0z" fill="url(#he-f)"/><path d="M0 418h640v5H0z" fill="#5d5b57"/>
<path d="M352 0h36v78h-36z" fill="#d9dcdf"/><path d="M376 0h12v78h-12z" fill="#b2b6bb"/><path d="M344 70h52v14h-52z" fill="#c3c7cb"/>
<path d="M282 96h196v240H282z" fill="#000" opacity=".2"/>
<rect x="262" y="78" width="196" height="238" rx="10" fill="url(#he-b)"/>
<rect x="262" y="78" width="196" height="238" rx="10" fill="none" stroke="#aeb2b7" stroke-width="2"/>
<path d="M274 92h172" stroke="#fff" stroke-width="4" stroke-linecap="round"/>
<path d="M270 276h180" stroke="#c4c8cc" stroke-width="2"/>
<rect x="318" y="196" width="84" height="46" rx="5" fill="#22262c"/><rect x="326" y="204" width="50" height="30" rx="2" fill="#0f2f3a"/>
<path d="M333 212v15M339 212h9v7h-9v8h9M354 212v15h9v-15zM369 211h4v4h-4z" fill="none" stroke="#7fe3ee" stroke-width="2.2"/>
<circle cx="389" cy="211" r="4" fill="#8d949c"/><circle cx="389" cy="227" r="4" fill="#58c77b"/>
<g><path d="M296 316v102M330 316v102" stroke="#000" stroke-width="13" opacity=".16" transform="translate(12 4)"/>
<rect x="289" y="312" width="13" height="112" fill="url(#he-c)"/><rect x="323" y="312" width="13" height="112" fill="url(#he-c)"/>
<rect x="285" y="322" width="21" height="12" rx="2" fill="#b9692f"/><rect x="319" y="322" width="21" height="12" rx="2" fill="#b9692f"/>
<rect x="286" y="356" width="19" height="22" rx="3" fill="#d6b04a"/><rect x="320" y="356" width="19" height="22" rx="3" fill="#d6b04a"/>
<rect x="272" y="362" width="25" height="9" rx="4" fill="#c5281c"/><rect x="331" y="362" width="25" height="9" rx="4" fill="#1f4fc0"/></g>
<rect x="420" y="312" width="10" height="112" fill="#e4c02c"/><rect x="427" y="312" width="3" height="112" fill="#b8961a"/><rect x="414" y="350" width="22" height="20" rx="3" fill="#d6b04a"/><rect x="432" y="356" width="26" height="8" rx="4" fill="#d9a800"/>
<rect x="366" y="312" width="12" height="70" fill="#f2f2f0"/><rect x="375" y="312" width="3" height="70" fill="#cfcfca"/>
<path d="M60 170h96v120H60z" fill="#000" opacity=".14"/><rect x="50" y="160" width="96" height="120" rx="4" fill="#9aa0a7"/><rect x="58" y="168" width="80" height="104" rx="2" fill="#aab0b7"/><circle cx="130" cy="222" r="4" fill="#5e646b"/>
<path d="M98 280v140" stroke="#8b9198" stroke-width="12"/><path d="M95 280v140" stroke="#b7bcc2" stroke-width="3"/>
<path d="M512 424c2-34 6-52 6-64h60c0 12 4 30 6 64z" fill="#c22f22"/><path d="M548 360h30c0 12 4 30 6 64h-34z" fill="#9b2319"/><path d="M520 362c4-34 52-34 56 0" fill="none" stroke="#3a3d42" stroke-width="5"/><path d="M516 392h64" stroke="#e2685d" stroke-width="3"/>`;
}

function condenser(): string {
  return `
<defs>
<linearGradient id="co-s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#8ec4ea"/><stop offset="1" stop-color="#d9ecf7"/></linearGradient>
<linearGradient id="co-b" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#d7dadc"/><stop offset="1" stop-color="#9ca2a8"/></linearGradient>
<linearGradient id="co-g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#79a94e"/><stop offset="1" stop-color="#4f7f33"/></linearGradient>
</defs>
<rect width="640" height="480" fill="url(#co-s)"/>
<path d="M470 0h170v300H470z" fill="#cfe5f3"/>
<path d="M480 300c10-70 40-96 74-96 22-30 60-30 86-8v196H480z" fill="#6f9e63"/><path d="M540 380V300c6-46 34-66 100-70v150z" fill="#5b8a50"/>
<rect x="0" y="0" width="482" height="352" fill="#eef0ee"/>
${rows(13, (i) => `<path d="M0 ${i * 27 + 24}h482" stroke="#c9cdcc" stroke-width="3"/><path d="M0 ${i * 27 + 27}h482" stroke="#fff" stroke-width="2"/>`)}
<rect x="474" y="0" width="14" height="352" fill="#fff"/><rect x="484" y="0" width="5" height="352" fill="#c6cac9"/>
<rect x="56" y="34" width="150" height="150" fill="#fff"/><rect x="68" y="46" width="126" height="126" fill="#5d86a3"/><path d="M68 46h126L68 150z" fill="#8fb4cc"/><path d="M131 46v126M68 109h126" stroke="#fff" stroke-width="7"/><rect x="48" y="182" width="166" height="12" fill="#fff"/><rect x="48" y="192" width="166" height="5" fill="#c9cdcc"/>
<rect x="0" y="346" width="482" height="30" fill="#a3a099"/>
<path d="M0 366h640v114H0z" fill="url(#co-g)"/>
${rows(40, (i) => `<path d="M${i * 16 + 4} ${382 + ((i * 37) % 80)}l3-12 4 11" stroke="#8fbb62" stroke-width="2" fill="none"/>`)}
<path d="M196 430l268 0 44 26-340 0z" fill="#3e6528" opacity=".55"/>
<path d="M192 408h260l22 24H170z" fill="#d2cfc8"/><path d="M170 432h304v14H170z" fill="#aaa79f"/>
<rect x="208" y="186" width="228" height="224" rx="8" fill="url(#co-b)"/>
${rows(11, (i) => `<path d="M222 ${214 + i * 16}h200" stroke="#6f767d" stroke-width="6"/><path d="M222 ${218 + i * 16}h200" stroke="#e8eaec" stroke-width="2"/>`)}
<rect x="208" y="186" width="16" height="224" rx="4" fill="#e3e6e8"/><rect x="420" y="186" width="16" height="224" rx="4" fill="#8f969d"/>
<rect x="200" y="172" width="244" height="24" rx="6" fill="#f1f2f3"/><rect x="200" y="188" width="244" height="8" rx="3" fill="#b9bec3"/>
<ellipse cx="322" cy="172" rx="96" ry="15" fill="#2c3137"/>${[88, 70, 52, 34, 16].map((r) => `<ellipse cx="322" cy="171" rx="${r}" ry="${(r * 0.15).toFixed(1)}" fill="none" stroke="#9aa1a8" stroke-width="2.4"/>`).join("")}
<rect x="352" y="352" width="58" height="34" rx="3" fill="#fff"/><path d="M360 362h42M360 370h30M360 378h36" stroke="#8a9198" stroke-width="3"/>
<path d="M436 300h44v-60h12" fill="none" stroke="#2b2f34" stroke-width="13"/><path d="M436 322h58v-82" fill="none" stroke="#c0743f" stroke-width="7"/>
<rect x="482" y="214" width="40" height="56" rx="3" fill="#b9bfc5"/><rect x="487" y="219" width="30" height="46" rx="2" fill="#d4d8dc"/><rect x="498" y="232" width="8" height="18" rx="2" fill="#c5281c"/>
<path d="M20 446h140l12 12H20z" fill="#3e6528" opacity=".5"/><circle cx="58" cy="420" r="30" fill="#3f6b34"/><circle cx="104" cy="416" r="34" fill="#477639"/><circle cx="84" cy="402" r="28" fill="#588846"/><circle cx="74" cy="394" r="13" fill="#77a85c"/>`;
}

function panel(): string {
  const breaker = (x: number, y: number, on: boolean, w = 74) =>
    `<rect x="${x}" y="${y}" width="${w}" height="20" rx="2" fill="#24272c"/><rect x="${x + (on ? w - 34 : 8)}" y="${y + 4}" width="26" height="12" rx="2" fill="#4a4f57"/><path d="M${x + (on ? w - 34 : 8) + 3} ${y + 7}h20" stroke="#8b929b" stroke-width="2"/>`;
  return `
<defs>
<linearGradient id="pa-w" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#e8dcc8"/><stop offset="1" stop-color="#cdbfa8"/></linearGradient>
<linearGradient id="pa-m" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#c4c9ce"/><stop offset="1" stop-color="#a1a7ae"/></linearGradient>
</defs>
<rect width="640" height="480" fill="url(#pa-w)"/>
${[54, 236, 420, 602].map((x) => `<rect x="${x - 26}" width="52" height="480" fill="#d9b98a"/><rect x="${x + 14}" width="12" height="480" fill="#bf9c6c"/><path d="M${x - 14} 0c6 120-4 240 2 480M${x + 2} 0c-6 160 6 300 0 480" stroke="#c9a673" stroke-width="2" fill="none"/>`).join("")}
<path d="M250 0v64M282 0v64M316 0v64M350 0v64M384 0v64" stroke="#000" opacity=".18" stroke-width="13" transform="translate(8 0)"/>
${[
  ["#f2f2ee", 250],
  ["#e9c93a", 282],
  ["#f2f2ee", 316],
  ["#e07b25", 350],
  ["#e9c93a", 384],
]
  .map(([c, x]) => `<path d="M${x} 0v66" stroke="${c}" stroke-width="12"/><path d="M${Number(x) - 3} 0v66" stroke="#fff" opacity=".5" stroke-width="3"/>`)
  .join("")}
<path d="M176 72h300v372H176z" fill="#000" opacity=".22"/>
<rect x="160" y="56" width="300" height="372" rx="5" fill="url(#pa-m)"/><rect x="172" y="68" width="276" height="348" rx="3" fill="#8b9199"/><rect x="184" y="80" width="252" height="324" rx="2" fill="#d6dade"/>
<rect x="268" y="94" width="84" height="40" rx="3" fill="#24272c"/><rect x="292" y="102" width="36" height="24" rx="3" fill="#4a4f57"/><path d="M298 110h24M298 116h24" stroke="#aab1b9" stroke-width="2"/><rect x="276" y="138" width="68" height="13" fill="#fff"/><path d="M284 145h52" stroke="#5d646c" stroke-width="3"/>
${rows(9, (i) => breaker(232, 162 + i * 25, true) + breaker(314, 162 + i * 25, false) + `<rect x="192" y="${164 + i * 25}" width="35" height="16" fill="#fff"/><path d="M196 ${172 + i * 25}h${18 + ((i * 7) % 11)}" stroke="#1f3fbf" stroke-width="2.6"/><rect x="393" y="${164 + i * 25}" width="35" height="16" fill="#fff"/><path d="M397 ${172 + i * 25}h${16 + ((i * 5) % 12)}" stroke="#1f3fbf" stroke-width="2.6"/>`)}
<path d="M460 60l116 34v322l-116 8z" fill="#aab0b7"/><path d="M472 76l92 28v296l-92 8z" fill="#bcc2c8"/>
<path d="M486 128l64 18v176l-64 4z" fill="#fff"/>${rows(9, (i) => `<path d="M494 ${148 + i * 19}l48 ${9 - i}" stroke="#8b929b" stroke-width="3"/>`)}
<path d="M456 90h8v24h-8zM456 366h8v24h-8z" fill="#6d747c"/>`;
}

function roof(): string {
  const courses = 9;
  const shingles = rows(courses, (r) => {
    const y0 = 92 + r * 24;
    const inset = 150 - r * 13.5;
    const x0 = 40 + inset;
    const x1 = 600 - inset * 0.62;
    const n = 15;
    const w = (x1 - x0) / n;
    return `<path d="M${x0} ${y0}H${x1}l8 24H${x0 - 13}z" fill="${r % 2 ? "#454a52" : "#3d4249"}"/>${rows(n, (i) => `<path d="M${(x0 + i * w - (r % 2 ? w / 2 : 0)).toFixed(1)} ${y0 + 2}h${(w - 3).toFixed(1)}v20h-${(w - 3).toFixed(1)}z" fill="${["#4d535c", "#3b4047", "#565c66", "#454a52"][(i * 7 + r * 5) % 4]}"/>`)}<path d="M${x0 - 13} ${y0 + 23}H${x1 + 8}" stroke="#262a2f" stroke-width="3"/>`;
  });
  return `
<defs>
<linearGradient id="ro-s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#5fa8e0"/><stop offset="1" stop-color="#d4eaf8"/></linearGradient>
<clipPath id="ro-c"><path d="M188 92h326l92 216H46z"/></clipPath>
</defs>
<rect width="640" height="480" fill="url(#ro-s)"/>
<path d="M430 60c10-22 40-22 50-6 20-6 36 6 34 20h-96c-6-8 2-16 12-14z" fill="#fff" opacity=".9"/><path d="M60 50c8-16 30-16 38-4 14-4 26 4 24 14H50c-4-6 2-12 10-10z" fill="#fff" opacity=".8"/>
<path d="M0 300c40-50 80-50 110 0v150H0zM550 450V280c30-60 60-60 90-40v210z" fill="#5d8f55"/>
<rect x="74" y="304" width="500" height="150" fill="#f0e9dc"/>${rows(6, (i) => `<path d="M74 ${326 + i * 22}h500" stroke="#d8cfbe" stroke-width="3"/>`)}
<path d="M74 304h500v22H74z" fill="#000" opacity=".2"/>
<rect x="150" y="344" width="86" height="76" fill="#fff"/><rect x="158" y="352" width="70" height="60" fill="#5e84a0"/><path d="M158 352h70l-70 52z" fill="#8bb0c8"/><path d="M193 352v60" stroke="#fff" stroke-width="5"/>
<rect x="300" y="338" width="64" height="116" fill="#fff"/><rect x="307" y="345" width="50" height="109" fill="#a43a2a"/><rect x="314" y="354" width="36" height="34" fill="#bd5443"/><circle cx="350" cy="404" r="4" fill="#e7c65a"/>
<g clip-path="url(#ro-c)"><path d="M188 92h326l92 216H46z" fill="#3d4249"/>${shingles}<path d="M188 92h326l92 216H400z" fill="#000" opacity=".08"/></g>
<path d="M182 84h338v12H182z" fill="#2f3339"/>${rows(14, (i) => `<path d="M${182 + i * 24.2} 82h22v13h-22z" fill="${i % 2 ? "#4d535c" : "#434850"}"/>`)}
<path d="M224 40h54v82h-54z" fill="#a8523d"/><path d="M262 40h16v82h-16z" fill="#83402f"/>${rows(5, (i) => `<path d="M224 ${54 + i * 14}h54" stroke="#c98470" stroke-width="2"/>`)}<path d="M216 32h70v12h-70z" fill="#cfcac0"/><path d="M220 118h62v10h-62z" fill="#8f959c"/>
<path d="M40 304h572v14H40z" fill="#fbfbf9"/><path d="M40 314h572v6H40z" fill="#b9bdc0"/><path d="M584 318v136" stroke="#e4e6e6" stroke-width="12"/><path d="M588 318v136" stroke="#b4b8bb" stroke-width="4"/>
<path d="M0 446h640v34H0z" fill="#6c9d4a"/><path d="M280 446h110l50 34H250z" fill="#c9c5bc"/>
<g stroke-linecap="round"><path d="M470 462l-22-222M512 462l-22-222" stroke="#000" opacity=".2" stroke-width="7" transform="translate(12 3)"/><path d="M470 462l-22-222M512 462l-22-222" stroke="#e8b321" stroke-width="7"/>${rows(10, (i) => `<path d="M${(450.4 + i * 2.1).toFixed(1)} ${262 + i * 21}h42" stroke="#c4c9cd" stroke-width="5"/>`)}</g>`;
}

function patio(): string {
  const stone = (x: number, y: number, w: number, h: number, c: string) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="3" fill="${c}"/>`;
  const tones = ["#cdb9a0", "#bfa98f", "#d8c7b0", "#b39c83", "#c6b197"];
  // Rows get taller and stones wider toward the viewer, so the patio lies flat.
  let y = 270;
  const pavers = rows(9, (r) => {
    const h = 8 + r * 4.6;
    const k = 0.42 + r * 0.17;
    let x = 320 - 780 * k - (r % 2 ? 30 * k : 0);
    let out = "";
    let i = 0;
    while (x < 660) {
      const w = [92, 62, 116, 78][(i + r) % 4]! * k;
      if (x + w > -20) out += stone(+x.toFixed(1), +y.toFixed(1), +(w - 2 - k * 2).toFixed(1), +(h - 1.5 - k).toFixed(1), tones[(i * 3 + r * 2) % 5]!);
      x += w;
      i++;
    }
    y += h;
    return out;
  });
  const leaf = (cx: number, cy: number, r: number, c: string) => `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${c}"/>`;
  return `
<defs>
<linearGradient id="pt-s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffd9a0"/><stop offset="1" stop-color="#fff0d2"/></linearGradient>
<linearGradient id="pt-l" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#3a2410" stop-opacity=".22"/></linearGradient>
</defs>
<rect width="640" height="480" fill="url(#pt-s)"/>
<path d="M0 120c70-50 130-40 180-6 60-50 150-50 210 0 60-44 170-50 250 6v90H0z" fill="#a9bd7a"/><path d="M0 150c90-40 170-20 220 0 80-36 200-34 280 0 50-24 100-20 140-6v70H0z" fill="#8aa55d"/>
<path d="M0 134h640v96H0z" fill="#a9764a"/>${rows(20, (i) => `<path d="M${i * 33} 128h29v104h-29z" fill="${i % 3 ? "#b8845a" : "#ad794e"}"/><path d="M${i * 33 + 25} 128h4v104h-4z" fill="#8a5b36"/>`)}<path d="M0 146h640v8H0zM0 206h640v8H0z" fill="#96653d"/>
<path d="M0 222h640v36H0z" fill="#5b3b25"/><path d="M0 222h640v8H0z" fill="#3f2817"/>
${rows(11, (i) => {
  const x = 28 + i * 60;
  const kind = i % 3;
  return kind === 0
    ? leaf(x, 224, 25, "#4a7a38") + leaf(x - 9, 216, 14, "#66994c")
    : kind === 1
      ? `<path d="M${x} 246q-26-28-30-52M${x} 246q-10-36-8-62M${x} 246q12-36 12-60M${x} 246q26-26 32-46" stroke="#7d9b46" stroke-width="5" fill="none" stroke-linecap="round"/>`
      : leaf(x, 230, 19, "#5b8c45") + [[-10, -8], [6, -12], [12, 2], [-3, 4]].map(([a, b]) => leaf(x + a!, 230 + b!, 5, "#8b5cc0")).join("");
})}
<path d="M0 258h640v222H0z" fill="#8f7a64"/>${pavers}
<path d="M0 252h640v15H0z" fill="#ded3c2"/><path d="M0 264h640v5H0z" fill="#8f7f6c"/>
<path d="M0 258h640v222H0z" fill="url(#pt-l)"/>
<path d="M520 246c-4-60 2-96-4-136h16c-4 50 2 84 6 136z" fill="#7a5436"/>${leaf(524, 84, 52, "#5c8f43")}${leaf(486, 104, 32, "#4d7d38")}${leaf(562, 106, 34, "#4a7736")}${leaf(508, 66, 28, "#7db05c")}${leaf(540, 58, 20, "#8cbd68")}
<ellipse cx="262" cy="446" rx="190" ry="20" fill="#3a2410" opacity=".28"/>
<g><path d="M150 348l-14 92M232 348l-4 92" stroke="#2f3338" stroke-width="7"/><path d="M118 280l20 72h98l-8-76z" fill="#e6e1d6"/><path d="M118 280l110-4 2 10-109 5z" fill="#fff"/><path d="M130 346h112l6 16H138z" fill="#c9553a"/><path d="M138 360h110v8H138z" fill="#9c3d28"/><path d="M120 318l-8 6 14 34M238 312l12 4 2 40" stroke="#2f3338" stroke-width="6" fill="none"/></g>
<g><path d="M338 356v84M312 440h54" stroke="#2f3338" stroke-width="7"/><ellipse cx="338" cy="352" rx="60" ry="12" fill="#4a4f56"/><ellipse cx="338" cy="348" rx="60" ry="11" fill="#666c74"/><path d="M322 318h22l-3 30h-16z" fill="#fff"/><path d="M336 318h8l-3 30h-6z" fill="#d6d6d2"/></g>`;
}

const DRAW: Record<SceneName, () => string> = { heater, condenser, panel, roof, patio };

/** A complete SVG file, served as an image. */
export function sceneSvg(name: SceneName): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 480" width="640" height="480">${DRAW[name]().replace(/\n/g, "")}</svg>`;
}

export const SCENES = Object.keys(DRAW) as SceneName[];
