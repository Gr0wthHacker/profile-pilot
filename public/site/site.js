// Profile Pilot public site: the phone demo, the carrier picker and the visitor's time zone.
// Everything on the pages reads fine without this file.
{
  const $ = (id) => document.getElementById(id);
  document.documentElement.classList.add("js");

  for (const el of document.querySelectorAll("#tz")) {
    try {
      el.value = Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch {
      /* the server goes by the mobile's area code */
    }
  }

  // Close the menu after choosing a page, or on Escape.
  const menu = document.querySelector(".menu");
  menu?.addEventListener("click", (e) => e.target.closest("a") && (menu.open = false));
  document.addEventListener("click", (e) => {
    if (menu?.open && !menu.contains(e.target)) menu.open = false;
  });
  menu?.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !menu.open) return;
    menu.open = false;
    menu.querySelector("summary").focus();
  });

  // A link to one question opens it.
  const openTarget = () => {
    let t;
    try {
      t = $(decodeURIComponent(location.hash.slice(1)));
    } catch {
      return; // not an address of ours
    }
    if (t?.matches("details")) t.open = true;
  };
  addEventListener("hashchange", openTarget);
  openTarget();

  // Monthly / yearly: the switch is CSS where :has() works, and this class where it doesn't.
  for (const plans of document.querySelectorAll(".plans")) {
    const yearly = plans.querySelector("#term-y");
    if (!yearly) continue;
    const show = () => plans.classList.toggle("yearly", yearly.checked);
    plans.addEventListener("change", show);
    addEventListener("pageshow", show); // the browser may bring back an earlier choice
    show();
  }

  // Closed answers print too.
  addEventListener("beforeprint", () => document.querySelectorAll(".faq details").forEach((d) => (d.open = true)));

  // Missed calls page: show one carrier at a time.
  const sel = $("carrier-sel");
  if (sel) {
    const show = () => {
      for (const c of document.querySelectorAll(".carrier-card")) c.classList.toggle("show", c.id === sel.value);
    };
    sel.addEventListener("change", show);
    show();
  }

  // How the app reads a short answer. Kept the same as src/lib/replies.ts and src/services/inbound.ts (test/site.test.ts compares them).
  // answers:start
  const EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{FE0F}\u{200D}]/gu;
  const THUMBS = /^(?:\u{1F44D}|\u{2705}|\u{1F44C}|\u{2714})(?:[\p{Emoji_Modifier}\u{FE0F}])*$/u;
  const plain = (t) => t.normalize("NFC").trim().toLowerCase().replace(EMOJI, " ").replace(/[’]/g, "'").replace(/[.!¡,]+/g, " ").replace(/\s+/g, " ").trim();
  const YES = /^(?:(?:y|ya|yes|yess+|yep|yeah|yup|ok|okay|k|sure|post|post it|send|send it|approve|approved|looks good|sounds good|perfect|great|go ahead|do it)(?: (?:please|pls|thanks|thank you|thx|post it|send it|go ahead|do it|that's great|looks good|perfect))*|s[ií](?: s[ií])*(?: (?:por favor|gracias|claro|adelante|est[aá] bien|perfecto|publ[ií]cal[oa]|publ[ií]quel[oa]|m[aá]ndal[oa]|env[ií]al[oa]))*)$/;
  const SKIP = /^(?:skip|skip (?:it|this|this one|that one)|pass|no thanks|no thank you|nah skip|no skip|ignore|ignore it|don'?t post|don'?t post it|do not post|do not post it|don'?t reply|no reply)(?: please| pls| thanks)?$/;
  const NO = /^(?:no|n|nope|nah|no way)$/;
  const STOPS = ["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "REVOKE", "OPTOUT"];
  // The clear opt-outs, like "stop texting me". The app also asks about ones buried in a longer text.
  const OPT_OUT = /^(?:(?:please|pls|ok|just) )*(?:stop (?:texting|messaging)(?: me| us)?|unsubscribe me|opt me out)\b|^stop(?: (?:please|now|it|all|this|these|texts|me|thanks))+$/;
  const LINK = /^(?:(?:send|get|text)(?: me)? )?(?:(?:my|the|our) )?(?:(?:google )?(?:review )?link|(?:google )?review (?:link|qr(?: code)?)|qr(?: code)?)(?: please| pls| thanks)?$/;
  const TAPBACK = /^(?:Liked|Loved|Disliked|Laughed at|Emphasi[sz]ed|Questioned)\s+[“"']/i;
  const readAnswer = (text) => {
    const word = text.toUpperCase().replace(/[^A-Z]/g, "");
    if (TAPBACK.test(text.trim())) return "tapback";
    if (STOPS.includes(word) || OPT_OUT.test(plain(text))) return "stop";
    if (word === "HELP" || word === "INFO") return "help";
    if (LINK.test(text.toLowerCase().replace(/[^a-z\s]/g, " ").replace(/\s+/g, " ").trim())) return "link";
    if (word === "AUTOON" || word === "AUTOOFF") return word.toLowerCase();
    if (THUMBS.test(text.replace(/\s+/g, "")) || YES.test(plain(text))) return "yes";
    if (SKIP.test(plain(text))) return "skip";
    if (NO.test(plain(text))) return "no";
    return text.trim().length < 3 ? "short" : "own";
  };
  // answers:end

  const dataEl = $("demo-data");
  if (dataEl) demo(JSON.parse(dataEl.textContent));

  /** The phone on the home page: the same answers, in the same order, as the app gives. */
  function demo(data) {
    const thread = $("thread");
    const chips = $("chips");
    const input = $("say-text");
    const items = $("l-items");
    const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
    let trade, step, state, edit, timers, posted, waiting, today, hours;

    const el = (tag, cls, text) => {
      const n = document.createElement(tag);
      if (cls) n.className = cls;
      if (text !== undefined) n.textContent = text;
      return n;
    };
    const add = (n) => {
      thread.append(n);
      thread.scrollTo({ top: thread.scrollHeight, behavior: calm ? "auto" : "smooth" });
      return n;
    };
    const bubble = (from, text) => {
      const m = el("div", `msg ${from}`);
      m.append(el("span", "sr", from === "in" ? "Profile Pilot: " : "You: "), text);
      return add(m);
    };
    const stamp = (text) => add(el("p", "stamp", text));
    const after = (ms, fn) => timers.push(setTimeout(fn, calm ? 0 : ms));
    /** From the visitor's first move on, screen readers hear new texts. Before that the page stays quiet. */
    const awake = () => thread.setAttribute("aria-live", "polite");
    /** Show the three dots, then the text, then whatever comes next. */
    const receive = (text, then) => {
      choose([]);
      waiting = true;
      const dots = el("div", "msg in wait", "...");
      dots.setAttribute("aria-hidden", "true");
      add(dots);
      after(750, () => {
        dots.remove();
        waiting = false;
        bubble("in", text);
        then?.();
      });
    };
    /** On a phone the profile is below the texts, so offer a way to see what just changed there. */
    const small = matchMedia("(max-width:620px)");
    const look = () => (small.matches ? [["See it on the profile", () => $("listing").scrollIntoView({ block: "start", behavior: calm ? "auto" : "smooth" })]] : []);
    /** Buttons for the next move. The first one is the obvious choice. */
    const choose = (list) => {
      const hadFocus = chips.contains(document.activeElement);
      chips.replaceChildren(
        ...list.map(([label, fn], i) => {
          const b = el("button", i ? "" : "go", label);
          b.type = "button";
          b.addEventListener("click", () => {
            awake();
            fn();
          });
          return b;
        }),
      );
      // Replacing a pressed button drops the focus: hand it to the next one, unless the visitor has moved on.
      if (hadFocus && !list.length) chips.dataset.held = "1";
      if (!list.length) return;
      if (chips.dataset.held && document.activeElement === document.body) chips.querySelector("button").focus({ preventScroll: true });
      delete chips.dataset.held;
    };

    // ---- the profile beside the phone ----
    const starRow = (n) => {
      const s = document.querySelector(".stars").cloneNode(true);
      s.setAttribute("aria-label", `${n} out of 5 stars`);
      [...s.children].forEach((c, i) => c.setAttribute("class", i < n ? "on" : ""));
      return s;
    };
    const reviewItem = (full, n, text, cls) => {
      const a = el("article", cls);
      const who = el("p", "who", `${full} `);
      who.append(starRow(n));
      a.append(who, el("p", "", text));
      return a;
    };
    const replyBox = (text, cls) => {
      const box = el("div", cls);
      box.append(el("p", "who", "Reply from the owner"), el("p", "", text));
      return box;
    };
    const showReview = (r) => {
      const a = reviewItem(r.full, r.stars, r.text, "rev fresh");
      a.append(el("p", "pending", "No reply yet"));
      $("rev-now")?.removeAttribute("id");
      a.id = "rev-now";
      items.prepend(a);
      items.parentElement.scrollTop = 0;
    };
    const settle = (reply) => {
      const a = $("rev-now");
      a.querySelector(".pending")?.remove();
      if (!reply) return;
      a.append(replyBox(reply, "reply fresh"));
      items.parentElement.scrollTop = 0;
    };
    const showPost = (p) => {
      const a = el("article", "post fresh");
      const img = el("img");
      Object.assign(img, { src: p.src, alt: p.alt, width: 640, height: 480 });
      a.append(img, el("p", "", p.caption), el("span", "call", "Call"));
      items.prepend(a);
      items.parentElement.scrollTop = 0;
    };

    // ---- the conversation ----
    const review = () => trade.reviews[step];
    const ask = () => {
      state = "review";
      edit = null;
      choose([
        ["YES", () => say("YES")],
        ["SKIP", () => say("SKIP")],
        ["Write my own", suggest],
      ]);
    };
    /** Puts an example in the text box, ready to change or send. */
    const suggest = () => {
      input.value = review().own;
      input.focus();
      input.select();
    };
    const confirm = () =>
      choose([
        ["YES", () => say("YES")],
        ["NO", () => say("NO")],
      ]);
    const sendReview = (i) => {
      const again = step === i && $("rev-now")?.querySelector(".pending");
      step = i;
      if (!again) {
        today = i ? 9 : 8;
        stamp(i ? "Wednesday 10:05 AM" : "Tuesday 2:14 PM");
        showReview(review());
      }
      receive(review().prompt, ask);
    };
    const next = (shown = []) => {
      state = "idle";
      if (step === 0) choose([["Next review", () => sendReview(1)], ...shown, again]);
      else choose([["Text a job photo", photo], ...shown, again]);
    };
    const again = ["Start over", () => start()];
    const photo = () => {
      stamp("Wednesday 4:40 PM");
      const m = el("div", "msg out pic");
      const img = el("img");
      Object.assign(img, { src: trade.photo.src, alt: trade.photo.alt, width: 640, height: 480 });
      m.append(el("span", "sr", "You: "), img, el("span", "", trade.photo.note));
      add(m);
      receive(trade.photo.posted, () => {
        showPost(trade.photo);
        state = "idle";
        choose([["Skip to Monday", monday], ...look(), again]);
      });
    };
    const monday = () => {
      today = 14;
      stamp("Monday 8:00 AM");
      const week = trade.week.replace(/posted \d+ repl(?:y|ies)/, `posted ${posted} ${posted === 1 ? "reply" : "replies"}`);
      receive(week, () => {
        state = "idle";
        choose(trade.call ? [["Miss a call", call], again] : [again]);
      });
    };
    const call = () => {
      stamp("Monday 11:32 AM");
      receive(trade.call, () => {
        state = "idle";
        choose([again]);
      });
    };
    const approve = (text) => {
      state = "idle";
      posted++;
      receive(review().posted, () => {
        settle(text);
        next(look());
      });
    };
    /** "Closed Dec 25", the one hours text the demo reads. The app reads many more. */
    const closedDay = (text) => {
      const m = /^(?:we(?:'re| are) )?closed (?:on )?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? (\d{1,2})[.!]?$/i.exec(text.trim().replace("’", "'"));
      if (!m) return null;
      const d = new Date(`${m[1]} ${m[2]}, 2026`);
      if (d < new Date(2026, 11, today)) d.setFullYear(2027);
      return d.getDate() === Number(m[2]) ? d : null;
    };
    const fill = (text) => {
      const short = hours.day.toLocaleDateString("en-US", { month: "short", day: "numeric" });
      return text.replace("{day}", `${hours.day.toLocaleDateString("en-US", { weekday: "long" })}, ${short}`).replace("{short}", short);
    };
    /** What the visitor sent, by button or by typing. */
    const say = (text) => {
      const answer = readAnswer(text);
      const before = [...chips.children]; // to put back after an answer that changes nothing
      const aside = (reply) => receive(reply, () => chips.replaceChildren(...before));
      bubble("out", text);
      if (state === "stopped") {
        // After STOP, only START gets an answer.
        if (!/^(START|UNSTOP|YES|RESUME)$/.test(text.toUpperCase().replace(/[^A-Z]/g, ""))) return;
        state = "idle";
        return receive(data.started, () => {
          if ($("rev-now")?.querySelector(".pending")) sendReview(step);
          else next();
        });
      }
      if (answer === "stop") {
        state = "stopped";
        const closes = new Date(2026, 11, today + data.graceDays).toLocaleDateString("en-US", { month: "short", day: "numeric" });
        return receive(data.stopped.replace("{d}", closes), () => choose([["START", () => say("START")], again]));
      }
      if (answer === "tapback") return state === "review" ? aside(data.reaction) : undefined;
      if (answer === "help") return aside(data.help);
      if (answer === "autoon" || answer === "autooff") return aside(answer === "autoon" ? data.autoOn : data.autoOff);
      if (answer === "link") {
        return receive(data.link, () => {
          bubble("in", trade.forward);
          chips.replaceChildren(...before);
        });
      }
      const day = closedDay(text);
      if (day) {
        hours = { day, state: state === "hours" ? hours.state : state, chips: state === "hours" ? hours.chips : before };
        state = "hours";
        return receive(fill(data.hours.ask) + (hours.state === "review" ? data.hours.draft : ""), confirm);
      }
      if (state === "hours") {
        if (answer !== "yes" && answer !== "no" && answer !== "skip") return aside(fill(data.hours.ask));
        state = hours.state;
        return receive(fill(answer === "yes" ? data.hours.done : data.hours.kept) + (state === "review" ? review().waiting : ""), () => chips.replaceChildren(...hours.chips));
      }
      if (state !== "review") return aside(data.idle);
      if (answer === "yes") return approve(edit ?? review().draft);
      if (answer === "skip" || (answer === "no" && !edit)) {
        state = "idle";
        return receive(data.skipped, () => {
          settle(null);
          next();
        });
      }
      if (answer === "no") {
        edit = null;
        return receive(review().notThat, ask);
      }
      if (answer === "short") return aside(data.short);
      edit = text;
      receive(review().readBack.replace("{t}", () => text), confirm);
    };

    const start = (id = document.querySelector("#trades input:checked").value) => {
      (timers ?? []).forEach(clearTimeout);
      timers = [];
      posted = 0;
      delete chips.dataset.held;
      input.value = "";
      trade = data.trades[id];
      $("l-name").textContent = trade.business;
      $("l-rating").textContent = trade.rating;
      $("l-total").textContent = `${trade.total} reviews`;
      thread.replaceChildren();
      const old = reviewItem(trade.older.full, 5, trade.older.text, "rev");
      old.append(replyBox(trade.older.reply, "reply"));
      items.replaceChildren(old);
      step = undefined;
      sendReview(0);
    };

    $("say").addEventListener("submit", (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (!text || waiting) return; // a text is on its way: keep what they typed
      awake();
      input.value = "";
      say(text);
    });
    $("trades").addEventListener("change", () => {
      awake();
      start();
    });
    $("compose").hidden = false;
    start();
  }
}
