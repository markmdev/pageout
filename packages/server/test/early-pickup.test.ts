import { test } from "node:test";
import assert from "node:assert/strict";
import { llmFromEnv } from "../src/bridge/config.ts";
import { close } from "../src/shared/http.ts";
import { startAnthropicStub, toolResults } from "./anthropic-stub.ts";
import { codeFrom, freshDatabase, startStack, placeCall } from "./harness.ts";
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

test("a pending count leaves the model free to run a second tool and answer the question", async (t) => {
  await freshDatabase();
  const stub = await startAnthropicStub();
  t.after(() => close(stub.server));
  const stack = await startStack({
    llm: llmFromEnv({ ANTHROPIC_API_KEY: "stub", PAGEOUT_ANTHROPIC_BASE_URL: stub.url }),
    probeWindowMs: 1200,
    probeRps: 25,
    tokenDelayMs: 1,
  });
  t.after(() => stack.stop());
  stub.reply = (body) =>
    toolResults(body).length
      ? { text: ["Yes, you can still roll back. I just need a keypad code."] }
      : { tool: ["get_incident_status", "inspect_locks"] };
  await stack.injectFault();
  const { body } = await stack.fireAlert();
  await stack.bridge.admissions.configurePools([{ pool: "reserved", capMicros: 10_000_000, maxConcurrent: 3 }]);
  const pickUp = () => placeCall(stack, "primary-oncall", /checking how many/);
  const [call, other, speaking] = await Promise.all([pickUp(), pickUp(), pickUp()]);
  for (const caller of [call, other, speaking]) {
    caller.line.send({ type: "prompt", voicePrompt: "can", lang: "en-US", last: false });
  }
  speaking.line.info("agentSpeaking", "on");
  await stack.bridge.settle();
  const receipt = (await stack.bridge.ledger.probeReceipts(body.incidentId))[0]!.receipt as RunReceipt;
  const { errors, requests } = receipt.windows[0]!;
  const answer = await call.ask("Can you still fix this from here?", /failed/);
  const count = new RegExp(errors + " of (?:the last )?" + requests + " ", "g");
  assert.equal(answer.match(count)?.length, 1, answer);
  assert.equal(stub.requests.length, 2);
  assert.ok(answer.startsWith(errors + " of the last " + requests + " orders failed."));
  assert.match(answer, /Yes, you can still roll back/);
  const [status, locks] = toolResults(stub.requests[1]!.body).map((text) => JSON.parse(text));
  assert.equal(status.noActionBaseline.countAlreadySpoken, true);
  assert.equal(status.noActionBaseline.failed, errors);
  assert.equal(status.noActionBaseline.requests, requests);
  assert.ok(Array.isArray(locks.blockers));
  stub.reply = () => ({ text: ["I can hear you."] });
  const unrelated = await other.ask("Can you hear me?", /I can hear you/);
  assert.equal(unrelated.match(count)?.length, 1, unrelated);
  stub.reply = (body) => {
    const [result] = toolResults(body);
    if (!result) return { tool: "get_incident_status" };
    const baseline = JSON.parse(result).noActionBaseline;
    const measured = !baseline.countAlreadySpoken && baseline.failed !== undefined;
    return { text: [measured ? `${baseline.failed} of ${baseline.requests} orders failed. ` : "", "Rollback is available."] };
  };
  const mark = speaking.line.received.length;
  await speaking.ask("How many orders failed and can you fix it?", /available/);
  speaking.line.info("agentSpeaking", "off");
  await speaking.ask("What changed?", /rollback target/);
  assert.equal(speaking.line.texts(mark).match(count)?.length, 1);
  const deferred = JSON.parse(toolResults(stub.requests.at(-1)!.body)[0]!);
  assert.equal(deferred.noActionBaseline.countPending, true);
  await speaking.hangUp();
  await other.hangUp();
  await call.hangUp();
});

test("a count delivered after a code leaves repeat intact, and a disconnected caller hears the count on reconnect", async (t) => {
  await freshDatabase();
  const stack = await startStack({ tokenDelayMs: 1, probeWindowMs: 1500 });
  t.after(() => stack.stop());
  await stack.injectFault();
  const { body } = await stack.fireAlert();
  const pickUp = () => placeCall(stack, "primary-oncall", /checking how many/);
  const [caller, returning] = await Promise.all([pickUp(), pickUp()]);
  await returning.line.drop();
  const code = codeFrom(await caller.ask("Roll it back", /then pound/));
  await stack.bridge.settle();
  const receipt = (await stack.bridge.ledger.probeReceipts(body.incidentId))[0]!.receipt as RunReceipt;
  const { errors, requests } = receipt.windows[0]!;
  const impact = errors + " of the last " + requests + " orders failed.";
  await caller.line.waitForText(impact, 3000);
  assert.ok(codeFrom(await caller.ask("Repeat that", /then pound|orders failed/)) === code);
  const mark = returning.line.received.length;
  await returning.line.reconnect();
  await returning.line.waitForText(impact, 3000, mark);
  await returning.ask("What changed?", /rollback target/);
  assert.equal(returning.line.texts(mark).split(impact).length, 2);
  await caller.hangUp();
  await returning.hangUp();
});

test("a count due between keypad digits stays silent and is retired when the code is accepted", async (t) => {
  await freshDatabase();
  const stack = await startStack({ tokenDelayMs: 1, probeWindowMs: 1500, probeRps: 80 });
  t.after(() => stack.stop());
  await stack.injectFault();
  const { body } = await stack.fireAlert();
  const call = await placeCall(stack, "primary-oncall", /checking how many/);
  const code = codeFrom(await call.ask("Roll it back", /then pound/));
  const mark = call.line.received.length;
  call.line.dtmf(code.slice(0, 2));
  await stack.bridge.settle();
  const receipt = (await stack.bridge.ledger.probeReceipts(body.incidentId))[0]!.receipt as RunReceipt;
  assert.equal(receipt.kind, "baseline");
  await call.key(code.slice(2) + "#", /Recovered/);
  await call.ask("What changed?", /rollback target/);
  assert.match(call.line.texts(mark), /^Confirmed/);
  assert.doesNotMatch(call.line.texts(mark), /of the last .* orders failed/);
  await call.hangUp();
});
