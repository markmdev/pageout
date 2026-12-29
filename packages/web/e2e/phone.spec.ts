import { test, expect } from "@playwright/test";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { startStack, freshDatabase, codeFrom } from "../../server/test/harness.ts";
import { readBody, listen, close } from "../../server/src/shared/http.ts";
import { sid } from "../../server/src/mock-relay/client.ts";
import { parseTwiml } from "../../server/src/mock-relay/twilio-sim.ts";

process.loadEnvFile(fileURLToPath(new URL("../../../.env", import.meta.url)));
test("the same outbound phone call verifies the recipient and takes the checkout through recovery, and a dial-in starts fresh", async ({
  page,
}) => {
  await freshDatabase();
  const dials: URLSearchParams[] = [];
  const rest = createServer(async (req, res) => {
    if (req.url?.includes("/Calls/")) return res.writeHead(200).end("{}");
    dials.push(new URLSearchParams(await readBody(req)));
    res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ sid: callSid }));
  });
  const to = "+14155550129",
    from = "+14155550138";
  let callSid = sid("CA");
  const server = await startStack({
    twilioApiBase: "http://127.0.0.1:" + (await listen(rest, 0)),
    transport: { kind: "twilio", phoneNumber: from },
    tokenDelayMs: 1,
    probeWindowMs: 1500,
    probeRps: 80,
  });
  const { config, sim, bridge, bridgeUrl } = server;
  const webhook = async (path: string, params: Record<string, string>) => {
    const result = await sim.webhook(path, { CallSid: callSid, AccountSid: config.twilio.accountSid, To: to, From: from, ...params });
    expect(result.status).toBe(200);
    return result.body;
  };
  const confirm = async () => {
    const path = new URL(dials.at(-1)!.get("Url")!).pathname;
    const xml = await webhook(path, { AnsweredBy: "human" });
    expect(xml).toContain("<Gather");
    expect(xml).not.toContain("ConversationRelay");
    const code = (await page.locator(".confirm b").innerText()).replace(/\D/g, "");
    return webhook(path + "/answer", { Digits: code });
  };
  try {
    await page.goto(bridgeUrl);
    const form = page.locator("form").first();
    await form.locator("input").fill(to);
    await form.locator("button").click();
    await expect(page.locator(".confirm")).toBeVisible();
    expect(dials.length).toBe(1);
    const twiml = await confirm();
    const line = await sim.openRelay({ callSid, status: 200, twiml, ...parseTwiml(twiml), from, to });
    await line.waitForReplyEnd(0);
    await expect(page.getByTestId("state")).toBeVisible();
    const mark = line.received.length;
    line.prompt("roll it back");
    await line.waitForReplyEnd(mark);
    line.dtmf(codeFrom(line.texts(mark)) + "#");
    await expect(page.getByTestId("state")).toHaveAttribute("data-recovered", "true", { timeout: 30000 });
    expect(dials.length).toBe(1);
    await line.close();
    await sim.connectAction(callSid, line.setup.sessionId, "completed");
    const previous = await bridge.ledger.latestIncident();
    callSid = sid("CA");
    const greeting = await webhook("/twilio/voice", { To: from, From: to });
    expect(greeting).toContain("<Gather");
    const incoming = await webhook("/twilio/voice", { To: from, From: to, Digits: "1" });
    expect(parseTwiml(incoming).relayUrl).toBeTruthy();
    const admission = await bridge.admissions.byCallSid(callSid);
    expect(admission?.incidentId).not.toBe(previous?.id);
    const next = await sim.openRelay({ callSid, status: 200, twiml: incoming, ...parseTwiml(incoming), from: to, to: from });
    await next.waitForReplyEnd(0);
    await next.close();
    await sim.connectAction(callSid, next.setup.sessionId, "completed");
    callSid = sid("CA");
    await page.goto(bridgeUrl + "/app#create");
    for (const [name, value] of Object.entries({ name: "Kai", workspace: "Flight Systems", phone: to }))
      await page.locator('[name="' + name + '"]').fill(value);
    await page.locator("form button").click();
    await expect(page.locator(".confirm")).toBeVisible();
    await confirm();
    await expect(page.locator("[name=ring]")).toBeVisible({ timeout: 3500 });
    await expect(page.locator(".switch")).toContainText("Flight Systems");
    const card = await page.request.get(bridgeUrl + "/api/contact.vcf");
    expect(await card.text()).toContain("TEL;TYPE=VOICE:" + from);
    await page.locator('a[href="#services"]').click();
    await page.locator('a[href="#services/new"]').click();
    bridge.services.resolve = async () => [{ address: "1.1.1.1", family: 4 }];
    await page.locator("[name=name]").fill("Freight");
    await page.locator("[name=runbook]").fill("Check the queue first.");
    await page.locator("[name=health]").fill("https://dispatch.example/health");
    await page.locator("form button").click();
    await expect(page.locator("[name=version]")).toBeVisible();
    const data = await (await page.request.get(bridgeUrl + "/api/workspace")).json();
    expect(data.services[0].name).toBe("Freight");
    expect(data.incidents).toHaveLength(0);
    await page.getByTestId("edit-service").click();
    await page.locator("[name=runbook]").fill("discard me");
    await page.locator('main a[href="#services"]').click();
    await page.locator('a[href="#services/new"]').click();
    await page.locator("[name=name]").fill("Search");
    await page.locator("[name=health]").fill("https://search.example/health");
    const saved = page.waitForResponse((response) => response.url().endsWith("/api/workspace/services"));
    await page.locator("form button").click();
    expect((await saved).status()).toBe(200);
    const updated = await (await page.request.get(bridgeUrl + "/api/workspace")).json();
    expect(updated.services.map((s: { name: string }) => s.name)).toEqual(["Freight", "Search"]);
    expect(updated.services[0].runbook).toBe("Check the queue first.");
    expect(updated.services[1].runbook).toBe("");
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.getByTestId("copy-token").click();
    const token = await page.evaluate(() => navigator.clipboard.readText());
    const release = await page.request.post(bridgeUrl + "/api/hooks/" + updated.services[1].id + "/releases", {
      headers: { authorization: "Bearer " + token },
      data: { version: "2.0" },
    });
    expect(release.ok()).toBe(true);
    await page.getByTestId("add-fix").click();
    await page.locator("input[name=description]").fill("unfinished operation");
    await page.locator('nav a[href="#services"]').click();
    await page.locator('a[href="#services/' + updated.services[0].id + '"]').click();
    await expect(page.getByTestId("edit-service")).toBeVisible();
    await expect(page.locator("input[name=description]")).toHaveCount(0);
    await expect(page.getByTestId("copy-token")).toHaveCount(0);
    callSid = sid("CA");
    bridge.services.send = async () => ({ status: 503, text: "" });
    const created = await page.request.post(bridgeUrl + "/api/workspace/test", { data: { service: updated.services[0].id } });
    const { incidentId } = await created.json();
    await page.goto(bridgeUrl + "/app#incident/" + incidentId);
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByTestId("resolve").click();
    await expect(page.getByTestId("state")).toHaveAttribute("data-stage", "resolved");
    await expect(page.getByTestId("state")).toHaveAttribute("data-recovered", "false");
    await expect(page.getByTestId("summary")).toBeVisible();
  } finally {
    await server.stop();
    await close(rest);
  }
});
