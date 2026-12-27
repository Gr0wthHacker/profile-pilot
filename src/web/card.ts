import type { FastifyInstance } from "fastify";
import type { AppContext } from "../context.js";
import { qrSvg } from "../lib/qr.js";
import { businessName, isServiceable } from "../services/accounts.js";
import { fetchReviewLink } from "../services/review-link.js";
import { currentAccount } from "./session.js";
import { assetUrl } from "./site/assets.js";
import { errorPage, Html, html, page } from "./views.js";

/**
 * A page to print from: the review link as a QR code at three sizes. Only the business name, the ask
 * and the code are printed, so nothing on it reads like small print to a customer.
 *
 * Sizes: a review link makes a code of up to about 50 modules across with its margin, so 1.3 inches
 * (business card) prints modules over half a millimetre wide, which phones read easily up close. The van
 * size scans from a few steps away. The link is read live and not stored.
 */
const PRINT_CSS = `<style>
#print[hidden]{display:none}
.sheet{background:#fff;color:#000;border:1px dashed #999;margin:12px 0;display:flex;align-items:center;justify-content:center;text-align:center;gap:.15in;overflow:hidden}
.sheet svg{display:block;flex:none}.sheet b{display:block;overflow-wrap:anywhere}
.s-card{width:3.5in;height:2in;max-width:100%;text-align:left;font-size:12pt;padding:.1in}.s-card svg{width:1.3in;height:1.3in}.s-card.long{font-size:10pt}.s-card.longer{font-size:8pt;line-height:1.25}
.s-invoice{width:2.2in;max-width:100%;flex-direction:column;font-size:10pt;padding:.1in}.s-invoice svg{width:1.4in;height:1.4in}.s-invoice.longer{font-size:8pt;line-height:1.25}
.s-van{width:7.5in;max-width:100%;flex-direction:column;font-size:30pt;line-height:1.2;padding:.3in}.s-van svg{width:min(6in,100%);height:auto}.s-van.longer{font-size:20pt}
@media print{@page{margin:.5in}body{background:#fff}main{max-width:none;padding:0}footer,.screen{display:none}.sheet{page-break-inside:avoid;break-inside:avoid;margin:0 0 .4in}.s-van{page-break-before:always;break-before:page}}
</style>`;

export function registerCardPage(app: FastifyInstance, ctx: AppContext): void {
  app.get("/card", async (req, reply) => {
    const a = await currentAccount(ctx, req);
    if (!a) return reply.redirect("/login");
    const send = (body: string, code = 200) => reply.code(code).type("text/html; charset=utf-8").header("cache-control", "no-store").send(body);
    if (!isServiceable(a)) return reply.redirect("/history");
    let link: string | null;
    try {
      link = await fetchReviewLink(ctx, a);
    } catch (e) {
      ctx.log.warn("review link for the QR page failed", { accountId: a.id, error: (e as Error).message });
      return send(errorPage("Google didn't answer just now. Please try again in a minute."), 502);
    }
    if (!link) {
      return send(page("QR code for reviews", html`<h1>No review link yet</h1><div class="card"><p>Google isn't giving a review link for your profile right now. Check in the Google Maps app that it's verified and showing, then try again.</p><p><a href="/history">Back to history</a></p></div>`));
    }
    const full = businessName(a);
    // Google allows names of well over 100 characters, and the business card has room for about 150 in small print.
    const name = full.length > 150 ? `${full.slice(0, 149).trimEnd()}…` : full;
    const size = name.length > 80 ? " longer" : name.length > 36 ? " long" : "";
    const code = new Html(qrSvg(link, `QR code that opens the Google review page for ${name}`));
    const sheet = (cls: string) => html`<div class="sheet ${cls}${size}">${code}<div><b>${name}</b>Leave us a Google review</div></div>`;
    return send(
      page(
        "QR code for reviews",
        html`${new Html(PRINT_CSS)}<div class="screen"><h1>QR code for reviews</h1>
<p>Customers point their phone's camera at it and your Google review page opens. Print at 100% size, then scan it yourself before you print a batch.</p>
<p>Ask every customer, and don't offer anything in return: Google doesn't allow it.</p>
<button type="button" id="print" hidden>Print</button>
<p class="muted"><a href="${link}" rel="noopener">Open your review page</a> · <a href="/history">Back to history</a></p></div>
<h2 class="screen">Business card</h2>${sheet("s-card")}
<h2 class="screen">Invoice</h2>${sheet("s-invoice")}
<h2 class="screen">Van sticker</h2>${sheet("s-van")}
<script src="${assetUrl("print.js")}" defer></script>`,
      ),
    );
  });
}
