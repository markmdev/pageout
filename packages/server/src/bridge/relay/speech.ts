import type { WindowVerdict } from "../../probe/runs.ts";

const NUMBERS = new Map<string, string>([
  ["zero", "0"], ["oh", "0"], ["one", "1"], ["two", "2"], ["three", "3"], ["four", "4"], ["for", "4"],
  ["five", "5"], ["six", "6"], ["seven", "7"], ["eight", "8"], ["ate", "8"], ["nine", "9"],
  ["ten", "10"], ["eleven", "11"], ["twelve", "12"], ["thirteen", "13"], ["fourteen", "14"], ["fifteen", "15"],
  ["sixteen", "16"], ["seventeen", "17"], ["eighteen", "18"], ["nineteen", "19"],
  ["twenty", "20"], ["thirty", "30"], ["forty", "40"], ["fifty", "50"], ["sixty", "60"],
  ["seventy", "70"], ["eighty", "80"], ["ninety", "90"],
]);
const REPEATS = new Map([["double", 2], ["triple", 3]]);
const SEPARATORS = new Set(["and", "then", "point", "dash", "hyphen", "space", "comma"]);
const TOKEN = /[a-z]+|\p{Nd}+/giu;

export function spokenImpact(window: WindowVerdict): string {
  return `${window.errors} of the last ${window.requests} orders failed.`;
}

export function publicReply(text: string, privateDigits: string): string {
  return privateDigits ? text.replace(privateDigits, privateDigits.replace(/\d/g, "•")) : text;
}

function number(token: string): string | undefined {
  return /^\p{Nd}/u.test(token) ? token : NUMBERS.get(token);
}

// WHY: partial transcripts can be replayed separately. Waiting for four digits would already have published the prefix.
export function maskSpeech(text: string): string {
  return text.normalize("NFKC").replace(TOKEN, (t, index, source) => {
    const word = t.toLowerCase();
    if (word === "for" && /^\s+(?:a|the|me|us|you|it|that|this|another)\b/i.test(source.slice(index + t.length))) return t;
    return number(word) === undefined ? t : "•";
  });
}

export function spokenDigits(text: string): string {
  let best = "";
  let run = "";
  let repeat = 1;
  let tens = false;
  let thousands = 0;
  let hundreds = 0;
  const finish = () => {
    if (thousands || hundreds) run = String(thousands + hundreds + Number(run));
    if (run.length > best.length) best = run;
    run = "";
    thousands = hundreds = 0;
  };
  for (const token of text.normalize("NFKC").toLowerCase().match(TOKEN) ?? []) {
    if (SEPARATORS.has(token)) continue;
    const count = REPEATS.get(token);
    if (count) {
      repeat = count;
      continue;
    }
    const digits = number(token);
    if (digits !== undefined) {
      if (tens && /^[1-9]$/.test(digits)) run = run.slice(0, -1);
      run += digits.repeat(repeat);
    } else if (token === "thousand" && run.length === 1) {
      thousands = Number(run) * 1000;
      run = "";
    } else if (token === "hundred" && run.length === 1) {
      hundreds = Number(run) * 100;
      run = "";
    } else {
      finish();
    }
    tens = token.endsWith("ty") && digits !== undefined;
    repeat = 1;
  }
  finish();
  return best;
}
