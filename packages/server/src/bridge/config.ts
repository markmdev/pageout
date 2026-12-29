import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { intEnv, optionalEnv, requireEnv } from "../shared/env.ts";
import type { BridgeConfig } from "./app.ts";
import type { LlmConfig } from "./planner/anthropic.ts";
import type { TwilioConfig } from "./twilio.ts";

export type Transport = { kind: "twilio"; phoneNumber: string | null } | { kind: "local" };

const TWILIO_REQUIRED_ENV = [
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_API_KEY_SID",
  "TWILIO_API_KEY_SECRET",
  "TWILIO_TWIML_APP_SID",
  "PUBLIC_BASE_URL",
] as const;

const TWILIO_ALL_ENV = [...TWILIO_REQUIRED_ENV, "TWILIO_PHONE_NUMBER"] as const;

export const LOCAL_PUBLIC_BASE_URL = "https://local-sandbox.invalid";

export function localSandboxCredentials(publicBaseUrl = LOCAL_PUBLIC_BASE_URL): TwilioConfig {
  const hex = (bytes: number) => randomBytes(bytes).toString("hex");
  return {
    accountSid: `AC${hex(16)}`,
    authToken: hex(16),
    apiKeySid: `SK${hex(16)}`,
    apiKeySecret: hex(16),
    twimlAppSid: `AP${hex(16)}`,
    apiBase: "",
    publicBaseUrl,
  };
}

export function voiceFromEnv(env: NodeJS.ProcessEnv = process.env): { transport: Transport; twilio: TwilioConfig } {
  const anySet = TWILIO_ALL_ENV.some((name) => optionalEnv(name, env) !== null);
  if (!anySet) return { transport: { kind: "local" }, twilio: localSandboxCredentials() };
  const missing = TWILIO_REQUIRED_ENV.filter((name) => optionalEnv(name, env) === null);
  if (missing.length > 0) throw new Error(`Twilio is half configured. Set ${missing.join(", ")} or clear every TWILIO_* value and PUBLIC_BASE_URL to run the local sandbox.`);
  const publicBaseUrl = requireEnv("PUBLIC_BASE_URL", env).replace(/\/+$/, "");
  // WHY: Twilio only connects Conversation Relay over wss://, and the signed webhook URLs are rebuilt from this value, so anything but https would silently fail every signature check.
  if (!/^https:\/\/[^/]+/.test(publicBaseUrl)) throw new Error("PUBLIC_BASE_URL must be an https:// URL: Twilio needs TLS for webhooks and for the wss:// Conversation Relay socket.");
  return {
    transport: { kind: "twilio", phoneNumber: optionalEnv("TWILIO_PHONE_NUMBER", env) },
    twilio: {
      accountSid: requireEnv("TWILIO_ACCOUNT_SID", env),
      authToken: requireEnv("TWILIO_AUTH_TOKEN", env),
      apiKeySid: requireEnv("TWILIO_API_KEY_SID", env),
      apiKeySecret: requireEnv("TWILIO_API_KEY_SECRET", env),
      twimlAppSid: requireEnv("TWILIO_TWIML_APP_SID", env),
      apiBase: "https://api.twilio.com",
      publicBaseUrl,
    },
  };
}

export const DEFAULT_LLM_MODEL = "claude-haiku-5-5";

export function llmFromEnv(env: NodeJS.ProcessEnv = process.env): LlmConfig | null {
  const apiKey = optionalEnv("ANTHROPIC_API_KEY", env);
  if (apiKey === null) return null;
  const usd = (name: string, fallback: number) => Number(optionalEnv(name, env) ?? fallback);
  return {
    apiKey,
    model: optionalEnv("PAGEOUT_LLM_MODEL", env) ?? DEFAULT_LLM_MODEL,
    baseUrl: (optionalEnv("PAGEOUT_ANTHROPIC_BASE_URL", env) ?? "https://api.anthropic.com").replace(/\/+$/, ""),
    capMicros: Math.round(usd("PAGEOUT_LLM_CAP_USD", 10) * 1_000_000),
    inputMicrosPerToken: usd("PAGEOUT_LLM_INPUT_USD_PER_MTOK", 0.1),
    outputMicrosPerToken: usd("PAGEOUT_LLM_OUTPUT_USD_PER_MTOK", 0.5),
  };
}

export function bridgeConfigFromEnv(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const dollars = (name: string, fallback: number) => Math.round(Number(optionalEnv(name, env) ?? fallback) * 1_000_000);
  const voice = voiceFromEnv(env);
  const inbound = voice.transport.kind === "twilio" && voice.transport.phoneNumber ? voice.transport.phoneNumber : "+15005550100";
  return {
    databaseUrl: requireEnv("BRIDGE_DATABASE_URL", env),
    checkoutUrl: requireEnv("CHECKOUT_URL", env),
    probeUrl: requireEnv("PROBE_URL", env),
    trafficUrl: requireEnv("TRAFFIC_URL", env),
    checkoutAdminSecret: requireEnv("CHECKOUT_ADMIN_SECRET", env),
    alertSecret: requireEnv("ALERT_HMAC_SECRET", env),
    transport: voice.transport,
    limits: {
      number: intEnv("PAGEOUT_CALLS_PER_NUMBER", 6, env),
      visitor: intEnv("PAGEOUT_CALLS_PER_VISITOR", 12, env),
      dailyMicros: dollars("PAGEOUT_DAILY_PHONE_USD", 3),
    },
    twilio: voice.twilio,
    llm: llmFromEnv(env),
    maxCallSeconds: intEnv("PAGEOUT_MAX_CALL_SECONDS", 240, env),
    softCutoffMs: intEnv("PAGEOUT_SOFT_CUTOFF_MS", 15_000, env),
    watchdogGraceSeconds: intEnv("PAGEOUT_WATCHDOG_GRACE_SECONDS", 5, env),
    proposalTtlMs: intEnv("PAGEOUT_PROPOSAL_TTL_MS", 60_000, env),
    tokenDelayMs: intEnv("PAGEOUT_TOKEN_DELAY_MS", voice.transport.kind === "local" ? 110 : 45, env),
    tokenTtlSeconds: intEnv("PAGEOUT_TOKEN_TTL_SECONDS", 120, env),
    pools: [
      { pool: "reserved", capMicros: dollars("PAGEOUT_RESERVED_POOL_USD", 13.02), maxConcurrent: intEnv("PAGEOUT_RESERVED_CONCURRENCY", 3, env) },
      { pool: "public", capMicros: dollars("PAGEOUT_PUBLIC_POOL_USD", 6.51), maxConcurrent: intEnv("PAGEOUT_PUBLIC_CONCURRENCY", 2, env) },
    ],
    reservedNumbers: (optionalEnv("PAGEOUT_RESERVED_NUMBERS", env) ?? inbound).split(",").filter(Boolean),
    roster: {
      "primary-oncall": optionalEnv("PAGEOUT_PRIMARY_NUMBER", env) ?? "+15005550101",
      "secondary-responder": optionalEnv("PAGEOUT_SECONDARY_NUMBER", env) ?? "+15005550102",
    },
    recoveryIntervalMs: Math.max(1000, intEnv("PAGEOUT_RECOVERY_INTERVAL_MS", 10000, env)),
    webDir: fileURLToPath(new URL("../../../web/dist/", import.meta.url)),
  };
}
