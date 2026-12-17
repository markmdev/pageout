import { intEnv, requireEnv } from "../shared/env.ts";
import { listen } from "../shared/http.ts";
import { createCheckoutService } from "./service.ts";

const service = createCheckoutService({
  databaseUrl: requireEnv("CHECKOUT_DATABASE_URL"),
  adminSecret: requireEnv("CHECKOUT_ADMIN_SECRET"),
});
await service.ready;
const port = await listen(service.server, intEnv("CHECKOUT_PORT", 4101));
console.log(`checkout-service ${service.current().release} on http://127.0.0.1:${port}`);
