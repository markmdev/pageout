import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { startStack, codeFrom, wrongCode } from "./harness.ts";
import { startAnthropicStub } from "./anthropic-stub.ts";
import { parseTwiml } from "../src/mock-relay/twilio-sim.ts";
import { sid } from "../src/mock-relay/client.ts";
import { listen, close, readBody } from "../src/shared/http.ts";
import { destination, privateText, publicAddress } from "../src/bridge/services.ts";
import { callOrder } from "../src/bridge/phones.ts";
import { llmFromEnv } from "../src/bridge/config.ts";

const resolve = (addresses: string[]) => async () => addresses.map((address) => ({ address, family: 4 }));
test("HTTPS requests refuse private destinations, even when only one answer is private", async () => {
  for (const ip of [
    "127.0.0.1",
    "0.0.0.0",
    "10.0.0.5",
    "169.254.169.254",
    "192.168.3.8",
    "172.16.0.1",
    "100.64.1.1",
    "::",
    "::1",
    "fc00::1",
    "fe80::1",
    "::ffff:7f00:1",
    "64:ff9b::a00:1",
    "2002:7f00:1::",
    "2001:db8::1",
  ])
    assert.equal(publicAddress(ip), false, ip);
  for (const url of ["https://127.0.0.1", "https://[::1]", "https://0177.1", "http://example.org", "https://u:p@example.org", "file:///tmp/no"])
    await assert.rejects(destination(url));
  await assert.rejects(destination("https://example.org", resolve(["1.1.1.1", "10.0.0.2"])));
  assert.equal((await destination("https://example.org", resolve(["1.1.1.1"]))).address.address, "1.1.1.1");
});

test("numeric parts of identifiers survive while approval codes and phone numbers are masked", () => {
  const clean = privateText("west-486284 Team ac7145 1293 pin=764802 +1 (415) 555-0117");
  assert.ok(clean.includes("west-486284") && clean.includes("Team ac7145"));
  assert.doesNotMatch(clean, /1293|764802|415|555|0117/);
});

test("rotation advances weekly and cover excludes the person away", () => {
  const people = ["A", "B", "C"].map((id, position) => ({ id, name: id, position, contact: "", phone: "" }));
  const team = { id: "t", name: "Team", ring: 30, rotation: new Date(10000), cover: null, cover_until: null };
  assert.deepEqual(callOrder(team, people, 9999), people);
  assert.deepEqual(
    callOrder(team, people, 10000).map((p) => p.id),
    ["B", "C", "A"],
  );
  assert.deepEqual(
    callOrder(team, people, 10000 + 7 * 86400000).map((p) => p.id),
    ["C", "A", "B"],
  );
  assert.deepEqual(
    callOrder({ ...team, cover: "C", cover_until: new Date(20000) }, people, 10000).map((p) => p.id),
    ["C", "A"],
  );
});

test("two verified teammates take a group alert, hand off and recover once by keypad", async (t) => {
  const calls: { params: URLSearchParams; sid: string }[] = [];
  const stopped = new Map<string, string>();
  const rest = createServer(async (req, res) => {
    const params = new URLSearchParams(await readBody(req));
    const update = /\/Calls\/(CA[0-9a-f]{32})\.json$/i.exec(req.url ?? "");
    if (update && req.headers.authorization?.startsWith("Basic ")) {
      stopped.set(update[1]!, params.get("Status") ?? "");
      return res.writeHead(200).end("{}");
    }
    if (!req.url?.endsWith("/Calls.json") || !req.headers.authorization?.startsWith("Basic ")) return res.writeHead(400).end();
    const id = sid("CA");
    calls.push({ params, sid: id });
    res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ sid: id }));
  });
  const stub = await startAnthropicStub();
  const stack = await startStack({
    twilioApiBase: "http://127.0.0.1:" + (await listen(rest, 0)),
    transport: { kind: "twilio", phoneNumber: "+14155550100" },
    tokenDelayMs: 1,
    probeWindowMs: 150,
    trafficRps: 0,
    llm: llmFromEnv({ ANTHROPIC_API_KEY: "stub", PAGEOUT_ANTHROPIC_BASE_URL: stub.url }),
  });
  t.after(async () => {
    await stack.stop();
    await close(rest);
    await close(stub.server);
  });
  const { bridge, sim, config } = stack;
  config.limits.dailyMicros = 20_000_000;
  config.limits.number = 20;
  const key = randomBytes(30).toString("base64url");
  const phones = ["+14155550101", "+14155550102", "+14155550103"];
  bridge.services.resolve = resolve(["1.1.1.1"]);
  let fixes = 0,
    passed = 0;
  bridge.services.send = async (op) => {
    if (op.method === "POST") {
      assert.ok(op.key === key && op.url.endsWith("/restore") && op.idempotency && op.payload === "{}");
      fixes++;
    }
    if (op.url.endsWith("/queue")) return { status: 200, text: "Queue is full. " + key };
    if (op.url.endsWith("/health") && fixes) {
      await delay(60);
      passed++;
    }
    return { status: fixes ? 200 : 503, text: "" };
  };
  function browser() {
    let cookie = "";
    return async (path: string, body?: unknown, status = 200, token?: string) => {
      const r = await fetch(stack.bridgeUrl + "/api/" + path, {
        method: body ? "POST" : "GET",
        headers: { cookie, "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      cookie = r.headers.get("set-cookie")?.split(";")[0] ?? cookie;
      const data = (await r.json()) as {
        error?: string;
        id: string;
        code: string;
        team: { id: string };
        order: string[];
        identity: string;
        invite: string;
        token: string;
        services: unknown[];
        incidents: { created: boolean; incidentId: string }[];
        timeline: { kind: string }[];
      };
      assert.equal(r.status, status, path + " " + (data.error ?? ""));
      return data;
    };
  }
  async function hook(n: number, part: string, fields: Record<string, string> = {}) {
    const c = calls.at(n)!;
    const path = new URL(c.params.get("Url")!).pathname + part;
    const r = await sim.webhook(path, { AccountSid: config.twilio.accountSid, CallSid: c.sid, ...fields });
    assert.equal(r.status, 200, path);
    return r.body;
  }
  const first = browser(),
    second = browser(),
    stranger = browser();
  async function signup(api: ReturnType<typeof browser>, index: number, purpose: string, invite?: string) {
    const data = await api("workspace/call", {
      purpose,
      name: ["Sam", "Priya", "Lee"][index],
      phone: phones[index],
      workspace: "North",
      invite,
    });
    const twiml = await hook(-1, "", { AnsweredBy: "human" });
    assert.match(twiml, /<Gather/);
    assert.doesNotMatch(twiml, /ConversationRelay|North|Sam/);
    await hook(-1, "/answer", { Digits: data.code });
    return api("workspace");
  }
  const team = await signup(first, 0, "create");
  assert.ok(team.team?.id);
  await first("workspace/schedule", { order: team.order, ring: 18 });
  const { invite } = await first("workspace/invite", {});
  const roster = await signup(second, 1, "join", invite);
  assert.equal(team.team.id, roster.team.id);
  const positions = (await bridge.db.query("SELECT position FROM pageout.members WHERE team=$1 ORDER BY position", [team.team.id])).rows;
  assert.ok(positions[1].position > positions[0].position, "an invite must append a new position, even after saving a one-person schedule");
  assert.deepEqual(roster.order.slice(0, team.order.length), team.order);
  await first("workspace/schedule", { order: roster.order, ring: 18 });
  await signup(stranger, 2, "create");
  const service = await second("workspace/services", {
    name: "Dispatch",
    health: "https://dispatch.example/health",
    runbook: "Restart the worker. Contact " + phones[0] + ".",
  });
  const id = service.id;
  for (const [kind, name, endpoint] of [
    ["fix", "Deploy previous release", "restore"],
    ["check", "Check shipping queue", "queue"],
  ] as const) {
    await first("workspace/requests", {
      service: id,
      kind,
      name,
      url: "https://dispatch.example/" + endpoint,
      key,
      description: "Use last release.",
    });
  }
  const snapshot = JSON.stringify(await first("workspace"));
  assert.ok(!snapshot.includes(key) && !snapshot.includes(service.token));
  const dbRows = await bridge.db.query("SELECT * FROM pageout.requests");
  assert.ok(!JSON.stringify(dbRows.rows).includes(key));
  assert.equal((await stranger("workspace")).services.length, 0);
  await stranger("workspace/test", { service: id }, 404);
  const path = "hooks/" + id + "/";
  await first(path + "releases", { version: "r7" }, 200, service.token);
  const group = {
    status: "firing",
    alerts: ["A", "B", "C"].map((fingerprint) => ({
      fingerprint,
      status: fingerprint === "B" ? "resolved" : "firing",
      labels: { alertname: "Queue growing" },
    })),
  };
  await first(path + "alerts", group, 401, "wrong");
  const before = calls.length;
  const opened = await first(path + "alerts", group, 201, service.token);
  const incidentId = opened.incidents[0]!.incidentId;
  assert.equal(opened.incidents.length, 2);
  assert.equal(calls.length, before + 2);
  assert.equal(calls[before]!.params.get("MachineDetection"), "Enable");
  assert.equal(calls[before]!.params.get("Timeout"), "18");
  assert.equal(calls[before]!.params.get("To"), phones[0]);
  assert.ok(calls[before]!.params.get("StatusCallback")?.endsWith("/status"));
  await second(path + "alerts", group, 200, service.token);
  await first(path + "alerts", { ...group, status: "resolved" }, 200, service.token);
  assert.equal(calls.length, before + 2);
  await stranger("incident?incidentId=" + incidentId, undefined, 404);
  await stranger("voice-token", { incidentId, role: "primary-oncall" }, 404);
  await hook(before + 1, "", { AnsweredBy: "machine_start" });
  assert.equal(calls.at(-1)!.params.get("To"), phones[1]);
  await hook(before + 1, "/status", { CallStatus: "completed" });
  assert.equal(calls.length, before + 3);
  await hook(-1, "", { AnsweredBy: "human" });
  await hook(-1, "/answer", {});
  assert.equal(calls.at(-1)!.params.get("To"), phones[0]);
  await Promise.all([0, 1].map(() => hook(before, "/status", { CallStatus: "no-answer" })));
  assert.equal(calls.length, before + 5);
  async function answer() {
    const c = calls.at(-1)!;
    const initial = await hook(-1, "", { AnsweredBy: "human" });
    assert.doesNotMatch(initial, /ConversationRelay|Dispatch/);
    const twiml = await hook(-1, "/answer", { SpeechResult: "hello" });
    const line = await sim.openRelay({
      callSid: c.sid,
      twiml,
      status: 200,
      from: c.params.get("From")!,
      to: c.params.get("To")!,
      ...parseTwiml(twiml),
    });
    await line.waitForReplyEnd(0);
    return line;
  }
  const priya = await answer();
  assert.match(priya.texts(), /r7/);
  const ask = async (line: typeof priya, text: string) => {
    const mark = line.received.length;
    line.prompt(text);
    await line.waitForReplyEnd(mark);
    const session = bridge.relay.bySid(line.setup.callSid)!;
    await session.idle();
    await line.waitFor(() => line.received.filter((r) => r.frame.type === "text").length >= session.metrics.tokensSent, 5000, "reply delivery");
    return line.texts(mark);
  };
  assert.match(await ask(priya, "What changed?"), /r7/);
  assert.match(await ask(priya, "check shipping queue"), /Queue is full/);
  const old = codeFrom(await ask(priya, "deploy previous release"));
  priya.prompt("hand off");
  await priya.waitForEnd();
  assert.equal(calls.at(-1)!.params.get("To"), phones[0]);
  const sam = await answer();
  assert.match(sam.texts(), /Priya.*Queue is full/);
  const code = codeFrom(await ask(sam, "deploy previous release"));
  await ask(sam, "yes");
  await ask(sam, code);
  await first("incidents/" + incidentId + "/approve", { code }, 403);
  const bad = sam.received.length;
  sam.dtmf(wrongCode(code) + "#");
  await sam.waitForReplyEnd(bad);
  assert.equal(fixes, 0);
  const start = sam.received.length;
  sam.dtmf(code + "#" + code + "#");
  await sam.waitForReplyEnd(start);
  assert.notEqual((await bridge.ledger.incident(incidentId))?.stage, "resolved");
  await bridge.relay.bySid(sam.setup.callSid)!.idle();
  assert.equal(fixes, 1);
  assert.equal(passed, 3);
  assert.equal((await bridge.ledger.incident(incidentId))?.stage, "resolved");
  stub.reply = () => ({ refusal: true, inputTokens: 11, outputTokens: 3 });
  const response = await ask(sam, "what does the runbook recommend?");
  assert.ok(response.length);
  assert.equal(stub.requests.length, 1);
  const request = stub.requests[0]!;
  assert.ok(request.body.model === "claude-haiku-5-5" && request.body.max_tokens >= 390);
  assert.deepEqual(JSON.parse(request.raw).thinking, { type: "disabled" });
  for (const value of [key, ...phones, code, old, service.token]) assert.ok(!request.raw.includes(value!));
  const cost = (await bridge.db.query("SELECT cost_micros FROM pageout.llm_calls")).rows[0];
  assert.equal(Number(cost.cost_micros), 2.6);
  const report = await (await fetch(stack.bridgeUrl + "/api/record?incidentId=" + incidentId)).status;
  assert.equal(report, 404);
  const log = (await second("incident?incidentId=" + incidentId)).timeline;
  assert.ok(log.some((e) => e.kind === "transcript") && log.some((e) => e.kind === "handoff_briefed"));
  assert.ok(!JSON.stringify(log).includes(key));
  const repeated = await second(path + "alerts", group, 201, service.token);
  assert.notEqual(repeated.incidents[0]!.incidentId, incidentId);
  assert.equal(repeated.incidents[1]!.created, false);
  const nextId = repeated.incidents[0]!.incidentId;
  const ringing = calls.length - 1;
  const token = await first("voice-token", { incidentId: nextId, role: "primary-oncall" });
  assert.equal(stopped.size, 0);
  const browserDial = await sim.dialSdk(token.identity);
  const browserLine = await sim.openRelay(browserDial);
  await browserLine.waitForReplyEnd(0);
  const pending = codeFrom(await ask(browserLine, "deploy previous release"));
  await hook(ringing, "/status", { CallStatus: "no-answer" });
  assert.equal(calls.length, ringing + 1, "a late callback after browser pickup must not page another teammate");
  assert.equal(stopped.get(calls[ringing]!.sid), "canceled");
  assert.doesNotMatch(await hook(ringing, "/answer", { SpeechResult: "hello" }), /ConversationRelay/);
  const browserProposal = await bridge.keypad.pending(nextId);
  assert.equal(browserProposal?.callSid, browserDial.callSid);
  assert.ok(pending.length === 4);
  browserLine.prompt("hand off");
  await browserLine.waitForEnd();
  assert.equal(calls.length, ringing + 2);
  assert.equal(calls.at(-1)!.params.get("To"), phones[1]);
  await browserLine.close();
  await sim.connectAction(browserDial.callSid, browserLine.setup.sessionId, "completed");
  await sam.close();
  await priya.close();
  await first("workspace/logout", {});
  await first("incident?incidentId=" + incidentId, undefined, 404);
  assert.equal((await signup(first, 0, "signin")).team.id, team.team.id);
  const count = calls.length;
  await first("workspace/call", { purpose: "signin", phone: "+442079460100" }, 400);
  config.limits.visitor = 1;
  await first("workspace/call", { purpose: "signin", phone: phones[0] }, 429);
  config.limits.visitor = 12;
  config.limits.number = 1;
  await first("workspace/call", { purpose: "signin", phone: phones[0] }, 429);
  config.limits.number = 20;
  config.limits.dailyMicros = 0;
  await first("workspace/call", { purpose: "signin", phone: phones[0] }, 429);
  assert.equal(calls.length, count);
  config.limits.dailyMicros = 20_000_000;
  await first("workspace/call", { purpose: "signin", phone: phones[2] });
  await hook(-1, "", { AnsweredBy: "human" });
  await hook(-1, "/answer", { Digits: "9" });
  await first("workspace/call", { purpose: "signin", phone: phones[2] }, 403);
  assert.equal(calls.length, count + 1);
});
