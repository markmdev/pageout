import { intEnv } from "../shared/env.ts";
import { listen } from "../shared/http.ts";
import { createBridge } from "./app.ts";
import { bridgeConfigFromEnv } from "./config.ts";

const bridge = await createBridge(bridgeConfigFromEnv());
const port = await listen(bridge.server, intEnv("BRIDGE_PORT", 4100));
bridge.bindLocalUrl(`http://127.0.0.1:${port}`);
bridge.watchdog.start(1000);
console.log(`pageout bridge on http://127.0.0.1:${port} · ${bridge.local ? "Local Sandbox Bridge · Simulated Voice Transport" : "Twilio Conversation Relay"}`);
