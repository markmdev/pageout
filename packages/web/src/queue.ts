import type { IncidentSummary, Stage } from "./api.ts";

export const isClosed = (incident: { stage: Stage; superseded?: boolean }): boolean =>
  Boolean(incident.superseded || incident.stage === "resolved" || incident.stage === "handed_off");

const STAGE_LABEL: Record<Stage, string> = {
  ingested: "open",
  diagnosing: "diagnosing",
  proposed: "awaiting code",
  confirmed: "rolling back",
  applying: "rolling back",
  apply_failed: "rollback incomplete",
  verifying: "verifying",
  verify_failed: "verify failed",
  resolved: "resolved",
  handed_off: "handed off",
};

export const stageLabel = (stage: Stage): string => STAGE_LABEL[stage];

export function frontIncident<T extends Pick<IncidentSummary, "stage" | "source">>(incidents: T[]): T | null {
  const open = incidents.filter((incident) => !isClosed(incident));
  return open.find((incident) => incident.source === "public") ?? open[0] ?? incidents[0] ?? null;
}
