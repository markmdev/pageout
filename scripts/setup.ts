import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const target = new URL("../.env", import.meta.url);
if (existsSync(target)) {
  console.log(".env already exists; left untouched");
  process.exit(0);
}

const secret = () => randomBytes(18).toString("base64url");
const admin = secret();
const generated: Record<string, string> = {
  POSTGRES_PASSWORD: admin,
  DATABASE_ADMIN_URL: `postgres://postgres:${admin}@127.0.0.1:55432/pageout`,
  CHECKOUT_DATABASE_URL: `postgres://checkout_app:${secret()}@127.0.0.1:55432/pageout`,
  BRIDGE_DATABASE_URL: `postgres://pageout_app:${secret()}@127.0.0.1:55432/pageout`,
  CHECKOUT_ADMIN_SECRET: secret(),
  ALERT_HMAC_SECRET: secret(),
};
const example = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
const filled = example.replace(/^([A-Z_]+)=$/gm, (line, name: string) => (generated[name] ? `${name}=${generated[name]}` : line));
writeFileSync(target, filled, { mode: 0o600 });
console.log("wrote .env with freshly generated local secrets");
