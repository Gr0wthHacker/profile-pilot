import { isTapback } from "./replies.js";

/**
 * Texts an owner writes to us rather than to a customer: "who is this", "not now", "this is fake", "wrong photo".
 * With a draft waiting these used to be read back as a public reply, one careless "ok" away from being posted.
 *
 * Every pattern has to match the whole text, so an owner's own reply is never taken for one of these. Whoever does
 * want such words posted can start with "POST:" and gets them read back like any other.
 */
export type Aside = "who" | "person" | "how" | "thanks" | "later" | "again" | "fake" | "undo" | "confused" | "account" | "numbers" | "cancel_how" | "cancel_which" | "hello" | "posted";

const flat = (text: string) =>
  text
    .normalize("NFC")
    .toLowerCase()
    .replace(/[\u2018\u2019'`]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:(?:hi|hey|hello|yo|oh|um|uh|so|well|sorry|please|pls|ok|okay|wait|actually|no|nope) )+(?=\S)/, "")
    .replace(/ (?:please|pls|plz|thanks|thank you|man|bro|dude)$/, "");

const THING = "(?:it|that|this|them|these|those|one|(?:the|that|this|my) (?:last |other )?(?:one|reply|response|post|photo|picture|pic|image|caption|review reply))";
const LATER = "(?:later|tonight|tomorrow|soon|when i can|after (?:this|work|lunch)|in a (?:bit|minute|min|while|few)|when i (?:get|m) (?:home|back|done|free))";

const ASIDES: Array<[Aside, RegExp]> = [
  ["who", /^(?:whos|who is|who s|who dis|who) (?:this|dis|it|that texting me)$|^who dis$|^who are you$|^(?:whats|what is) this(?: number| about| for)?$|^(?:is|are) (?:this|you) (?:a |an )?(?:real |actual )?(?:person|human|bot|robot|ai|computer|machine|automated|spam|scam|real|legit)$|^who am i (?:talking|texting|speaking) (?:to|with)$/],
  ["person", /^(?:(?:can|could|may) i |i (?:want|need|would like|d like) to |let me |id like to )?(?:talk|speak|text|chat) (?:to|with) (?:a |an |some)?(?:real |actual |live )?(?:person|human|one|agent|rep|representative|somebody|support)$|^(?:real person|human|agent|representative|operator|support|customer service)$|^(?:is )?(?:anyone|anybody|someone|somebody) (?:there|real)$|^(?:whats|what is) (?:your|the) (?:phone |support )?(?:number|email)$|^(?:(?:can|could|will) (?:you|someone|somebody) )?(?:please )?call me(?: back)?$/],
  ["how", /^(?:i )?(?:need )?(?:some )?help(?: me)?$|^can you help(?: me)?$|^how (?:does|do) (?:this|it|you|i use this|i use it)(?: all| thing)?(?: work)?$|^what (?:do|should) i (?:do|say|text|reply|type|write)(?: now| here| next)?$|^what (?:can|do) you do$|^what are my (?:options|choices)$|^(?:commands|menu|options|instructions)$/],
  ["thanks", /^(?:(?:many |much )?thanks|thank (?:you|u)|thx|thnx|tks|ty|tysm|cheers|much appreciated|appreciate it|gracias|muchas gracias)(?: (?:so much|very much|a lot|again|for (?:that|this|the help|your help|letting me know)))?$/],
  ["later", new RegExp(`^(?:not (?:now|right now|yet|today)|maybe later|busy|(?:not now |busy |cant talk |sorry )?im (?:busy|driving|working|at work|on a (?:job|roof|call)|in a meeting|under a sink)(?: (?:now|right now|atm))?|(?:im )?busy (?:now|right now)|(?:i )?cant (?:talk|text|look|do this)(?: (?:now|right now))?|brb|(?:wait|wait a (?:minute|min|sec|second)|hold on|hold up|hold off(?: on (?:it|that|this))?|hang on)(?: im \\w[\\w ]{0,30})?|let me think(?: about (?:it|that))?|(?:give me|just|one|1) (?:a |one |1 )?(?:minute|min|sec|second|moment|few|day)|remind me|(?:remind|ask|text|try) (?:me )?(?:again )?${LATER}|${LATER}|(?:ill|i will|let me|im going to|gonna|will) (?:do|look|check|get|answer|reply|respond|read|see|think)(?: (?:it|this|that|to|at|back|on|about|into))*(?: ${LATER})?|(?:busy )?(?:ill |i will |can i )?(?:call|text|get back to) you (?:back )?later)$`)],
  ["again", /^(?:(?:send|text|show)(?: me)? (?:it|that|this|(?:the|that) (?:last )?(?:review|draft|reply|one))(?: again)?|resend(?: (?:it|that))?|(?:come |say (?:that )?)?again|repeat(?: that)?|which (?:one|review|draft)(?: (?:is|was) (?:it|that|this))?|(?:what|who) (?:did|does|was|is) (?:they|he|she|it|the (?:review|draft|reply|customer)|the review say|the draft say)(?: (?:say|write|said|wrote))?|who (?:wrote|left|sent|said) (?:it|that|this)(?: review)?|whos? (?:is )?(?:the )?review(?: is (?:it|this|that))?|can i see (?:it|the (?:review|draft))(?: again)?)$/],
  ["fake", /^(?:(?:no|nope|yes|yeah|well|but) )?(?:(?:this|that|its|it|thats|hes|shes) (?:is |s )?(?:a |one is )?)?(?:totally |clearly |obviously |just )?(?:a )?(?:fake|spam|bogus|bs|scam|fake review|spam review|fake one)$|^(?:(?:this|that|its|it|hes|shes|theyre|thats) (?:is |s )?)?(?:not|isnt|wasnt|never(?: was)?|aint) (?:a |my |our |one of (?:my|our) )?(?:real |actual )?(?:customers?|clients?|mine|ours)$|^(?:i |we |ive |weve )?(?:never|didnt|did not) (?:even )?(?:worked?|did (?:a |any )?(?:job|work|jobs)|do (?:a |any )?(?:job|work)) (?:for|with|on) (?:him|her|them|this|that|these)(?: (?:guy|person|lady|woman|man|customer|people|house|name))?$|^(?:i |we )?(?:dont|do not|never) (?:even )?(?:know|knew|heard of|remember|recognize|recognise|met) (?:him|her|them|who (?:this|that) is|this (?:person|guy|lady|woman|man|customer|name)|that (?:person|guy|name))$|^(?:how (?:do|can) (?:i|we|you)|can (?:i|we|you)|i want to) (?:report|remove|delete|dispute|flag|get rid of|take down) (?:it|this|that|(?:the|this|that|a|fake|bad) (?:fake |bad )?reviews?)$|^(?:report|flag|dispute) (?:it|this|that|(?:the|this|that) review)$|^(?:wrong (?:business|company|person)|competitor|ex employee)$/],
  ["undo", new RegExp(`^(?:undo(?: ${THING})?|oops|whoops|my bad|(?:that was |its )?(?:a |my )?mistake|(?:(?:thats|that was|its|sent) )?(?:the )?wrong (?:one|photo|picture|pic|image|reply|review|caption|person|text)|(?:oops |whoops |wait )+(?:the )?wrong (?:one|photo|picture|pic|image|reply|review|caption)|(?:take|pull|get) ${THING} (?:down|off|back)(?: (?:google|now))?|(?:take|pull) down ${THING}|unpost(?: ${THING})?|(?:delete|remove) (?:the|that|this|my) (?:last )?(?:reply|response|post|photo|picture|pic|image)|i (?:didnt|did not) mean (?:to|that|it|yes|to (?:post|send|say) (?:that|it|this|yes))|(?:fix|change|wrong) (?:the|that|my) caption|(?:the |that )?caption is wrong)$`)],
  ["confused", /^(?:huh|what|wat|wut|que|idk|i dont (?:know|get it|understand)(?: (?:this|that|what (?:this|that) (?:is|means)|what you mean))?|not sure|what do you mean|what does (?:this|that|it) mean|confused|im confused|hm+|umm*|(?:yes|yeah|ok|no|nope) (?:no|yes|wait|maybe|skip|and no|and skip|or no)|maybe)$/],
  ["account", /^(?:billing|(?:(?:i )?need (?:an? |my )?)?(?:invoices?|receipts?)|my bill|(?:(?:i )?(?:need|want) to |how do i |can i )?(?:update|change|switch|upgrade|downgrade|see|get) (?:my |the |a |to )?(?:new )?(?:card|credit card|payment|payment method|billing|plan|email|email address|phone number|mobile number|password|invoice|receipt|yearly|annual|calls plan)|new (?:card|credit card)|log ?in|my account|password|(?:how much|what) (?:is|does|do i pay for|am i paying for) (?:this|it)(?: cost| a month)?|how much(?: is it| a month)?|whats? (?:the |this )?(?:price|cost)|price|pricing)$/],
  ["hello", /^(?:hi|hey|hello|yo|howdy|sup|hi there|hello there|hey there|(?:good )?morning|good (?:morning|afternoon|evening|night)|lol|haha+|ha|test|testing)$/],
  ["posted", /^(?:did|has|have) (?:it|that|you|they|the (?:reply|photo|post)|my (?:reply|photo|post)) (?:post|posted|go|gone|go up|go through|gone up|work|send|get posted|post it|post that|been posted)(?: yet)?$|^is (?:it|that|the (?:reply|photo|post)|my (?:reply|photo|post)) (?:up|posted|live|on google|on there)(?: yet)?$/],
  ["numbers", /^(?:(?:(?:whats|what is|what are|send(?: me)?|show me|get) )?(?:my |the )?(?:numbers|stats|statistics|weekly report|monday report|rating|summary)|how am i doing|how(?:s| is) (?:my|the) (?:profile|google|rating|page)(?: doing)?|how many (?:reviews|calls|clicks|views) (?:do|did|have) i (?:have|get|got|gotten)(?: (?:this|last) (?:week|month))?)$/],
];

/** What an owner wants from us, or null when the text may be anything else. */
export function asideOf(text: string): Aside | null {
  if (isTapback(text)) return null;
  const raw = text.trim();
  if (/^[?!.\s]*\?[?!.\s]*$/.test(raw)) return "confused";
  if (raw.length > 90) return null;
  const cancel = cancelTalk(raw);
  if (cancel) return cancel;
  // What people say to a customer: "Please come again!", "Again, thank you".
  if (!raw.includes("?") && /^(?:(?:please|thanks|thank you)\W+)?come again\W*$|^again\W+(?:thank|thx)/i.test(raw)) return null;
  const t = flat(raw);
  // "Wait" and "thanks" survive the trimming of openers and closers above only when there's something left to read.
  for (const s of [t, raw.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, "").replace(/\s+/g, " ").trim()]) {
    for (const [kind, re] of ASIDES) if (re.test(s)) return kind;
  }
  return null;
}

/** "How do I cancel?" gets the how. "Cancel it", or "no, cancel" to a question of ours, may mean the review, the hours or us, so we ask. */
function cancelTalk(raw: string): "cancel_how" | "cancel_which" | null {
  const t = flat(raw);
  const thing = /\b(?:photo|picture|pic|image|post|review|reply|draft|caption|hours|closed|closing|open)\b/.test(t);
  if (thing && /^(?:(?:how (?:do|can)|can|could) (?:i|we|you) |i (?:want|need) to |we need to |no |actually |never ?mind )*cancel (?:\w+ ?){1,5}$/.test(t)) return "cancel_which";
  if (/^(?:how (?:do|can|would|should) (?:i|we|you)|can (?:i|we)|where (?:do|can) (?:i|we)|what (?:happens )?if i|when can i|is it easy to|what do i do to) (?:please )?(?:go about )?(?:cancel(?:l?ing)?|quit|stop this|end this|get out of this)\b(?: \w+){0,5}$/.test(t)) return "cancel_how";
  return /^(?:(?:i (?:want|need) to|can you|just|lets|no|nope|yes) )?cancel(?: (?:it|that|this|them|everything|all|that one|this one|all of (?:it|them|this)))?(?: for (?:today|now))?$/.test(t) ? "cancel_which" : null;
}

/**
 * A phone answering for its owner: iPhone and Android driving modes, out-of-office texts. It isn't an answer to
 * anything, must never be read back as a reply to a customer, and gets no answer (two machines would go on for ever).
 */
export function isAutoReply(text: string): boolean {
  const t = text.trim().replace(/[\u2018\u2019]/g, "'").toLowerCase();
  return (
    /\bdo not disturb\b|\b(?:driving|sleep|work|personal) focus (?:mode\b|(?:is )?(?:turned |switched )?on(?:$|[.,;!)]))|\bnotifications? (?:is|are) (?:silenced|off|turned off)\b|^\(?i'm not receiving notifications\b|\breply "?urgent"?\b/.test(t) ||
    /^(?:\W*auto(?:matic|mated)?[- ]?(?:reply|response|message|text)\b|this is an auto(?:matic|mated)\b)/.test(t) ||
    /\b(?:sent|replied) (?:automatically|from my car)\b|\b(?:i'm|i am|we're|we are) (?:currently |now )?out of (?:the )?office\b.*\b(?:return|back|until|respond)\b/.test(t) ||
    /^(?:sorry,? )?i(?:'m| am) (?:currently )?driving(?: right now)?[.,!;]? +(?:and |so )?i(?:'ll| will| can't| cannot)\b/.test(t) ||
    /\bi(?:'ll| will) (?:see|get|read) your (?:message|text) when\b/.test(t)
  );
}

/** A photo they don't want published, in the photo's own words or right after it: "don't post this", "just for you", "post it tomorrow". */
export function holdsPhoto(text: string): "no" | "later" | null {
  const t = flat(text);
  if (/\b(?:post|share|publish|put|send|use) (?:(?:this|it|that|these|them|this one|the (?:photo|picture|pic)s?)(?: up| out| on google)? )?(?:later|tomorrow|tonight|next week|(?:on |this |next )?(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b/.test(t) && t.split(" ").length <= 9) return "later";
  if (/\b(?:dont|do not|never|not to|please no) (?:post|share|publish|upload)(?: (?:this|it|that|these|those|them|any|yet|on|online|until|please|anywhere|publicly|(?:the |my )?(?:photo|picture|pic|image)s?)\b|$)/.test(t)) return "no";
  if (/\bdont (?:put|use) (?:this|it|that|these|them) (?:up|on|online)\b|\bnot for (?:google|posting|the public|everyone|online)\b|^(?:just |only )?for (?:you|your eyes)(?: only)?$|^(?:private|confidential)$/.test(t)) return "no";
  return null;
}

/**
 * "Wait", "hold off", "not yet", "post it tomorrow" straight after sending a photo. A photo goes up without a second look, so
 * these stop it. "Not now, I'm driving" isn't about the photo.
 */
export const pausesPhoto = (text: string): boolean =>
  holdsPhoto(text) === "later" || /^(?:(?:oh|no|actually|please) )*(?:wait|hold (?:on|off|up)|hang on|not yet)(?: (?:a )?(?:sec|second|min|minute|moment)| on (?:it|that|this)(?: one)?| please)?$/.test(text.toLowerCase().replace(/[^a-z\s]/g, " ").replace(/\s+/g, " ").trim());

/** Their first word on a photo they've just sent and don't want: "wrong photo", "oops", "don't post that". */
export function takesPhotoBack(text: string): boolean {
  return /^(?:no )*(?:not (?:that|this)|use (?:the other|another|a different|this)|(?:the )?other|(?:i|let me|ill) (?:meant|send|sent) (?:the other|another|a different|the wrong)) (?:one|photo|picture|pic|image)(?: instead)?$/.test(flat(text)) || holdsPhoto(text) === "no" || asideOf(text) === "undo" || /^(?:no |wait |oops |actually |never ?mind |nvm )*(?:(?:cancel|scrap|forget|ignore|skip|delete|remove|dont send) (?:that |the |this |my )?(?:last )?(?:photo|picture|pic|image|post)s?|cancel)$/.test(flat(text));
}

/** Plainly about the photo and not about a review: with both open, these still go to the photo. */
export const namesPhoto = (text: string): boolean => /\b(?:photo|picture|pic|image)s?\b/i.test(text);

/**
 * Words that got an answer from us but may have been the owner's reply to a review after all: "please call me", "sorry, my
 * bad", "we never worked for them". The answer then says how to get them posted.
 */
export const maybeForCustomer = (text: string, aside: Aside): boolean =>
  /\b(?:call me|my bad|(?:call|text|get back to) you)\b/i.test(text) || (aside === "fake" && !/^\W*(?:(?:and|so|but|ok|please) )*(?:how|can|i want|report|flag|dispute)\b/i.test(text));

/** An owner asking us something: "can you post this on facebook", "did you get that". */
const ASKS_US = /^(?:can|could|will|would|did|do|does|are|is|why|how|when|where|what|who|which|should)\b/i;
const THANKS_OR_SORRY = /\b(?:thank|thanks|sorry|apolog\w*|appreciate\w*|glad|gracias)\b/i;
const TO_A_CUSTOMER = /\b(?:you|your|yours|ya|u|yall|thank|thanks|thankful|thx|appreciate[ds]?|appreciation|sorry|apolog\w*|glad|welcome|pleasure|grateful|honored|cheers|gracias|usted(?:es)?|le|les|agradec\w*|disculp\w*|lamento|customers?|call (?:me|us)|give (?:me|us) a call)\b/i;

/**
 * Whether words we are about to read back could be a reply to a reviewer. "On my way" and "she never paid me" could be
 * too, but far more often they were meant for somebody else: those need a plain YES, not an "ok".
 */
export function soundsLikeAReply(words: string, reviewerFirst: string): boolean {
  if (ASKS_US.test(words.trim()) && !THANKS_OR_SORRY.test(words)) return false;
  if (TO_A_CUSTOMER.test(words.replace(/[\u2018\u2019']/g, ""))) return true;
  if (reviewerFirst && new RegExp(`(?<!\\p{L})${reviewerFirst.replace(/[^\p{L}\p{M}-]/gu, ".")}(?!\\p{L})`, "iu").test(words)) return true;
  // Words in an alphabet the patterns above can't read.
  return (words.match(/\p{L}/gu) ?? []).some((c) => !/[\p{Script=Latin}]/u.test(c));
}

/** A reply that turned up with nothing waiting: long enough, and written to a customer. */
export function looksLikeLateReply(words: string, reviewerFirst: string): boolean {
  const t = words.trim();
  if (t.split(/\s+/).length < 3 || /\?\s*$/.test(t)) return false;
  if (reviewerFirst && new RegExp(`(?<!\\p{L})${reviewerFirst.replace(/[^\p{L}\p{M}-]/gu, ".")}(?!\\p{L})`, "iu").test(t)) return true;
  return /^(?:hi |hey |hello |dear )?(?:\p{L}+[ ,]+)?(?:(?:many |so )?thanks?\b|thank you|we(?:'re| are)? (?:really |so |truly |very )?(?:appreciate|glad|sorry)|(?:so |very )?(?:glad|sorry|happy) (?:we|you|to|for|it|that)|it was (?:a|our|my) pleasure|(?:muchas )?gracias)/iu.test(t);
}
