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
  turnOff: string | null;
  tips: string[];
};

const GSM = /\b(at&t|att|t-mobile|tmobile|cricket|mint|metro|ultra|h2o|straight talk|tracfone|google fi)\b/i;
const VERIZON = /\b(verizon|visible|cellco|total wireless|xfinity|spectrum)\b/i;
const LIMITED = /\b(boost|xfinity)\b/i;

export function carrierGroup(name: string | null): CarrierGroup {
  if (!name) return "unknown";
  if (VERIZON.test(name)) return "verizon";
  if (GSM.test(name)) return "gsm";
  return "unknown";
}

/** Digits of the Profile Pilot number without +1, as carriers expect when dialing a code. */
function local(e164: string): string {
  return e164.replace(/^\+1/, "");
}

export function forwardingSteps(carrierName: string | null, voiceNumber: string): ForwardingSteps {
  const n = local(voiceNumber);
  const group = carrierGroup(carrierName);
  const tips = [
    "On an iPhone, turn off Live Voicemail first (Settings > Apps > Phone > Live Voicemail), or it answers before forwarding.",
  ];
  if (carrierName && LIMITED.test(carrierName)) tips.push(`${carrierName} supports little conditional forwarding. If the test call fails, call their support and ask for "forward when unanswered".`);

  if (group === "verizon") {
    tips.push("Verizon forwards after 3 to 4 rings and the ring time can't be changed.");
    return {
      group,
      carrierLabel: carrierName ?? "Verizon",
      dial: [{ code: `*71${n}`, what: "forwards calls you don't answer or that come in while you're busy" }],
      turnOff: "*73",
      tips,
    };
  }
  if (group === "gsm") {
    return {
      group,
      carrierLabel: carrierName ?? "AT&T or T-Mobile",
      dial: [
        { code: `**61*${n}**20#`, what: "forwards calls you don't answer after 20 seconds" },
        { code: `**67*${n}#`, what: "forwards calls while you're busy" },
        { code: `**62*${n}#`, what: "forwards calls when your phone is off or has no signal" },
      ],
      turnOff: "##004#",
      tips,
    };
  }
  return {
    group,
    carrierLabel: carrierName ?? "your carrier",
    dial: [
      { code: `**61*${n}**20#`, what: "AT&T, T-Mobile, Cricket, Mint: forwards unanswered calls" },
      { code: `*71${n}`, what: "Verizon: forwards unanswered and busy calls" },
    ],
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
