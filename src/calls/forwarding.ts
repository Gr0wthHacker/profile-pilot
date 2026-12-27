/**
 * Conditional call forwarding codes by carrier, from the spec's carrier table.
 * The owner dials these on their own mobile so unanswered calls go to their Profile Pilot number.
 */

export type CarrierGroup = "gsm" | "verizon" | "unknown";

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
const GSM = /\b(at&t|att|cingular|t-mobile|tmobile|omnipoint|sprint|cricket|mint|metro(?:pcs)?|ultra|h2o|google fi|consumer cellular)\b/i;
const VERIZON = /\b(verizon|visible|cellco|total wireless|xfinity|spectrum mobile|charter)\b/i; // not bare "spectrum": T-Mobile numbers can read "Sprint Spectrum"
/** The spec: Boost and Xfinity support little conditional forwarding. */
const LIMITED = /\b(boost|xfinity)\b/i;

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
  if (carrierName && LIMITED.test(carrierName)) tips.push(`${label} supports little conditional forwarding. If the test call fails, call their support and ask for "forward when unanswered".`);

  if (group === "verizon") {
    tips.push("Verizon forwards after 3 to 4 rings and the ring time can't be changed.");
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
    return {
      group,
      carrierLabel: label ?? "AT&T or T-Mobile",
      dial: [
        { code: `**61*${n}**20#`, what: "forwards calls you don't answer after 20 seconds" },
        { code: `**67*${n}#`, what: "forwards calls while you're busy" },
        { code: `**62*${n}#`, what: "forwards calls when your phone is off or has no signal" },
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
      { code: `**61*${n}**20#`, what: "AT&T, T-Mobile, Cricket, Mint, Metro: forwards unanswered calls" },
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
    default:
      return "Your carrier may need conditional call forwarding turned on. Call them and ask for calls to forward when unanswered.";
  }
}
