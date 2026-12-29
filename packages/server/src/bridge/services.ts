import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import ipaddr from "ipaddr.js";
import type pg from "pg";
import { HttpError } from "../shared/http.ts";
import type { Incident, Ledger } from "./ledger.ts";
import type { Proposal } from "./keypad.ts";
import { maskSpeech, spokenDigits } from "./relay/speech.ts";

export function field(value: unknown, limit: number, optional = false): string {
  if (typeof value !== "string" || (!optional && !value.trim()) || value.length > limit || value.includes("\0"))
    throw new HttpError(400, "invalid_field");
  return value.trim();
}

export function privateText(value: string, codes: ReadonlySet<string> = new Set()) {
  const clean = value
    .normalize("NFKC")
    .replace(/(?:bearer\s+|(?:api[_-]?key|token|password|secret)["']?\s*[:=]\s*["']?)[^\s",}]+/gi, "••••")
    .replace(/\b(?:passcode|code|pin|otp|one[- ]time password)\b["']?\s*(?:(?:is|[:=-])\s*)?["']?\d(?:[ -]?\d){3,}\b/gi, "••••")
    .replace(/(?<![\p{L}\d])\+?\d(?:[ ().-]*\d){9,}|\b\d{7,}\b/gu, "••••")
    .replace(/(?<!\d)\d(?:[, -]*\d){3}(?!\d)/g, (s) => (codes.has(s.replace(/\D/g, "")) ? "••••" : s));
  const spoken = spokenDigits(clean);
  return spoken.length >= 7 || codes.has(spoken) ? maskSpeech(clean) : clean;
}

export class Vault {
  private key: Buffer;
  constructor(secret: string) {
    this.key = createHmac("sha256", secret).update("pageout workspace credentials").digest();
  }
  digest(value: string) {
    return createHmac("sha256", this.key).update(value).digest("hex");
  }
  seal(value: string, context: string) {
    if (!value) return "";
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(context));
    return Buffer.concat([iv, cipher.update(value, "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64");
  }
  open(value: string, context: string) {
    if (!value) return "";
    const blob = Buffer.from(value, "base64");
    const cipher = createDecipheriv("aes-256-gcm", this.key, blob.subarray(0, 12));
    cipher.setAAD(Buffer.from(context));
    cipher.setAuthTag(blob.subarray(-16));
    return Buffer.concat([cipher.update(blob.subarray(12, -16)), cipher.final()]).toString("utf8");
  }
}

export function publicAddress(address: string) {
  const ip = ipaddr.parse(address);
  return ip.range() === "unicast" && (ip.kind() === "ipv4" || ip.match(ipaddr.parse("2000::") as typeof ip, 3));
}

type Resolve = (host: string, options: { all: true; verbatim: true }) => Promise<{ address: string; family: number }[]>;
function networkFailure(error: unknown) {
  if (error instanceof HttpError || (error instanceof Error && (error.name === "TimeoutError" || "code" in error))) return null;
  throw error;
}
export async function destination(value: string, resolve: Resolve = lookup) {
  const refuse = () => new HttpError(400, "public_https_required");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw refuse();
  }
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.search || (url.port && url.port !== "443")) throw refuse();
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = await resolve(host, { all: true, verbatim: true }).catch(() => {
    throw refuse();
  });
  if (!addresses.length || !addresses.every((a) => publicAddress(a.address))) throw refuse();
  return { url, address: addresses[0]! };
}

export type Operation = { url: string; method: "GET" | "POST"; key?: string; payload?: string; idempotency?: string };
export type ResponseInfo = { status: number; text: string };

export async function executeHttps(op: Operation): Promise<ResponseInfo> {
  const { url, address } = await destination(op.url);
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: op.method,
        agent: false,
        family: address.family,
        lookup: (_name, _opts, done) => done(null, address.address, address.family),
        signal: AbortSignal.timeout(6000),
        headers: {
          "user-agent": "PageOut",
          "cache-control": "no-cache",
          accept: "application/json, text/plain",
          ...(op.key ? { authorization: "Bearer " + op.key } : {}),
          ...(op.method === "POST" ? { "content-type": "application/json", "idempotency-key": op.idempotency! } : {}),
        },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (text.length < 4096) text += chunk.slice(0, 4096);
        });
        res.on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      },
    );
    req.on("error", reject);
    req.end(op.method === "POST" ? op.payload : undefined);
  });
}

export type Saved = { id: string; kind: "check" | "fix"; name: string; description: string };
export type Service = {
  id: string;
  team: string;
  name: string;
  runbook: string;
  health: string;
  received: Date | null;
  releases: { version: string; at: Date }[];
  requests: Saved[];
};
const serviceQuery = `SELECT s.id,s.team,s.name,s.runbook,s.health,s.received,
  ARRAY(SELECT json_build_object('version',r.version,'at',r.at) FROM pageout.releases r WHERE r.service=s.id ORDER BY r.at DESC LIMIT 10) releases,
  ARRAY(SELECT json_build_object('id',r.id,'kind',r.kind,'name',r.name,'description',r.description,'url',r.url,'hasKey',r.credential<>'')
    FROM pageout.requests r WHERE r.service=s.id AND NOT r.retired ORDER BY r.name) requests FROM pageout.services s`;

export class Services {
  db: pg.Pool;
  ledger: Ledger;
  vault: Vault;
  send: typeof executeHttps;
  resolve: Resolve;
  readonly recoveryIntervalMs: number;
  constructor(ledger: Ledger, vault: Vault, intervalMs: number, send = executeHttps, resolve: Resolve = lookup) {
    this.recoveryIntervalMs = intervalMs;
    this.db = ledger.pool;
    this.ledger = ledger;
    this.vault = vault;
    this.send = send;
    this.resolve = resolve;
  }
  async list(team: string) {
    return (await this.db.query<Service>(serviceQuery + " WHERE NOT s.retired AND s.team=$1 ORDER BY s.name", [team])).rows;
  }
  async get(id: string, team?: string) {
    const row = (await this.db.query<Service>(serviceQuery + " WHERE NOT s.retired AND s.id=$1 AND ($2::uuid IS NULL OR s.team=$2)", [id, team]))
      .rows[0];
    if (!row) throw new HttpError(404, "service_missing");
    return row;
  }
  async save(team: string, body: Record<string, unknown>) {
    const name = field(body.name, 64),
      runbook = field(body.runbook ?? "", 8000, true),
      health = field(body.health, 1024);
    await destination(health, this.resolve);
    if (body.id) {
      const updated = await this.db.query(
        "UPDATE pageout.services SET name=$1,runbook=$2,health=$3 WHERE id=$4 AND team=$5 AND NOT retired RETURNING id",
        [name, runbook, health, body.id, team],
      );
      if (!updated.rowCount) throw new HttpError(404, "service_missing");
      return { id: body.id };
    }
    const token = randomBytes(32).toString("base64url");
    const row = await this.db.query("INSERT INTO pageout.services(team,name,runbook,health,digest) VALUES ($1,$2,$3,$4,$5) RETURNING id", [
      team,
      name,
      runbook,
      health,
      this.vault.digest(token),
    ]);
    return { id: row.rows[0].id, token };
  }
  private async editRequests(service: string, previous: unknown, insert?: (client: pg.PoolClient) => Promise<void>) {
    const client = await this.db.connect();
    const changed: string[] = [];
    try {
      await client.query("BEGIN");
      if (previous) {
        const removed = await client.query("DELETE FROM pageout.requests WHERE id=$1 AND service=$2 AND NOT retired", [previous, service]);
        if (!removed.rowCount) throw insert ? new HttpError(409, "request_changed") : new HttpError(404, "request_missing");
        const cleared = await client.query<{ incident_id: string }>(
          "UPDATE pageout.proposals SET status='superseded',decided_at=now() WHERE action=$1 AND status='pending' RETURNING incident_id",
          [previous],
        );
        const running = await client.query(
          `SELECT FROM pageout.proposals p JOIN pageout.incidents i ON i.id=p.incident_id
           WHERE p.action=$1 AND i.stage IN ('confirmed','applying')
             AND p.id=(SELECT id FROM pageout.proposals WHERE incident_id=i.id AND status='consumed' ORDER BY decided_at DESC LIMIT 1)`,
          [previous],
        );
        if (running.rowCount) throw new HttpError(409, "fix_running");
        for (const { incident_id: id } of cleared.rows) {
          await this.ledger.transition(id, "diagnosing", client);
          await this.ledger.record(id, "proposal_cleared", "PageOut", "The saved fix changed. Approval canceled.", {}, null, client);
          changed.push(id);
        }
      }
      await insert?.(client);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    for (const id of changed) this.ledger.notify(id);
  }

  async retireRequest(service: string, id: string) {
    await this.editRequests(service, id);
  }

  async saveRequest(service: Service, body: Record<string, unknown>) {
    const name = field(body.name, 64),
      description = field(body.description, 250),
      url = field(body.url, 1024);
    const kind = body.kind;
    if (kind !== "check" && kind !== "fix") throw new HttpError(400, "invalid_kind");
    const key = field(body.key ?? "", 4096, true);
    if (/\s/.test(key)) throw new HttpError(400, "invalid_key");
    const payload = kind === "fix" ? field(body.payload || "{}", 16000) : "";
    if (payload)
      try {
        JSON.parse(payload);
      } catch {
        throw new HttpError(400, "invalid_json");
      }
    await destination(url, this.resolve);
    if (key && [url, name, description].some((text) => text.includes(key))) throw new HttpError(400, "invalid_key");
    const id = randomUUID();
    await this.editRequests(service.id, body.replace, async (client) => {
      await client.query("INSERT INTO pageout.requests(id,service,kind,name,description,url,payload,credential) VALUES($1,$2,$3,$4,$5,$6,$7,$8)", [
        id,
        service.id,
        kind,
        name,
        description,
        url,
        this.vault.seal(payload, id + ":payload"),
        this.vault.seal(key, id),
      ]);
    });
    return { id };
  }
  async release(service: string, version: unknown) {
    await this.db.query("INSERT INTO pageout.releases(service,version) VALUES($1,$2)", [service, field(version, 100)]);
  }
  private async run(service: Service, id: string, proposal?: Proposal) {
    const row = (
      await this.db.query("SELECT * FROM pageout.requests WHERE id=$1 AND service=$2 AND kind=$3 AND NOT retired", [
        id,
        service.id,
        proposal ? "fix" : "check",
      ])
    ).rows[0];
    if (!row) throw new HttpError(409, "request_changed");
    const key = this.vault.open(row.credential, id);
    const result = await this.send({
      url: row.url,
      key,
      method: proposal ? "POST" : "GET",
      payload: this.vault.open(row.payload, id + ":payload"),
      idempotency: proposal?.idempotencyKey,
    });
    const ok = result.status >= 200 && result.status < 300;
    if (proposal || !ok) return { ok, text: "" };
    const clean = key ? result.text.replaceAll(key, "••••") : result.text;
    return { ok, text: privateText(clean).slice(0, 350) };
  }
  async check(incident: Incident, service: Service, request: Saved, redact: (text: string) => string = privateText) {
    const result = await this.run(service, request.id).catch(networkFailure);
    const text = redact(request.name + ". " + (result?.ok ? result.text || "The check passed." : "I couldn't complete that check."));
    await this.ledger.record(incident.id, "check", "PageOut", text);
    return text;
  }
  async health(incident: string, service: Service, index = 0) {
    const response = await this.send({ url: service.health, method: "GET" }).catch(networkFailure);
    const passed = response ? response.status >= 200 && response.status < 300 : null;
    const message = passed === null ? "Couldn't reach the service." : passed ? "Health check passed." : "Health check failed.";
    await this.ledger.record(incident, "health", "PageOut", message, { index, passed });
    return passed;
  }
  async apply(proposal: Proposal, service: Service, say: (text: string) => Promise<void>) {
    const id = proposal.incidentId;
    await this.ledger.transition(id, "applying");
    void say("Got it. Running " + proposal.targetRelease + " now.");
    const before = await this.health(id, service);
    if ((await this.ledger.incident(id))?.resolvedAt) return;
    const result = await this.run(service, proposal.action, proposal).catch(networkFailure);
    if ((await this.ledger.incident(id))?.resolvedAt) return;
    if (!result?.ok) {
      await this.ledger.transition(id, "apply_failed");
      const message = result
        ? "The fix didn't succeed. Check the service before trying anything else."
        : "I couldn't confirm if the fix ran. Check the service before trying anything else.";
      await this.ledger.record(id, "rollback_failed", "PageOut", message, {}, proposal.callSid);
      return say(message);
    }
    await this.ledger.record(id, "fix", "PageOut", proposal.targetRelease + " request accepted.", { before }, proposal.callSid);
    return this.verify(id, service, say);
  }
  async verify(id: string, service: Service, say: (text: string) => Promise<void>) {
    return this.ledger.runExclusive(id, "verification_in_progress", async () => {
      const current = await this.ledger.incident(id);
      if (!current || current.resolvedAt) return;
      const again = current.stage === "verify_failed";
      const before = (await this.ledger.timeline(id)).findLast((t) => t.kind === "fix")?.detail.before;
      await this.ledger.transition(id, "verifying");
      if (again) await this.ledger.record(id, "verify_restarted", "PageOut", "Checking again.");
      void say("I'm checking " + service.name + " now.");
      let passes = 0;
      let last: boolean | null = null;
      for (let index = 1; index <= 5 && passes < 3; index++) {
        await delay(this.recoveryIntervalMs);
        if ((await this.ledger.incident(id))?.stage !== "verifying") return;
        last = await this.health(id, service, index);
        passes = last ? passes + 1 : 0;
        if (passes + 5 - index < 3) break;
      }
      if ((await this.ledger.incident(id))?.stage !== "verifying") return;
      if (passes < 3 || before !== false) {
        const text =
          passes === 3
            ? before === true
              ? "Health checks were already passing before the fix. I can’t confirm recovery."
              : "I couldn't check health before the fix. I can’t confirm recovery."
            : last === null
              ? "I can’t reach " + service.name + " to check it."
              : last
                ? "Health is improving, but I couldn’t confirm three passes."
                : service.name + " is still failing.";
        await this.ledger.transition(id, "verify_failed");
        await this.ledger.record(id, "verify_failed", "PageOut", text, { uncertain: passes === 3 || last !== false });
        return say(text + " Say check again, hand off, or close the incident if you’ve confirmed it.");
      }
      await this.ledger.transition(id, "resolved");
      await this.ledger.record(id, "verified", "PageOut", "Three health checks passed.");
      return say(service.name + " is back. All three checks passed.");
    });
  }
}
