/**
 * Conditional call forwarding codes by carrier, from the spec's carrier table, checked against the carriers' own help
 * pages in December 2026: T-Mobile and Mint write their codes with a 1 before the number, AT&T's take ten digits,
 * Verizon forwards after 3 to 6 rings, Xfinity Mobile supports *71, and Google Fi has no such codes at all.
 * The owner dials these on their own mobile so unanswered calls go to their Profile Pilot number.
 */

export type CarrierGroup = "gsm" | "verizon" | "none" | "unknown";

export type ForwardingSteps = {
  group: CarrierGroup;
  carrierLabel: string;
  /** Codes to dial, in order, each with what it does. */
  dial: Array<{ code: string; what: string }>;
  /** True when we don't know the carrier: `dial` lists alternatives, and the owner dials the one for theirs. */
  pickOne: boolean;
  turnOff: string | null;
  tips: string[];
};

// Number lookups name the network that owns the number, often by its legal name: AT&T numbers come back as
// "New Cingular Wireless", T-Mobile as "Omnipoint" or (after the merger) "Sprint", Verizon as "Cellco Partnership".
// MVNOs that ride one network take that network's codes. Tracfone brands (Straight Talk, Tracfone, Walmart Family
// Mobile) ride any of the three, so they stay "unknown" and the owner sees both sets of codes.
const GSM = /\b(at&t|att|cingular|t-mobile|tmobile|omnipoint|sprint|cricket|mint|metro(?:pcs)?|ultra|h2o|consumer cellular)\b/i;
const VERIZON = /\b(verizon|visible|cellco|total wireless|xfinity|spectrum mobile|charter)\b/i; // not bare "spectrum": T-Mobile numbers can read "Sprint Spectrum"
/** T-Mobile and the brands on its core write the codes with the country's 1 before the number. */
const LEADING_ONE = /\b(t-mobile|tmobile|omnipoint|sprint|mint|metro(?:pcs)?|ultra)\b/i;
/** Google Fi forwards every call or none, from its app. It has no codes, and none for missed calls only. */
const NONE = /\b(google|project) \(?fi\b/i;
/** Reported to forward every call or none on some of its phones, so the owner should ask before relying on it. */
const ASK_FIRST = /\bboost\b/i;

/** Carriers the owner can pick on the setup page when the lookup is wrong or empty. Each maps to its group by name. */
export const CARRIER_CHOICES = [
  "AT&T",
  "T-Mobile",
  "Verizon",
  "Cricket",
  "Mint Mobile",
  "Metro by T-Mobile",
  "Visible",
  "Xfinity Mobile",
  "Spectrum Mobile",
  "Boost Mobile",
  "Google Fi",
  "Other carrier",
] as const;

export function carrierGroup(name: string | null): CarrierGroup {
  if (!name) return "unknown";
  if (NONE.test(name)) return "none";
  if (VERIZON.test(name)) return "verizon";
  if (GSM.test(name)) return "gsm";
  return "unknown";
}

/** A name the owner recognises, from a lookup's legal name ("Cellco Partnership dba Verizon Wireless" reads "Verizon"). */
export function carrierLabel(name: string | null): string | null {
  if (!name) return null;
  if (/\b(cellco|verizon)\b/i.test(name) && !/\b(visible|total wireless|xfinity|spectrum mobile)\b/i.test(name)) return "Verizon";
  if (/\b(new cingular|cingular|at&t|att)\b/i.test(name) && !/\bcricket\b/i.test(name)) return "AT&T";
  if (/\b(omnipoint|t-mobile|tmobile)\b/i.test(name) && !/metro|\bmint\b/i.test(name)) return "T-Mobile";
  return name;
}

/** Digits of the Profile Pilot number without +1, as carriers expect when dialing a code. */
function local(e164: string): string {
  return e164.replace(/^\+1/, "");
}

export function forwardingSteps(carrierName: string | null, voiceNumber: string): ForwardingSteps {
  const n = local(voiceNumber);
  const group = carrierGroup(carrierName);
  const label = carrierLabel(carrierName);
  const tips = [
    "On an iPhone, turn off Live Voicemail first (Settings > Apps > Phone > Live Voicemail), or it answers before forwarding.",
    'Also on an iPhone, set Screen Unknown Callers to Never (Settings > Apps > Phone). With "Ask Reason for Calling" the phone answers new customers itself, and they never reach your line.',
    "On a Google Pixel, turn off automatic Call Screen for unknown callers, or it can pick up before forwarding.",
  ];
  if (carrierName && ASK_FIRST.test(carrierName)) tips.push(`Some ${label} phones can't forward only the calls you miss. Ask ${label} support for "forward when unanswered" before you rely on it, then run the test call.`);
  if (group === "none") {
    return {
      group,
      carrierLabel: label ?? "Google Fi",
      dial: [],
      pickOne: false,
      turnOff: null,
      tips: [
        `${label ?? "Google Fi"} has no code for forwarding only the calls you miss. Its app forwards every call or none, and forwarding every call would stop your phone ringing.`,
        "Ask Google Fi support whether they can forward calls you don't answer. If they can't, missed calls stay with your Google Fi voicemail, and Pilot is the better plan for you.",
      ],
    };
  }

  if (group === "verizon") {
    tips.push("Verizon forwards after 3 to 6 rings and the ring time can't be changed.");
    tips.push("Dial it while you're in the US on Verizon's own network. It keeps working when you travel.");
    tips.push("Verizon can't forward calls while your phone is off or has no signal; those still go to Verizon voicemail.");
    return {
      group,
      carrierLabel: label ?? "Verizon",
      dial: [{ code: `*71${n}`, what: "forwards calls you don't answer or that come in while you're busy" }],
      pickOne: false,
      turnOff: "*73",
      tips,
    };
  }
  if (group === "gsm") {
    const to = LEADING_ONE.test(carrierName ?? "") ? `1${n}` : n;
    return {
      group,
      carrierLabel: label ?? "AT&T or T-Mobile",
      dial: [
        { code: `**61*${to}**20#`, what: "forwards calls you don't answer after 20 seconds" },
        { code: `**67*${to}#`, what: "forwards calls while you're busy" },
        { code: `**62*${to}#`, what: "forwards calls when your phone is off or has no signal" },
      ],
      pickOne: false,
      turnOff: "##004#",
      tips,
    };
  }
  return {
    group,
    carrierLabel: label ?? "your carrier",
    dial: [
      { code: `**61*${n}**20#`, what: "AT&T and Cricket: forwards unanswered calls" },
      { code: `**61*1${n}**20#`, what: "T-Mobile, Mint and Metro: forwards unanswered calls" },
      { code: `*71${n}`, what: "Verizon, Visible, Xfinity, Spectrum: forwards unanswered and busy calls" },
    ],
    pickOne: true,
    turnOff: null,
    tips,
  };
}

/** The code that turns conditional forwarding off again, so missed calls go back to the carrier's voicemail. */
export function forwardingOff(group: CarrierGroup): string {
  switch (group) {
    case "verizon":
      return "dial *73";
    case "gsm":
      return "dial ##004#";
    case "none":
      return "turn off call forwarding in the Google Fi app";
    default:
      return "dial ##004# (or *73 on Verizon)";
  }
}

/** What to try when the test call rang through to carrier voicemail instead of us. */
export function forwardingFix(group: CarrierGroup): string {
  switch (group) {
    case "verizon":
      return "Dial *73 to clear old forwarding, then dial the *71 code again and wait for the confirmation tone before hanging up.";
    case "gsm":
      return "Dial ##004# to clear old forwarding, then dial the **61 code again. If your carrier voicemail still answers, call your carrier and ask them to turn on conditional call forwarding.";
    case "none":
      return "Google Fi has no code for forwarding only missed calls. Ask Google Fi support whether they can turn that on for your number.";
    default:
      return "Your carrier may need conditional call forwarding turned on. Call them and ask for calls to forward when unanswered.";
  }
}
