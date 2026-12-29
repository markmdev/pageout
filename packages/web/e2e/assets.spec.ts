import { test, expect } from "@playwright/test";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
test("built browser assets do not expose local paths or server credentials", () => {
  process.loadEnvFile(fileURLToPath(new URL("../../../.env", import.meta.url)));
  const secrets = [
    process.env.ALERT_HMAC_SECRET,
    process.env.CHECKOUT_ADMIN_SECRET,
    process.env.TWILIO_AUTH_TOKEN,
    process.env.TWILIO_API_KEY_SECRET,
    process.env.ANTHROPIC_API_KEY,
  ];
  const root = fileURLToPath(new URL("../dist/", import.meta.url));
  const assets = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((file) => /\.(js|css|html|map|svg|json)$/.test(file));
  expect(assets.some((file) => file.endsWith(".js"))).toBe(true);
  for (const file of assets) {
    const content = readFileSync(join(root, file), "utf8");
    const leaked = /\/(?:Users|home)\/[^/\s]+\/|[A-Z]:\\+Users\\+|sk-ant-[\w-]{25,}|\bSK[\da-fA-F]{32}\b|postgres(?:ql)?:\/\/[^/\s]+@/.test(
      content,
    );
    expect(leaked || secrets.some((value) => value && content.includes(value)), `local path or credential in ${file}`).toBe(false);
  }
});
