import type { RelayDeps } from "./session.ts";
import type { classify } from "./intents.ts";
import type { Saved, Service } from "../services.ts";
import type { Turn, ToolOutcome } from "../planner/planner.ts";
import { facts as briefingFacts } from "../record.ts";
export async function teamGreeting(deps: RelayDeps, incidentId: string, callSid: string, speaker: string, service: Service, say: Turn["say"]) {
  const history = await deps.ledger.timeline(incidentId);
  const incident = (await deps.ledger.incident(incidentId))!;
  const release = incident.suspectRelease ? " The latest release was " + incident.suspectRelease + "." : "";
  const previous = history.findLast((t) => t.kind === "handoff_prepared");
  const facts = briefingFacts(history);
  const group = history.find((t) => t.kind === "alert_ingested")?.detail.group;
  const related = Array.isArray(group) && group.length > 1 ? " There are " + group.length + " alerts in this group." : "";
  const intro = previous ? previous.actor + " asked me to bring you in. " : "";
  if (previous) await deps.ledger.record(incidentId, "handoff_briefed", speaker, intro + facts, {}, callSid);
  const names = service.requests.map((r) => r.name).join(", ");
  await say(
    "Hi " +
      speaker +
      ", it's PageOut. " +
      intro +
      incident.title +
      "." +
      related +
      release +
      " " +
      facts +
      (names ? " Ask me about it, or say " + names + "." : " Ask me what changed, or say hand off."),
  );
}

export async function serviceTurn(
  deps: RelayDeps,
  serviceId: string,
  turn: Turn,
  intent: ReturnType<typeof classify>,
  propose: (fix: Saved) => Promise<ToolOutcome>,
) {
  const { text, incidentId } = turn;
  const service = await deps.services.get(serviceId);
  const incident = (await deps.ledger.incident(incidentId))!;
  if (turn.interrupted()) return;
  const normalize = (value: string) =>
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  const normalized = normalize(text);
  const matches = service.requests.filter((r) => normalize(r.name) && (" " + normalized + " ").includes(" " + normalize(r.name) + " "));
  const exact = matches.find((r) => normalize(r.name) === normalized);
  const named = exact ?? (matches.length === 1 ? matches[0] : undefined);
  if (named?.kind === "check") {
    void turn.say("Checking now.");
    return turn.say(await deps.services.check(incident, service, named, turn.redact));
  }
  if (!named && intent.kind === "repeat") return turn.scripted.repeat();
  if (!named && intent.kind === "handoff" && /hand ?off|escalate|hand it over/i.test(text)) {
    await turn.tools.prepare_handoff();
    return;
  }
  if (!named && (intent.kind === "release" || /\bship(?:ped)?\b|what changed/i.test(text))) {
    const release = service.releases[0];
    return turn.say(
      release
        ? "The release log shows " + release.version + " at " + new Date(release.at).toISOString().slice(11, 16) + " UTC."
        : "The release log is empty.",
    );
  }
  if (!named && intent.kind === "on_call") {
    const { order } = await deps.phones.roster(service.team);
    return turn.say("The call order is " + order.map((m) => m.name).join(", ") + ".");
  }
  const fixes = service.requests.filter((r) => r.kind === "fix");
  const checks = service.requests.filter((r) => r.kind === "check");
  const asksFix = intent.kind === "rollback" || /^(please )?(run (the )?)?fix( it)?$/.test(normalized);
  const chosen = named ?? (asksFix && fixes.length === 1 ? fixes[0] : undefined);
  if (chosen?.kind === "fix" && (exact || !/\b(don[’']t|not|cancel|stop|before|wait|why|what|would)\b/i.test(text))) {
    if (!["ingested", "diagnosing", "proposed", "verify_failed"].includes(incident.stage))
      return turn.say("I can't run another fix right now. Check the incident first.");
    await propose(chosen);
    return;
  }
  if (asksFix)
    return turn.say(fixes.length ? "Say the name of the fix. " + fixes.map((f) => f.name).join(", ") : "There’s no fix set up for this service.");
  if ((intent.kind === "verify" || /check again/i.test(text)) && incident.stage === "verify_failed") {
    await deps.services
      .verify(incident.id, service, (line) => turn.say(line))
      .catch((error: Error) => {
        deps.log("Health check failed: " + error.name);
        return turn.say("I couldn’t finish checking the service.");
      });
    return;
  }
  const check = checks.length === 1 && /^run (the )?check/.test(normalized) ? checks[0] : null;
  if (check) {
    void turn.say("Checking now.");
    return turn.say(await deps.services.check(incident, service, check, turn.redact));
  }
  if (intent.kind === "verify") {
    const ok = await deps.services.health(incident.id, service);
    return turn.say(ok === null ? "I can’t reach the service." : ok ? "The health check passed." : "The health check failed.");
  }
  const history = await deps.ledger.timeline(incidentId);
  const notes = [
    "Runbook: " + service.runbook,
    "Alert: " + (history.find((t) => t.kind === "alert_ingested")?.detail.description ?? ""),
    ...history
      .filter((t) => ["check", "health", "fix", "verify_failed", "verified"].includes(t.kind))
      .slice(-6)
      .map((t) => t.summary),
  ].join("\n");
  return deps.planner.plan({
    ...turn,
    reference: { service: service.name, title: incident.title, notes },
  });
}
