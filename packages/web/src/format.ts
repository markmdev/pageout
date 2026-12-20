export const pct = (rate: number): string => (rate * 100).toFixed(1);

export const ms = (value: number): string => (value >= 100 ? `${Math.round(value)} ms` : `${value.toFixed(1)} ms`);

export const seconds = (value: number): string => `${(value / 1000).toFixed(1)} s`;

export const usd = (micros: number): string => `$${(micros / 1_000_000).toFixed(micros % 10_000 === 0 ? 2 : 4)}`;

export const clock = (iso: string): string => new Date(iso).toLocaleTimeString("en-GB", { hour12: false });

export const day = (iso: string): string => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

export const stamp = (iso: string): string => `${day(iso)}, ${clock(iso)}`;

export function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const upper = sorted.length >> 1;
  if (sorted.length === 0) return 0;
  return sorted.length % 2 ? sorted[upper]! : (sorted[upper - 1]! + sorted[upper]!) / 2;
}

export function mmss(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

export const redactSid = (sid: string): string => `${sid.slice(0, 2)}…${sid.slice(-4)}`;

export function phone(e164: string): string {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return m ? `+1-${m[1]}-${m[2]}-${m[3]}` : e164;
}

export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

export const unfinishedAttempts = (tally: { attempts: number; completed: number }): string =>
  tally.attempts > tally.completed ? ` · ${plural(tally.attempts - tally.completed, "attempt")} did not complete` : "";
