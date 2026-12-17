import pg from "pg";
import { RECONCILER_APP_NAME, RECONCILER_SQL } from "./releases.ts";

export type ReconcilerEvent =
  | { kind: "cycle"; pid: number; heldMs: number }
  | { kind: "terminated"; pid: number; message: string }
  | { kind: "connection-error"; message: string }
  | { kind: "stopped" };

export class LedgerReconciler {
  private running = false;
  private loop: Promise<void> | null = null;
  private wake: (() => void) | null = null;
  private readonly databaseUrl: string;
  private readonly gapMs: number;
  private readonly onEvent: (event: ReconcilerEvent) => void;

  constructor(databaseUrl: string, gapMs: number, onEvent: (event: ReconcilerEvent) => void) {
    this.databaseUrl = databaseUrl;
    this.gapMs = gapMs;
    this.onEvent = onEvent;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = (this.loop ?? Promise.resolve()).then(() => this.run());
  }

  async stop(): Promise<void> {
    this.running = false;
    this.wake?.();
    await this.loop;
    this.loop = null;
  }

  private async run(): Promise<void> {
    while (this.running) {
      const client = new pg.Client({ connectionString: this.databaseUrl, application_name: RECONCILER_APP_NAME });
      client.on("error", (error) => this.onEvent({ kind: "connection-error", message: error.message }));
      await client.connect();
      const pid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      try {
        while (this.running) {
          const started = Date.now();
          await client.query("BEGIN");
          await client.query("LOCK TABLE shop.products IN SHARE ROW EXCLUSIVE MODE");
          await client.query(RECONCILER_SQL);
          await client.query("COMMIT");
          this.onEvent({ kind: "cycle", pid, heldMs: Date.now() - started });
          await this.pause();
        }
      } catch (error) {
        this.onEvent({ kind: "terminated", pid, message: (error as Error).message });
      } finally {
        await client.end();
      }
      if (this.running) await this.pause();
    }
    this.onEvent({ kind: "stopped" });
  }

  private pause(): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, this.gapMs);
      const self = this;
      function done() {
        clearTimeout(timer);
        self.wake = null;
        resolve();
      }
      this.wake = done;
    });
  }
}
