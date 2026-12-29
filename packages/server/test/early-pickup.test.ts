import { test } from "node:test";
import assert from "node:assert/strict";
import { startStack, placeCall } from "./harness.ts";
import type { RunReceipt } from "../src/probe/runs.ts";

test("early pickups hear the measured count once, waiting for speech and respecting a status answer", async (t) => {
  const stack = await startStack({ tokenDelayMs: 1, probeWindowMs: 1200, probeRps: 25 });
  t.after(() => stack.stop());
  const { bridge } = stack;
  await bridge.admissions.configurePools([{ pool: "reserved", capMicros: 10_000_000, maxConcurrent: 4 }]);
  await stack.injectFault();
  const { body } = await stack.fireAlert();
  const pickUp = () => placeCall(stack, "primary-oncall", /checking how many/);
  const [idle, asking, status, listening] = await Promise.all([pickUp(), pickUp(), pickUp(), pickUp()]);
  listening.line.info("agentSpeaking", "on");
  const partial = { type: "prompt", voicePrompt: "what", lang: "en-US", last: false } as const;
  asking.line.info("clientSpeaking", "on");
  asking.line.send(partial);
  status.line.send(partial);
  await bridge.settle();
  const receipt = (await bridge.ledger.probeReceipts(body.incidentId)).find((r) => r.kind === "baseline")!.receipt as RunReceipt;
  const { errors, requests } = receipt.windows[0]!;
  const impact = errors + " of the last " + requests + " orders failed";
  await idle.line.waitForText(impact, 1500);
  for (const call of [asking, status, listening]) assert.equal(call.line.texts(), call.greeting);
  listening.line.info("agentSpeaking", "off");
  await listening.line.waitForText(impact, 1500);
  asking.line.info("clientSpeaking", "off");
  await asking.ask("What changed?", /rollback target/);
  await asking.line.waitForText(impact, 1500);
  assert.ok(asking.line.texts().indexOf(impact) > asking.line.texts().indexOf("rollback target"));
  await status.ask("How many failed?", /checkouts failed/);
  for (const call of [idle, asking, status, listening]) {
    await call.ask("What changed?", /rollback target/);
    const counts = call.line.texts().match(new RegExp(errors + " of (?:the last )?" + requests + " ", "g"));
    assert.equal(counts?.length, 1);
    await call.hangUp();
  }
});
