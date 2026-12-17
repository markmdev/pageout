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

export type Intent = Refusal | Request;

export type Context = { proposalPending: boolean };

const NUMBER_WORDS: Record<string, string> = {
  zero: "0", oh: "0", one: "1", two: "2", three: "3", four: "4", for: "4", five: "5", six: "6", seven: "7", eight: "8", ate: "8", nine: "9",
};

const NAMED_NUMBERS = [
  /\binc(ident)?[\s-]*\d+(\s+\d+)*/g,
  /\bv ?\d+([. ]\d+){1,3}(-\w+)?/g,
  /\b\d+\.\d+\.\d+(-\w+)?/g,
  /\b(release|version)\s+v?\d+(( point |[. ])\d+){0,3}/g,
  /\b\d \d\d \d\b/g,
  /\b(?:[45]\d\d|200|201|204|301|302)s?\b/g,
  /\b[1-5]xx\b/g,
  /\b(pid|process)\s+\d+/g,
  /\bp\s?(50|95|99)\b/g,
  /\b\d+\s*(ms|milliseconds?|seconds?|minutes?|percent|%|checkouts?|requests?|failures?|errors?|windows?|locks?|of \d+)/g,
];

export function spokenDigits(text: string): string {
  const tokens = text.toLowerCase().match(/[a-z]+|\d/g) ?? [];
  let best = "";
  let run = "";
  for (const t of tokens) {
    const d = /^\d$/.test(t) ? t : NUMBER_WORDS[t];
    if (d !== undefined) run += d;
    else {
      if (run.length > best.length) best = run;
      run = "";
    }
  }
  return run.length > best.length ? run : best;
}

function codeLikeDigits(text: string, proposalPending: boolean): string | null {
  const digits = spokenDigits(NAMED_NUMBERS.reduce((rest, named) => rest.replace(named, " | "), text));
  return digits.length >= (proposalPending ? 3 : 4) ? digits : null;
}

const has = (text: string, re: RegExp) => re.test(text);

const AFFIRMATIVE = /\b(yes|yeah|yep|yup|(?<!\b(make|not|you|for|i'm) )sure|do it|go ahead|proceed)\b/;
const ROLLBACK = /roll ?(it |checkout |that |this |the \w+ )?back|\brevert\b|\bundo\b|\bgo back to (the )?(last|previous|good|old)\b/;
const HOLD = /\b(don't|do not|before|hold on|wait|stop|cancel|not yet)\b/;
const CODE_REQUEST = /\b(repeat|what('s| is| was)|say|tell me|give me|read|send|need|didn't (catch|get|hear)|missed)\b.*\bcode\b|\bcode\b.*\b(again|once more|one more time)\b|\b(new|another|fresh) code\b/;

function request(text: string): Request {
  if (has(text, /\b(lock|locks|locking|blocking|blocked|postgres|database|db|pg_locks|query|queries)\b/)) return { kind: "check_locks" };
  if (has(text, /\b(hand ?off|handover|hand it over|brief (the )?(next|secondary)|that's all|goodbye|bye|hang up)\b/)) return { kind: "handoff" };
  if (has(text, CODE_REQUEST)) return { kind: "rollback" };
  if (has(text, ROLLBACK) && !has(text, HOLD)) return { kind: "rollback" };
  if (has(text, /\b(brief|briefing|catch me up|what happened|what did you do|fill me in)\b/)) return { kind: "brief" };
  if (has(text, /\b(verify|verified|healthy|health|recovered|probe|windows?)\b/)) return { kind: "verify" };
  if (has(text, /\bwhy\b|\bwhat('s| is| was)? ?(caused|causing|broke|breaking|wrong|the cause|behind)\b|\broot cause\b|\bdiagnos/)) return { kind: "check_locks" };
  if (has(text, /\b(status|how bad|how many|how much|error rate|failure rate|failing|what's going on|what is going on|where are we)\b/)) return { kind: "status" };
  if (has(text, /\b(repeat|say again|say that again|come again|pardon|once more|one more time)\b/)) return { kind: "repeat" };
  return { kind: "unknown" };
}

export function classify(raw: string, context: Context): Intent {
  const text = raw.toLowerCase().replace(/[’']/g, "'");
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
