// Profile Pilot public site: the phone demo, the carrier picker and the visitor's time zone.
// Everything on the pages reads fine without this file.
{
  const $ = (id) => document.getElementById(id);
  document.documentElement.classList.add("js");

  for (const el of document.querySelectorAll("#tz")) {
    try {
      el.value = Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch {
      /* the server falls back to Eastern time */
    }
  }

  // Close the menu after choosing a page, or on Escape.
  const menu = document.querySelector(".menu");
  menu?.addEventListener("click", (e) => e.target.closest("a") && (menu.open = false));
  menu?.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !menu.open) return;
    menu.open = false;
    menu.querySelector("summary").focus();
  });

  // A link to one question opens it.
  const openTarget = () => {
    const t = location.hash.length > 1 && $(decodeURIComponent(location.hash.slice(1)));
    if (t && t.matches("details")) t.open = true;
  };
  addEventListener("hashchange", openTarget);
  openTarget();

  // Missed calls page: show one carrier at a time.
  const sel = $("carrier-sel");
  if (sel) {
    const show = () => {
      for (const c of document.querySelectorAll(".carrier-card")) c.classList.toggle("show", c.id === sel.value);
    };
    $("carrier-pick").hidden = false;
    sel.addEventListener("change", show);
    show();
  }

  const dataEl = $("demo-data");
  if (dataEl) demo(JSON.parse(dataEl.textContent));

  /** The phone on the home page: the same answers, in the same order, as the app gives. */
  function demo(data) {
    const thread = $("thread");
    const chips = $("chips");
    const input = $("say-text");
    const items = $("l-items");
    const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const YES = /^(y|ya|yes|yep|yeah|yup|ok|okay|sure|post it|send it|looks good|perfect|great|go ahead|do it|👍)[.! ]*(please|thanks|thank you|post it)?[.! ]*$/iu;
    const SKIP = /^(skip( it| this)?|pass|no thanks|don'?t post( it)?|ignore( it)?)[.! ]*$/i;
    const NO = /^(no|n|nope|nah)[.! ]*$/i;
    let trade, step, state, edit, timers;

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
    /** Show the three dots, then the text, then whatever comes next. */
    const receive = (text, then) => {
      choose([]);
      const dots = el("div", "msg in wait", "...");
      dots.setAttribute("aria-hidden", "true");
      add(dots);
      after(750, () => {
        dots.remove();
        bubble("in", text);
        then?.();
      });
    };
    /** Buttons for the next move. The first one is the obvious choice. */
    const choose = (list) => {
      const hadFocus = chips.contains(document.activeElement);
      chips.replaceChildren(
        ...list.map(([label, fn], i) => {
          const b = el("button", i ? "" : "go", label);
          b.type = "button";
          b.addEventListener("click", fn);
          return b;
        }),
      );
      if (list.length && (hadFocus || chips.dataset.held)) chips.querySelector("button").focus({ preventScroll: true });
      if (list.length) delete chips.dataset.held;
      else if (hadFocus) chips.dataset.held = "1";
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
        ["Write my own", () => say(review().own)],
      ]);
    };
    const sendReview = (i) => {
      step = i;
      stamp(i ? "Wednesday 10:05 AM" : "Tuesday 2:14 PM");
      showReview(review());
      receive(review().prompt, ask);
    };
    const next = () => {
      state = "idle";
      if (step === 0) choose([["Next review", () => sendReview(1)], again]);
      else choose([["Text a job photo", photo], again]);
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
        choose([["Skip to Monday", monday], again]);
      });
    };
    const monday = () => {
      stamp("Monday 8:00 AM");
      receive(trade.week, () => {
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
      receive(review().posted, () => {
        settle(text);
        next();
      });
    };
    /** What the visitor sent, by button or by typing. */
    const say = (text) => {
      bubble("out", text);
      if (state === "review") {
        const yes = YES.test(text);
        if (yes) return approve(edit ?? review().draft);
        if (SKIP.test(text) || (NO.test(text) && !edit)) {
          state = "idle";
          return receive(data.skipped, () => {
            settle(null);
            next();
          });
        }
        if (NO.test(text)) {
          edit = null;
          return receive(review().notThat, ask);
        }
        edit = text;
        return receive(review().readBack.replace("{t}", () => text), () => {
          choose([
            ["YES", () => say("YES")],
            ["NO", () => say("NO")],
          ]);
        });
      }
      const had = [...chips.children].map((b) => b);
      receive(data.idle, () => chips.replaceChildren(...had));
    };

    const start = (id = document.querySelector("#trades input:checked").value) => {
      (timers ?? []).forEach(clearTimeout);
      timers = [];
      trade = data.trades[id];
      $("l-name").textContent = trade.business;
      $("l-rating").textContent = trade.rating;
      $("l-total").textContent = `${trade.total} reviews`;
      thread.replaceChildren();
      const old = reviewItem(trade.older.full, 5, trade.older.text, "rev");
      old.append(replyBox(trade.older.reply, "reply"));
      items.replaceChildren(old);
      sendReview(0);
    };

    $("say").addEventListener("submit", (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (!text || (!chips.children.length && state !== "review")) return;
      if (!chips.children.length) return; // a text is on its way: wait for it
      input.value = "";
      say(text);
    });
    $("trades").addEventListener("change", () => start());
    $("trades").hidden = false;
    $("compose").hidden = false;
    start();
  }
}
