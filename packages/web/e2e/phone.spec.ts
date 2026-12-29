import { test, expect } from "@playwright/test";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { startStack, freshDatabase, codeFrom, keypadInstruction } from "../../server/test/harness.ts";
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
    const code = (await page.getByTestId("challenge").innerText()).replace(/\D/g, "");
    return webhook(path + "/answer", { Digits: code });
  };
  try {
    await page.goto(bridgeUrl);
    const form = page.locator("form").first();
    await form.locator("input").fill(to);
    await form.locator("button").click();
    await expect(page.getByTestId("challenge")).toBeVisible();
    expect(dials.length).toBe(1);
    const twiml = await confirm();
    const line = await sim.openRelay({ callSid, status: 200, twiml, ...parseTwiml(twiml), from, to });
    await line.waitForReplyEnd(0);
    await expect(page.getByTestId("state")).toBeVisible();
    await expect(page.getByTestId("browser")).toHaveCount(0);
    const mark = line.received.length;
    line.prompt("roll it back");
    await line.waitForText(keypadInstruction, 5000, mark);
    await line.waitForReplyEnd(mark);
    line.dtmf(codeFrom(line.texts(mark)) + "#");
    const recovery = page.getByRole("progressbar", { name: /checkout/i });
    await expect(recovery).toHaveAttribute("aria-valuemax", "3", { timeout: 10000 });
    await expect(recovery).toHaveAttribute("aria-valuenow", /[12]/, { timeout: 10000 });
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
    await expect(page.getByTestId("challenge")).toBeVisible();
    await confirm();
    await expect(page.locator("[name=ring]")).toBeVisible({ timeout: 3500 });
    await expect(page.getByTestId("workspace")).toContainText("Flight Systems");
    const card = await page.request.get(bridgeUrl + "/api/contact.vcf");
    expect(await card.text()).toContain("TEL;TYPE=VOICE:" + from);
    await page.locator('nav a[href="#services"]').click();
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
    const requests = async () => (await (await page.request.get(bridgeUrl + "/api/workspace")).json()).services[0].requests;
    for (const kind of ["check", "fix"]) {
      await page.getByTestId("add-" + kind).click();
      await page.locator("input[name=name]").fill(kind + " workers");
      await page.locator("input[name=description]").fill("Worker queue");
      await page.locator("input[name=url]").fill("https://dispatch.example/" + kind);
      await page.getByTestId("save-request").click();
      await page.getByTestId("replace-" + kind).click();
      await page.locator("input[name=description]").fill("Updated queue");
      if (kind === "fix") await page.locator("textarea[name=payload]").fill('{"restart":true}');
      await page.getByTestId("save-request").click();
      await expect.poll(requests).toMatchObject([{ kind, description: "Updated queue" }]);
      await page.getByTestId("remove-" + kind).click();
      await page.getByTestId("confirm").click();
      await expect.poll(requests).toEqual([]);
    }
    callSid = sid("CA");
    bridge.services.send = async () => ({ status: 503, text: "" });
    const created = await page.request.post(bridgeUrl + "/api/workspace/test", { data: { service: updated.services[0].id } });
    const { incidentId } = await created.json();
    await page.goto(bridgeUrl + "/app#incident/" + incidentId);
    await expect(page.getByTestId("browser")).toBeVisible();
    const teamPath = new URL(dials.at(-1)!.get("Url")!).pathname;
    await webhook(teamPath, { AnsweredBy: "human" });
    const answer = await webhook(teamPath + "/answer", { Digits: "1" });
    const teamLine = await sim.openRelay({ callSid, status: 200, twiml: answer, ...parseTwiml(answer), from, to });
    await teamLine.waitForReplyEnd(0);
    await expect(page.getByTestId("browser")).toHaveCount(0);
    await teamLine.close();
    await sim.connectAction(callSid, teamLine.setup.sessionId, "completed");
    await expect(page.getByTestId("browser")).toBeVisible();
    await page.getByTestId("resolve").click();
    await page.getByTestId("confirm").click();
    await expect(page.getByTestId("state")).toHaveAttribute("data-stage", "resolved");
    await expect(page.getByTestId("state")).toHaveAttribute("data-recovered", "false");
    await expect(page.getByTestId("summary")).toBeVisible();
    await page.locator('nav a[href="#services"]').click();
    await page.locator('a[href="#services/' + updated.services[0].id + '"]').click();
    await page.getByTestId("remove-service").click();
    await page.getByTestId("confirm").click();
    await expect(page.locator('a[href="#services/' + updated.services[0].id + '"]')).toHaveCount(0);
    const workspace = async () => await (await page.request.get(bridgeUrl + "/api/workspace")).json();
    await expect.poll(async () => (await workspace()).services.map((s: { name: string }) => s.name)).toEqual(["Search"]);
    expect((await workspace()).incidents.map((i: { id: string }) => i.id)).toContain(incidentId);
    await page.locator('nav a[href="#on-call"]').click();
    await page.getByTestId("invite").click();
    await page.getByTestId("copy-invite").click();
    const invitation = await page.evaluate(() => navigator.clipboard.readText());
    const teammate = await page.context().browser()!.newContext();
    try {
      const guest = await teammate.newPage();
      callSid = sid("CA");
      await guest.goto(invitation);
      await guest.locator("[name=name]").fill("Jun");
      await guest.locator("[name=phone]").fill("+14155550124");
      await guest.locator("form button").click();
      const digits = (await guest.getByTestId("challenge").innerText()).replace(/\D/g, "");
      const path = new URL(dials.at(-1)!.get("Url")!).pathname;
      await webhook(path, { To: "+14155550124", AnsweredBy: "human" });
      await webhook(path + "/answer", { To: "+14155550124", Digits: digits });
      await expect(guest.getByTestId("workspace")).toContainText("Flight Systems");
      await page.reload();
      const cover = page.locator("[name=cover]");
      await cover.selectOption({ label: "Jun" });
      await page.locator("[name=until]").fill(new Date(Date.now() + 48 * 3600000).toISOString().slice(0, 16));
      await page.getByTestId("save-schedule").click();
      await expect(page.getByTestId("on-duty")).toHaveText("Jun");
      await page.getByTestId("remove-member").click();
      await page.getByTestId("confirm").click();
      await expect(page.getByTestId("on-duty")).toHaveText("Kai");
      const revoked = await teammate.request.get(bridgeUrl + "/api/workspace");
      expect((await revoked.json()).team).toBeUndefined();
    } finally {
      await teammate.close();
    }
  } finally {
    await server.stop();
    await close(rest);
  }
});

test.describe("scheduling", () => {
  let stack: Awaited<ReturnType<typeof startStack>>;
  test.beforeAll(async () => {
    stack = await startStack({ trafficRps: 0 });
  });
  test.afterAll(async () => {
    await stack.stop();
  });
  function roster() {
    const members = [
      { id: "one", name: "Kai" },
      { id: "two", name: "Jun" },
    ];
    return {
      members,
      order: members.map((m) => m.id),
      incidents: [],
      memberId: "one",
      team: { id: "team", name: "North", ring: 30, cover: "", cover_until: "" },
    };
  }
  test("expired cover is cleared before a ring time edit", async ({ page }) => {
    const data = roster();
    data.team.cover = "two";
    data.team.cover_until = new Date(Date.now() - 60000).toISOString();
    await page.route("**/api/workspace", (r) => r.fulfill({ json: data }));
    await page.route("**/api/workspace/schedule", (r) => r.fulfill({ json: {} }));
    await page.goto(stack.bridgeUrl + "/app#on-call");
    await expect(page.locator("[name=cover]")).toHaveValue("");
    await expect(page.locator("[name=until]")).toHaveValue("");
    await page.locator("[name=ring]").fill("45");
    const sent = page.waitForRequest("**/api/workspace/schedule");
    await page.getByTestId("save-schedule").click();
    expect((await sent).postDataJSON()).toMatchObject({ ring: 45, cover: "", until: null });
  });
  test("saving a changed call order keeps confirmation after refresh", async ({ page }) => {
    const data = roster();
    await page.route("**/api/workspace", (r) => r.fulfill({ json: data }));
    await page.route("**/api/workspace/schedule", (r) => {
      data.order = r.request().postDataJSON().order;
      data.members.sort((a, b) => data.order.indexOf(a.id) - data.order.indexOf(b.id));
      return r.fulfill({ json: {} });
    });
    await page.goto(stack.bridgeUrl + "/app#on-call");
    await page.getByTestId("move-down").first().click();
    await page.getByTestId("save-schedule").click();
    await expect(page.getByTestId("on-duty")).toHaveText("Jun");
    await expect(page.locator("form").getByRole("status")).toBeVisible();
  });
  test("a joining teammate appears without replacing the unsaved schedule", async ({ page }) => {
    const data = roster();
    await page.route("**/api/workspace", (r) => r.fulfill({ json: data }));
    await page.route("**/api/workspace/schedule", (r) => r.fulfill({ json: {} }));
    await page.goto(stack.bridgeUrl + "/app#on-call");
    await page.locator("[name=ring]").fill("45");
    await page.getByTestId("move-down").first().click();
    data.members.push({ id: "three", name: "Pat" });
    data.order.push("three");
    await expect(page.getByTestId("move-down")).toHaveCount(3, { timeout: 12000 });
    await expect(page.locator("[name=ring]")).toHaveValue("45");
    const sent = page.waitForRequest("**/api/workspace/schedule");
    await page.getByTestId("save-schedule").click();
    expect((await sent).postDataJSON()).toMatchObject({ ring: 45, order: ["two", "one", "three"] });
  });
});
