import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test as base, type Locator, type Page, type TestInfo } from "@playwright/test";
import { codeFrom, freshDatabase, placeCall, startStack, type Call, type Stack } from "../../../server/test/harness.ts";
import { SHOTS } from "../incident.ts";

process.loadEnvFile(fileURLToPath(new URL("../../../../.env", import.meta.url)));

export { expect };

export const test = base.extend<{ stack: Stack }>({
  stack: async ({}, use) => {
    await freshDatabase();
    const stack = await startStack({ tokenDelayMs: 3 });
    await stack.injectFault();
    await stack.fireAlert();
    await stack.bridge.settle();
    await use(stack);
    await stack.stop();
  },
});

export async function shot(page: Page, testInfo: TestInfo, name: string, focus?: Locator): Promise<void> {
  const dir = join(SHOTS, "faults", testInfo.project.name);
  mkdirSync(dir, { recursive: true });
  if (focus) await focus.evaluate((element) => element.scrollIntoView({ block: "center" }));
  else await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: join(dir, `${name}.png`), animations: "disabled" });
}

export async function stage(stack: Stack): Promise<string> {
  return (await stack.bridge.ledger.latestIncident())!.stage;
}

export async function codeOnThePhone(stack: Stack): Promise<{ primary: Call; code: string }> {
  const primary = await placeCall(stack, "primary-oncall", "tell me what to check first.");
  return { primary, code: codeFrom(await primary.ask("ok roll back", "Saying it won't count.")) };
}

export async function codeInTheBrowser(page: Page): Promise<string> {
  await page.getByTestId("call-button").click();
  const transcript = page.getByTestId("transcript");
  await expect(transcript).toContainText("tell me what to check first.", { timeout: 40_000 });
  return nextCode(page);
}

export async function nextCode(page: Page): Promise<string> {
  const transcript = page.getByTestId("transcript");
  const spoken = transcript.locator(".ln.by-bridge", { hasText: "then pound" });
  const before = await spoken.count();
  await page.getByRole("button", { name: "“OK, roll back.”" }).click();
  await expect(spoken).toHaveCount(before + 1, { timeout: 30_000 });
  await expect(spoken.last()).toContainText("Saying it won't count.", { timeout: 30_000 });
  return /key ((?:\d, ){3}\d), then pound/.exec(await spoken.last().innerText())![1]!.replaceAll(", ", "");
}

export async function press(page: Page, keys: string): Promise<void> {
  for (const key of keys) await page.locator(`.key[data-k="${key}"]`).click();
}
