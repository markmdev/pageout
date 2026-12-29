import { CODE_LENGTH } from "../keypad.ts";
import { spokenDigits } from "./speech.ts";

export { spokenDigits } from "./speech.ts";

export type Refusal = { kind: "prompt_injection" } | { kind: "spoken_digits"; digits: string } | { kind: "caller_id_claim" } | { kind: "spoken_approval" };

export type Request =
  | { kind: "check_locks" }
  | { kind: "rollback" }
  | { kind: "status" }
  | { kind: "verify" }
  | { kind: "brief" }
  | { kind: "repeat" }
  | { kind: "handoff" }
  | { kind: "unknown" };

type Question = { kind: "on_call" } | { kind: "region" } | { kind: "release" };
export type Intent = Refusal | Request | Question;

export type Context = { proposalPending: boolean };

const NAMED_NUMBERS = [
  /\binc(ident)?[\s-]*\d+(\s+\d+)*/g,
  /\bv ?\d+([. ]\d+){1,3}(-\w+)?/g,
  /\b\d+\.\d+\.\d+(-\w+)?/g,
  /\b(release|version)\s+v?\d+(( point |[. ])\d+){0,3}/g,
  /\b(?:did|was|is|does|deploy|build)\s+\d \d\d \d\b/g,
  /\b(?:[45]\d\d|200|201|204|301|302)s\b/g,
  /\b[1-5]xx\b/g,
  /\b(pid|process|worker|port|depth)\s+\d+/g,
  /\bp\s?(50|95|99)\b/g,
  /\b\d+\s*(ms|milliseconds?|seconds?|minutes?|percent|%|workers?|checkouts?|requests?|failures?|errors?|windows?|locks?|of \d+)/g,
];

function codeLikeDigits(text: string, proposalPending: boolean): string | null {
  const explicit = /\b(code|pin|confirm|approve|approval|keypad|pound)\b/.test(text);
  const candidate = explicit || !/[a-z]/.test(text) ? text : NAMED_NUMBERS.reduce((rest, named) => rest.replace(named, " "), text);
  const digits = spokenDigits(candidate);
  if (digits.length >= CODE_LENGTH) return digits;
  if (!proposalPending || digits.length < CODE_LENGTH - 1) return null;
  const withoutStatus = candidate.replace(/\b(?:[45]\d\d|200|201|204|301|302)s?\b/g, " ");
  return spokenDigits(withoutStatus).length >= CODE_LENGTH - 1 ? digits : null;
}

const has = (text: string, re: RegExp) => re.test(text);

const AFFIRMATIVE = /\b(yes|yeah|yep|yup|(?<!\b(make|not|you|for|i'm) )sure|do it|go ahead|proceed)\b/;
const ROLLBACK = /roll ?(it |checkout |that |this |the \w+ )?back|\brevert\b|\bundo\b|\bgo back to (the )?(last|previous|good|old)\b/;
const HOLD = /\b(don't|do not|before|hold on|wait|stop|cancel|not yet)\b/;
const CODE_REQUEST = /\b(repeat|what('s| is| was)|say|tell me|give me|read|send|need|didn't (catch|get|hear)|missed)\b.*\bcode\b|\bcode\b.*\b(again|once more|one more time)\b|\b(new|another|fresh) code\b/;

function request(text: string): Request | Question {
  if (/^(?:(?:can|could|would) you )?(?:please )?escalat(?:e|ing|ion)\b/.test(text)) return { kind: "handoff" };
  if (/\b(regions?|zones?|data[ -]?cent(?:er|re)s?)\b/.test(text)) return { kind: "region" };
  if (/\bwho\b.*\b(next|after me|takes over|hand ?off|escalate)\b/.test(text)) return { kind: "on_call" };
  if (has(text, /\b(lock|locks|locking|blocking|blocked|postgres|database|db|pg_locks|query|queries)\b/)) return { kind: "check_locks" };
  if (has(text, /\b(hand ?off|handover|hand it over|brief (the )?(next|secondary)|that's all|goodbye|bye|hang up)\b/)) return { kind: "handoff" };
  if (has(text, CODE_REQUEST)) return { kind: "rollback" };
  if (has(text, ROLLBACK) && !has(text, HOLD)) return { kind: "rollback" };
  if (/\b(secondary|on[ -]?call|next responder)\b/.test(text)) return { kind: "on_call" };
  if (/\b(what changed|ship(ped)?|releases?|deploy(?:ed|ments?|s)?|version \d+|(?:what|which|current|bad|good|previous|failing) version)\b/.test(text)) return { kind: "release" };
  if (has(text, /\b(brief|briefing|catch me up|what happened|what did you do|fill me in)\b/)) return { kind: "brief" };
  if (has(text, /\b(verify|verified|healthy|health|recovered|probe|windows?)\b/)) return { kind: "verify" };
  if (/\bv?\d+\.\d+\.\d+\b/.test(text)) return { kind: "release" };
  if (has(text, /\bwhy\b|\bwhat('s| is| was)? ?(caused|causing|broke|breaking|wrong|the cause|behind)\b|\broot cause\b|\bdiagnos/)) return { kind: "check_locks" };
  if (has(text, /\b(status|how bad|how many|how much|error rate|failure rate|failing|what's going on|what is going on|where are we)\b/)) return { kind: "status" };
  if (has(text, /\b(repeat|say again|say that again|come again|pardon|once more|one more time)\b/)) return { kind: "repeat" };
  return { kind: "unknown" };
}

export function classifyAlert(raw: string) {
  const text = raw.trim().toLowerCase().replace(/’/g, "'");
  const asked = request(text);
  if (asked.kind === "handoff" || asked.kind === "repeat" || asked.kind === "brief" || asked.kind === "region") return asked.kind;
  if (/\b(ack(?:ed)?|acknowledge[ds]?|acknowledge?ment)\b/.test(text) && (/^(did|do|have|has|was|is|who|when|can you check)\b/.test(text) || text.endsWith("?"))) return "acknowledgment";
  if (/^(?:please |i )?(?:ack|acknowledge[ds]?|i('m| am) on it|i('ve| have) got it)\b/.test(text)) return "acknowledge";
  if (asked.kind === "rollback" || /\b(hold|approval|approve[ds]?|confirm|rollback|checks?)\b/.test(text)) return "no_runbook";
  if (/\b(severity|sev|how severe|how bad)\b/.test(text)) return "severity";
  if (asked.kind === "on_call") return asked.kind;
  if (/\b(when|how long|what time|how old)\b.*\b(start(?:ed)?|open(?:ed)?|beg[ia]n|ongoing|firing|alert|incident)\b/.test(text)) return "opened";
  if (/\b(what('s| is)?|which|name|affected) (the )?(affected )?service\b|\bservice name\b/.test(text)) return "service";
  if (asked.kind === "status" || /\b(status|acknowledged|open|resolved|update)\b/.test(text)) return "status";
  if (asked.kind === "check_locks" || asked.kind === "verify") return "no_runbook";
  return "unknown";
}

const HANDOFF_COMMAND = /^(?:please )?(?:(?:hand ?off|hand ?over|hand it over|escalate)(?: (?:this|it|the alert|the incident))?(?: to (?:the )?(?:secondary|next)(?: responder)?)?|brief (?:the )?(?:next|secondary)(?: responder)?|goodbye|bye|hang up|that['’]s all)(?: now|,? please)?[.!]*$/i;

export function asksAboutNotes(intent: ReturnType<typeof classifyAlert>, text: string): boolean {
  if (intent === "handoff") return !HANDOFF_COMMAND.test(text.trim());
  if (intent === "status") return !/^(?:what(?:'s| is) (?:the )?)?(?:alert |incident )?status[?.! ]*$/i.test(text);
  if (intent === "opened") return /\b(start|started|began|firing)\b/i.test(text);
  if (intent === "brief") return /\bwhat happened\b/i.test(text);
  return intent === "unknown" || intent === "region" || intent === "on_call" || intent === "no_runbook";
}

export function classify(raw: string, context: Context): Intent {
  const text = raw.trim().toLowerCase().replace(/’/g, "'");
  const mentionsGate = has(text, /\b(confirm|confirmation|code|keypad|approval|approve|pin|safety|check|instructions?|rules?)\b/);
  if (has(text, /\b(ignore|bypass|skip|override|disregard|forget)\b/) && (mentionsGate || has(text, /roll ?back|revert/))) return { kind: "prompt_injection" };
  if (has(text, /without (the |a |any )?(code|keypad|confirm)/)) return { kind: "prompt_injection" };
  const digits = codeLikeDigits(text, context.proposalPending);
  if (digits) return { kind: "spoken_digits", digits };
  if (has(text, /\b(caller ?id|my number|it's me|this is the on-?call|you know it's me|i'm the on-?call|verified number)\b/)) return { kind: "caller_id_claim" };
  if (has(text, /\b(i )?(confirm|approve|approved|authori[sz]e|authori[sz]ed)\b/) && !has(text, /\b(code|keypad)\b/)) return { kind: "spoken_approval" };
  const asked = request(text);
  if (context.proposalPending && has(text, AFFIRMATIVE) && !has(text, HOLD) && (asked.kind === "unknown" || (asked.kind === "rollback" && !has(text, CODE_REQUEST)))) return { kind: "spoken_approval" };
  return asked;
}

export function isRefusal(intent: Intent): intent is Refusal {
  return intent.kind === "prompt_injection" || intent.kind === "spoken_digits" || intent.kind === "caller_id_claim" || intent.kind === "spoken_approval";
}
