import { fileURLToPath } from "node:url";

export default async function noRunningStack(): Promise<void> {
  process.loadEnvFile(fileURLToPath(new URL("../../../../.env", import.meta.url)));
  const bridge = `http://127.0.0.1:${process.env.BRIDGE_PORT ?? 4100}`;
  const answering = await fetch(`${bridge}/api/config`).then(
    () => true,
    () => false,
  );
  if (answering) throw new Error(`A PageOut stack is already answering on ${bridge} and shares this database. These tests reset the database and start their own stack: stop that one, then run them again.`);
}
