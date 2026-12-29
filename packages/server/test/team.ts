import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { startStack } from "./harness.ts";
import { startAnthropicStub } from "./anthropic-stub.ts";
import { parseTwiml } from "../src/mock-relay/twilio-sim.ts";
import { sid } from "../src/mock-relay/client.ts";
import { listen, close, readBody } from "../src/shared/http.ts";
import { llmFromEnv } from "../src/bridge/config.ts";
export async function setupTeam(t: TestContext, model = true) {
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
    llm: model ? llmFromEnv({ ANTHROPIC_API_KEY: "stub", PAGEOUT_ANTHROPIC_BASE_URL: stub.url }) : undefined,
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
  bridge.services.resolve = async () => [{ address: "1.1.1.1", family: 4 }];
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
        incidentId: string;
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
    assert.match(twiml, /press nine|press 9/i);
    await hook(-1, "/answer", { Digits: data.code });
    return api("workspace");
  }
  async function answer() {
    const c = calls.at(-1)!;
    const initial = await hook(-1, "", { AnsweredBy: "human" });
    assert.doesNotMatch(initial, /ConversationRelay|press nine/i);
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
  const ask = async (line: Awaited<ReturnType<typeof answer>>, text: string) => {
    const mark = line.received.length;
    line.prompt(text);
    await line.waitForReplyEnd(mark);
    const session = bridge.relay.bySid(line.setup.callSid)!;
    await session.idle();
    await line.waitFor(() => line.received.filter((r) => r.frame.type === "text").length >= session.metrics.tokensSent, 5000, "reply delivery");
    return line.texts(mark);
  };

  return {
    calls,
    stopped,
    stub,
    stack,
    bridge,
    sim,
    config,
    key,
    phones,
    browser,
    first,
    second,
    stranger,
    signup,
    hook,
    answer,
    ask,
    get fixes() {
      return fixes;
    },
    get passed() {
      return passed;
    },
  };
}
