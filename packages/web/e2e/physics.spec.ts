import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { freshIncident, liveTab, pages, recordedTab, submitAlert } from "./incident.ts";

async function geometry(page: Page, minimum: number) {
  return page.evaluate(async (min) => {
    await document.fonts.ready;
    const problems: string[] = [];
    const scope = document.querySelector("dialog[open]") ?? document.body;
    const doc = document.documentElement;
    if (doc.scrollWidth > Math.min(innerWidth, doc.clientWidth)) problems.push(`document width ${doc.scrollWidth} at ${innerWidth}`);
    const pad = scope.querySelector<HTMLElement>('[data-testid="keypad"]');
    const dock = pad && getComputedStyle(pad).position === "fixed" ? pad : null;
    const rail = scope.querySelector(".stages");
    const handset = scope.querySelector(".handset");
    if (rail && handset && min === 28) {
      const end = Math.max(...[rail, ...rail.querySelectorAll("li, span, svg")].map((el) => el.getBoundingClientRect().right));
      const start = handset.getBoundingClientRect().left;
      if (end > start) problems.push(`stages end at ${end}, handset starts at ${start}`);
    }

    const elements = [...scope.querySelectorAll<HTMLElement>("*")].filter((el) => el instanceof HTMLElement && el.checkVisibility({ checkVisibilityCSS: true }));
    const positions = [doc, scope, ...elements].filter((el) => el.scrollHeight > el.clientHeight).map((el) => [el, el.scrollTop] as const);
    const controls = elements.filter((el) => el.matches("button,a[href],input,select,textarea,summary"));
    if (!controls.length) problems.push("no controls");
    for (const el of elements) {
      if (el.hasAttribute("data-truncate") || !el.clientWidth || el.scrollWidth <= el.clientWidth) continue;
      if ((["hidden", "clip"].includes(getComputedStyle(el).overflowX) || el.getAttribute("role") === "log") && el.textContent?.trim()) problems.push(`${el.tagName}.${el.className} clips ${el.scrollWidth - el.clientWidth}px`);
    }
    const small = [...scope.querySelectorAll("*")].filter((el) => el.checkVisibility({ checkVisibilityCSS: true }) && [...el.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) && parseFloat(getComputedStyle(el).fontSize) < 11);
    for (const el of small) problems.push(`“${el.textContent?.slice(0, 40)}” is set at ${getComputedStyle(el).fontSize}`);
    for (const el of controls) {
      const name = el.dataset.testid || el.getAttribute("aria-label") || el.innerText.slice(0, 40) || el.tagName;
      const inDock = dock?.contains(el);
      const initial = el.getBoundingClientRect();
      if (initial.width < min || initial.height < min) problems.push(`${name} target ${initial.width}×${initial.height}`);
      if (initial.left < 0 || initial.right > innerWidth) problems.push(`${name} outside viewport`);
      // WHY: a scrolled control must be reachable without moving the fixed keypad.
      if (!inDock) el.scrollIntoView({ block: dock ? "start" : "nearest", behavior: "instant" });
      const r = el.getBoundingClientRect();
      const bottom = !inDock && dock ? dock.getBoundingClientRect().top : innerHeight;
      if (r.top < -0.5 || r.bottom > bottom + 0.5) problems.push(`${name} vertical bounds ${r.top}–${r.bottom} outside 0–${bottom}`);
      for (const other of controls) {
        if (el === other || el.contains(other) || other.contains(el) || (dock && inDock && !dock.contains(other))) continue;
        const b = other.getBoundingClientRect();
        const left = Math.max(b.left, r.left);
        const top = Math.max(b.top, r.top);
        const right = Math.min(b.right, r.right);
        const bottomEdge = Math.min(b.bottom, r.bottom);
        if (left >= right || top >= bottomEdge) continue;
        // WHY: a scrolled-out summary has a box behind the drawer header but cannot receive a hit there.
        const stack = document.elementsFromPoint((left + right) / 2, (top + bottomEdge) / 2);
        if (stack.includes(el) && stack.includes(other)) problems.push(`${name} overlaps ${other.dataset.testid || other.innerText.slice(0, 40)}`);
      }
      for (const [x, y] of [[0.5, 0.5], [0.5, 0], [0.5, 1], [0, 0.5], [1, 0.5]] as const) {
        const hit = document.elementFromPoint(r.left + 1 + x * (r.width - 2), r.top + 1 + y * (r.height - 2));
        if (!el.contains(hit)) {
          problems.push(`${name} at ${x},${y} hit ${hit?.tagName}.${hit?.getAttribute("class")}`);
          break;
        }
      }
    }
    for (const [el, top] of positions) el.scrollTop = top;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      for (const animation of document.getAnimations()) {
        if (animation.playState === "running" && animation.effect?.getTiming().iterations === Infinity) problems.push("infinite animation under reduced motion");
      }
    }
    return problems;
  }, minimum);
}

async function tab(page: Page, key = "Tab") {
  await page.keyboard.press(key);
  const clipped = await page.evaluate(() => {
    const focus = document.activeElement!;
    const box = focus.getBoundingClientRect();
    const style = getComputedStyle(focus);
    const edge = Math.max(0, parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset));
    for (let parent = focus.parentElement; parent; parent = parent.parentElement) {
      const bounds = parent.getBoundingClientRect();
      const clip = getComputedStyle(parent);
      if (clip.overflowX !== "visible" && (box.left - edge < bounds.left || box.right + edge > bounds.right)) return parent.className;
      if (clip.overflowY !== "visible" && (box.top - edge < bounds.top || box.bottom + edge > bounds.bottom)) return parent.className;
    }
    return null;
  });
  expect(clipped, "clipping ancestor of focused control").toBeNull();
}

test("queue, incident, sheets, call, keypad, verification, receipts and missing page remain operable", async ({ page, request }) => {
  const phone = page.viewportSize()!.width === 390;
  const sizes = phone ? [[390, 844] as const] : [[1440, 900] as const, [1280, 800] as const];
  const errors: string[] = [];
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("response", (r) => { if (r.status() >= 400) errors.push(`${r.status()} ${new URL(r.url()).pathname}`); });
  page.on("requestfailed", (r) => {
    if (r.resourceType() === "eventsource" && r.failure()?.errorText === "net::ERR_ABORTED") return;
    errors.push(`${r.failure()?.errorText} ${new URL(r.url()).pathname}`);
  });
  const check = async (state: string) => {
    for (const [width, height] of sizes) {
      await test.step(`${state} at ${width}×${height}`, async () => {
        await page.setViewportSize({ width, height });
        await expect.poll(() => geometry(page, phone ? 44 : 28), { message: state }).toEqual([]);
        expect(errors).toEqual([]);
      });
    }
  };

  const id = await freshIncident(request);
  await page.goto("/");
  const checkout = page.getByTestId(`incident-row-${id}`);
  await expect(checkout).toBeVisible();
  if (phone) await expect(page.getByTestId("call-button")).toHaveCount(0);
  await check("Incidents");
  await checkout.click();
  const answer = page.getByTestId("call-button");
  await expect(answer).toBeInViewport({ ratio: 1 });
  await expect(page.locator(".stages")).toBeVisible();
  await check("checkout");
  await page.locator("a.brand").focus();
  await tab(page);
  await expect(pages(page).getByRole("link", { name: "Incidents" })).toBeFocused();
  await tab(page);
  await expect(pages(page).getByRole("link", { name: "Receipts" })).toBeFocused();

  const connect = page.getByTestId("connect-open");
  await connect.press("Enter");
  const dialog = page.getByTestId("connect");
  await expect(dialog).toBeVisible();
  await check("Connect");
  const close = dialog.getByRole("button", { name: "Close", exact: true });
  await expect(close).toBeFocused();
  for (const control of [dialog.getByLabel("Service name"), dialog.getByLabel("Summary"), dialog.getByRole("radio", { checked: true }), page.getByTestId("test-alert-send"), page.getByTestId("webhook-command"), page.getByTestId("copy-webhook"), close]) {
    await tab(page);
    await expect(control).toBeFocused();
  }
  await tab(page, "Shift+Tab");
  await expect(page.getByTestId("copy-webhook")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(connect).toBeFocused();

  const inspect = page.getByTestId("inspect");
  await inspect.press("Enter");
  const drawer = page.getByTestId("inspector");
  await expect(drawer).toBeVisible();
  const closed = drawer.locator("details:not([open]) summary");
  for (let remaining = await closed.count(); remaining > 0; remaining--) await closed.first().click();
  await expect(drawer.locator("details:not([open])")).toHaveCount(0);
  await check("Inspector");
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(inspect).toBeFocused();

  await connect.click();
  const summary = "Unprocessed batch ".padEnd(200, "a");
  const result = await submitAlert(page, { serviceName: "processor".padEnd(63, "x"), summary, severity: "sev4" });
  expect(result.status()).toBe(201);
  await expect(page.getByTestId("no-runbook")).toBeVisible();
  await expect(answer).toBeInViewport({ ratio: 1 });
  await check("custom test alert");
  await answer.click();
  await expect(page.getByTestId("transcript")).toContainText(summary, { timeout: 30_000 });
  await check("custom alert briefing");
  await page.getByRole("button", { name: "Hang up" }).click();
  await expect(answer).toBeVisible({ timeout: 20_000 });
  await pages(page).getByRole("link", { name: "Receipts" }).click();
  await liveTab(page).click();
  await expect(page.getByTestId("no-runbook")).toContainText(summary);
  await check("custom alert receipts");
  await pages(page).getByRole("link", { name: "Incidents" }).click();
  await expect(answer).toBeVisible();
  if (phone) await page.getByTestId("back-to-incidents").click();
  await page.getByTestId("incident-row-INC-418").click();
  await expect(page.getByTestId("resolved-after")).toBeVisible();
  await check("recorded incident");
  if (phone) await page.getByTestId("back-to-incidents").click();
  await checkout.click();
  await expect(page.getByTestId("runbook")).toBeVisible();
  await pages(page).getByRole("link", { name: "Receipts" }).click();
  await expect(recordedTab(page)).toHaveAttribute("aria-selected", "true");
  await check("recorded receipt");
  await liveTab(page).click();
  await expect(page.getByTestId("receipt-source")).toContainText(id);
  await check("live receipt");
  await pages(page).getByRole("link", { name: "Incidents" }).click();

  await answer.click();
  const transcript = page.getByTestId("transcript");
  await expect(transcript).toContainText("tell me what to check first.", { timeout: 40_000 });
  await check("active call");
  await page.getByTestId("keypad-open").click();
  const pad = page.getByTestId("keypad");
  await expect(pad.getByRole("button", { name: "Hide keypad" })).toBeVisible();
  await check("manual keypad");
  await pad.getByRole("button", { name: "Hide keypad" }).click();
  await expect(pad).toBeHidden();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.getByRole("button", { name: "“OK, roll back.”" }).click();
  await expect(transcript).toContainText("Saying it won't count.", { timeout: 30_000 });
  await expect(pad.getByRole("button", { name: /^Key / })).toHaveCount(12);
  await expect(page.getByTestId("proposal-card")).toHaveAttribute("data-tone", "pending");
  const hangup = page.getByRole("button", { name: "Hang up" });
  await expect(hangup).toHaveCount(1);
  if (phone) await expect(pad.getByRole("button", { name: "Hang up" })).toBeInViewport({ ratio: 1 });
  await check("pending proposal and keypad");
  if (!phone) {
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height });
      const edges = await page.evaluate(() => ({ header: document.querySelector(".top")!.getBoundingClientRect().bottom, bar: document.querySelector('[data-testid="call-status"]')!.getBoundingClientRect().top }));
      expect(edges.bar, `the call bar clears the header with the keypad armed at ${width}×${height}`).toBeGreaterThanOrEqual(edges.header);
      await expect(page.getByTestId("simulated-call")).toBeInViewport({ ratio: 1 });
    }
  }
  await pages(page).getByRole("link", { name: "Receipts" }).click();
  await expect(page.getByTestId("call-bar")).toBeVisible();
  await expect(page.getByTestId("receipt-source")).toBeVisible();
  await check("mid-call receipts");
  await page.getByTestId("call-bar").getByRole("link").click();
  await expect(pad).toBeVisible();
  const code = /key ((?:\d, ){3}\d), then pound/.exec(await transcript.innerText())![1]!.replaceAll(", ", "");
  for (const digit of code + "#") await pad.getByRole("button", { name: `Key ${digit}`, exact: true }).click();
  await expect(page.getByTestId("verification")).toBeVisible({ timeout: 30_000 });
  await check("verification");
  await hangup.click();
  await expect(page.getByTestId("restage")).toBeVisible({ timeout: 120_000 });
  await check("completed probe");
  await page.evaluate(() => {
    history.pushState(null, "", "/missing");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  await expect(page.getByTestId("not-found")).toBeVisible();
  await check("404");
});

test("built browser assets do not expose local paths or server credentials", () => {
  process.loadEnvFile(fileURLToPath(new URL("../../../.env", import.meta.url)));
  const secrets = [process.env.ALERT_HMAC_SECRET, process.env.CHECKOUT_ADMIN_SECRET, process.env.TWILIO_AUTH_TOKEN, process.env.TWILIO_API_KEY_SECRET, process.env.ANTHROPIC_API_KEY];
  const root = fileURLToPath(new URL("../dist/", import.meta.url));
  const assets = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((file) => /\.(js|css|html|map|svg|json)$/.test(file));
  expect(assets.some((file) => file.endsWith(".js"))).toBe(true);
  for (const file of assets) {
    const content = readFileSync(join(root, file), "utf8");
    const leaked = /\/(?:Users|home)\/[^/\s]+\/|[A-Z]:\\+Users\\+|sk-ant-[\w-]{25,}|\bSK[\da-fA-F]{32}\b|postgres(?:ql)?:\/\/[^/\s]+@/.test(content);
    expect(leaked || secrets.some((value) => value && content.includes(value)), `local path or credential in ${file}`).toBe(false);
  }
});
