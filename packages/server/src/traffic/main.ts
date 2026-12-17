import { intEnv, requireEnv } from "../shared/env.ts";
import { listen } from "../shared/http.ts";
import { createTrafficServer, StorefrontTraffic } from "./generator.ts";

const traffic = new StorefrontTraffic(requireEnv("CHECKOUT_URL"), intEnv("TRAFFIC_RPS", 5));
traffic.start();
const port = await listen(createTrafficServer(traffic), intEnv("TRAFFIC_PORT", 4104));
console.log(`storefront traffic at ${intEnv("TRAFFIC_RPS", 5)} rps, stats on http://127.0.0.1:${port}/stats`);
