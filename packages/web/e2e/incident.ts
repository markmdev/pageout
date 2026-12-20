import { expect, type APIRequestContext } from "@playwright/test";

export const SHOTS = process.env.PAGEOUT_SHOTS ?? "test-results/shots";

type Current = { incident: { id: string; stage: string } | null; standing?: { canRestage: boolean }; timeline?: { kind: string }[] };

export async function freshIncident(request: APIRequestContext): Promise<string> {
  const current = (await (await request.get("/api/incident")).json()) as Current;
  if (!current.incident || current.standing?.canRestage) expect((await request.post("/api/sandbox/restage")).status()).toBe(201);
  else {
    expect(current.incident.stage, "start on a freshly staged incident").toBe("ingested");
    expect(current.timeline?.some((entry) => entry.kind === "call_started"), "no call has touched this incident yet").toBe(false);
  }
  return ((await (await request.get("/api/incident")).json()) as { incident: { id: string } }).incident.id;
}
