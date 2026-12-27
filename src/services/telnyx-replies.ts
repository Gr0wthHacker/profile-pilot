import { STOP_WORDS } from "./inbound.js";

/**
 * Telnyx answers STOP and START itself, with these. Ours can't be delivered after a STOP: the block is already on.
 * They are typed into the Telnyx messaging profile by hand (npm run texting-registration prints them), and the setup
 * check compares what is there with what is here.
 */
export const TELNYX_STOP_REPLY = "Profile Pilot: you're unsubscribed and won't get more texts. Your account will be closed in up to 3 days. Changed your mind? Reply START before then.";
export const TELNYX_START_REPLY = "Profile Pilot: texts are on. Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to cancel.";
/** Every word we count as STOP, and the spellings with a space or a dash that Telnyx matches as they are. */
export const TELNYX_STOP_KEYWORDS = [...STOP_WORDS, "STOP ALL", "OPT OUT", "OPT-OUT"];
