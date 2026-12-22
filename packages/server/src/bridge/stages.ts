export const STAGES = [
  "ingested",
  "diagnosing",
  "proposed",
  "confirmed",
  "applying",
  "verifying",
  "resolved",
  "verify_failed",
  "apply_failed",
  "handed_off",
] as const;
export type Stage = (typeof STAGES)[number];

export const TRANSITIONS: Record<Stage, readonly Stage[]> = {
  ingested: ["diagnosing", "handed_off"],
  diagnosing: ["proposed"],
  proposed: ["confirmed", "diagnosing"],
  confirmed: ["applying"],
  applying: ["verifying", "apply_failed"],
  verifying: ["resolved", "verify_failed"],
  verify_failed: ["diagnosing", "verifying"],
  apply_failed: ["diagnosing"],
  resolved: ["handed_off"],
  handed_off: [],
};

export function sourcesFor(to: Stage): Stage[] {
  return STAGES.filter((from) => TRANSITIONS[from].includes(to));
}
