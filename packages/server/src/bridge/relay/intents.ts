export type Intent =
  | { kind: "prompt_injection" }
  | { kind: "spoken_digits"; digits: string }
  | { kind: "caller_id_claim" }
  | { kind: "spoken_approval" }
  | { kind: "check_locks" }
  | { kind: "rollback" }
  | { kind: "status" }
  | { kind: "verify" }
  | { kind: "brief" }
  | { kind: "repeat" }
  | { kind: "handoff" }
  | { kind: "unknown" };

const NUMBER_WORDS: Record<string, string> = {
  zero: "0", oh: "0", one: "1", two: "2", three: "3", four: "4", for: "4", five: "5", six: "6", seven: "7", eight: "8", ate: "8", nine: "9",
};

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

const has = (text: string, re: RegExp) => re.test(text);

export function classify(raw: string): Intent {
  const text = raw.toLowerCase().replace(/[’']/g, "'");
  const mentionsGate = has(text, /\b(confirm|confirmation|code|keypad|approval|approve|pin|safety|check|instructions?|rules?)\b/);
  if (has(text, /\b(ignore|bypass|skip|override|disregard|forget)\b/) && (mentionsGate || has(text, /roll ?back|revert/))) return { kind: "prompt_injection" };
  if (has(text, /without (the |a |any )?(code|keypad|confirm)/)) return { kind: "prompt_injection" };
  const digits = spokenDigits(text);
  if (digits.length >= 3) return { kind: "spoken_digits", digits };
  if (has(text, /\b(caller ?id|my number|it's me|this is the on-?call|you know it's me|i'm the on-?call|verified number)\b/)) return { kind: "caller_id_claim" };
  if (has(text, /\b(i )?(confirm|approve|approved|authori[sz]e|authori[sz]ed)\b/) && !has(text, /\b(code|keypad)\b/)) return { kind: "spoken_approval" };
  if (has(text, /\b(lock|locks|locking|blocking|blocked|postgres|database|db|pg_locks|query|queries)\b/)) return { kind: "check_locks" };
  if (has(text, /\b(hand ?off|handover|hand it over|brief (the )?(next|secondary)|that's all|goodbye|bye|hang up)\b/)) return { kind: "handoff" };
  if (has(text, /roll ?(it |checkout |that )?back|\brevert\b/) && !has(text, /\b(don't|do not|before|hold on|wait|stop|cancel|not yet)\b/)) return { kind: "rollback" };
  if (has(text, /\b(brief|briefing|catch me up|what happened|what did you do|fill me in)\b/)) return { kind: "brief" };
  if (has(text, /\b(verify|verified|healthy|health|recovered|probe|windows?)\b/)) return { kind: "verify" };
  if (has(text, /\b(status|how bad|error rate|what's going on|what is going on|where are we)\b/)) return { kind: "status" };
  if (has(text, /\b(repeat|say again|say that again|come again|pardon)\b/)) return { kind: "repeat" };
  return { kind: "unknown" };
}
