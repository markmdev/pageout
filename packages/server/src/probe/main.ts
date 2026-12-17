import { intEnv, requireEnv } from "../shared/env.ts";
import { listen } from "../shared/http.ts";
import { createProbeService, thresholdsFromEnv } from "./service.ts";

const { server } = createProbeService({
  checkoutUrl: requireEnv("CHECKOUT_URL"),
  windowMs: intEnv("PROBE_WINDOW_MS", 10_000),
  rps: intEnv("PROBE_RPS", 15),
  thresholds: thresholdsFromEnv(process.env),
});
const port = await listen(server, intEnv("PROBE_PORT", 4102));
console.log(`probe on http://127.0.0.1:${port}`);
