import { createHash, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import { GOOD_RELEASE } from "../checkout/releases.ts";
import type { Role } from "./admission.ts";
import type { Ledger } from "./ledger.ts";
import { maskSpeech } from "./relay/speech.ts";

export const ROLLBACK_ACTION = "rollback_checkout";
export const APPROVER_ROLE: Role = "primary-oncall";
export const CODE_LENGTH = 4;
export const MAX_WRONG_ATTEMPTS = 3;

export type Proposal = {
  id: string;
  incidentId: string;
  action: string;
  targetRelease: string;
  authorizedRole: Role;
  callSid: string;
  sessionId: string;
  expiresAt: Date;
  idempotencyKey: string;
  status: "pending" | "consumed" | "expired" | "cleared_new_call" | "cleared_call_ended" | "locked" | "superseded";
};

export type Channel = "relay_dtmf" | "spoken_digits" | "spoken_approval" | "http_ui" | "caller_id" | "wrong_role" | "prompt_injection";

export type ConfirmInput = { incidentId: string; callSid: string; sessionId: string; role: Role; digits: string };

export type ConfirmResult = { accepted: true; proposal: Proposal } | { accepted: false; reason: string };

function hashCode(proposalId: string, code: string): string {
  return createHash("sha256").update(`${proposalId}:${code}`).digest("hex");
}

export class KeypadConfirmations {
  private readonly db: pg.Pool;
  private readonly ledger: Ledger;
  readonly ttlMs: number;

  constructor(db: pg.Pool, ledger: Ledger, ttlMs: number) {
    this.db = db;
    this.ledger = ledger;
    this.ttlMs = ttlMs;
  }

  async propose(input: { incidentId: string; callSid: string; sessionId: string; role: Role; fix?: { id: string; name: string } }): Promise<{ proposal: Proposal; code: string }> {
    if (input.role !== APPROVER_ROLE) throw new Error(`${input.role} cannot open a ${ROLLBACK_ACTION} proposal`);
    const id = randomUUID();
    const action = input.fix?.id ?? ROLLBACK_ACTION;
    const target = input.fix?.name ?? GOOD_RELEASE;
    const code = Array.from({ length: CODE_LENGTH }, () => randomInt(0, 10)).join("");
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      if (input.fix) {
        const saved = await client.query(
          `SELECT FROM pageout.requests r JOIN pageout.incidents i ON i.service_id=r.service
           WHERE i.id=$1 AND r.id=$2 AND r.kind='fix' AND NOT r.retired FOR KEY SHARE OF r`,
          [input.incidentId, action],
        );
        if (!saved.rowCount) throw new Error("The requested fix has changed");
      }
      await client.query("UPDATE pageout.proposals SET status = 'superseded', decided_at = clock_timestamp() WHERE incident_id = $1 AND status = 'pending'", [input.incidentId]);
      const row = (
        await client.query(
          `INSERT INTO pageout.proposals (id, incident_id, action, target_release, authorized_role, call_sid, session_id, code_hash, expires_at, idempotency_key, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, clock_timestamp() + make_interval(secs => $9), $10, 'pending') RETURNING *`,
          [id, input.incidentId, action, target, APPROVER_ROLE, input.callSid, input.sessionId, hashCode(id, code), this.ttlMs / 1000, `${action}:${input.incidentId}:${id}`],
        )
      ).rows[0];
      const stage = (await client.query<{ stage: string }>("SELECT stage FROM pageout.incidents WHERE id = $1", [input.incidentId])).rows[0]?.stage;
      if (stage === "ingested" || (stage === "verify_failed" && input.fix)) await this.ledger.transition(input.incidentId, "diagnosing", client);
      if (stage !== "proposed") await this.ledger.transition(input.incidentId, "proposed", client);
      await this.ledger.record(
        input.incidentId,
        "proposal_created",
        input.role,
        `Proposed ${target}; keypad code issued, expires in ${Math.round(this.ttlMs / 1000)} s.`,
        { proposalId: id },
        input.callSid,
        client,
      );
      await client.query("COMMIT");
      this.ledger.notify(input.incidentId);
      return { proposal: toProposal(row), code };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async confirm(input: ConfirmInput): Promise<ConfirmResult> {
    const client = await this.db.connect();
    let result: ConfirmResult;
    let proposalId: string | null = null;
    try {
      await client.query("BEGIN");
      const row = (
        await client.query("SELECT *, expires_at <= clock_timestamp() AS is_expired FROM pageout.proposals WHERE incident_id = $1 AND status = 'pending' FOR UPDATE", [
          input.incidentId,
        ])
      ).rows[0];
      proposalId = row?.id ?? null;
      const wrongSoFar = row
        ? Number(
            (await client.query("SELECT count(*) FROM pageout.keypad_attempts WHERE proposal_id = $1 AND outcome = 'rejected' AND reason = 'wrong_code'", [row.id])).rows[0].count,
          )
        : 0;
      const reason = !row
        ? await this.spentCodeReason(client, input.incidentId, input.digits)
        : row.call_sid !== input.callSid
          ? "wrong_call"
          : row.session_id !== input.sessionId
            ? "wrong_session"
            : row.authorized_role !== input.role
              ? "wrong_role"
              : row.is_expired
                ? "expired"
                : wrongSoFar >= MAX_WRONG_ATTEMPTS
                  ? "too_many_attempts"
                  : !/^\d+$/.test(input.digits) || input.digits.length !== CODE_LENGTH
                    ? "wrong_length"
                    : !timingSafeEqual(Buffer.from(hashCode(row.id, input.digits)), Buffer.from(row.code_hash))
                      ? "wrong_code"
                      : null;
      if (reason) {
        if (reason === "wrong_code" && wrongSoFar + 1 === MAX_WRONG_ATTEMPTS) {
          await client.query("UPDATE pageout.proposals SET status='locked',decided_at=clock_timestamp() WHERE id=$1", [row.id]);
          await this.ledger.transition(input.incidentId, "diagnosing", client);
          await this.ledger.record(input.incidentId, "proposal_cleared", "PageOut", "Three wrong codes. Approval cancelled.", { status: "locked" }, input.callSid, client);
          result = { accepted: false, reason: "too_many_attempts" };
        } else result = { accepted: false, reason };
      } else {
        const consumed = (
          await client.query("UPDATE pageout.proposals SET status = 'consumed', decided_at = clock_timestamp() WHERE id = $1 AND status = 'pending' RETURNING *", [row.id])
        ).rows[0];
        await this.ledger.transition(input.incidentId, "confirmed", client);
        await this.ledger.record(
          input.incidentId,
          "keypad_confirmed",
          input.role,
          `Keypad confirmation accepted for ${row.target_release}.`,
          { proposalId: row.id },
          input.callSid,
          client,
        );
        result = { accepted: true, proposal: toProposal(consumed) };
      }
      await client.query("INSERT INTO pageout.keypad_attempts (incident_id, proposal_id, call_sid, channel, outcome, reason) VALUES ($1, $2, $3, 'relay_dtmf', $4, $5)", [
        input.incidentId,
        proposalId,
        input.callSid,
        result.accepted ? "accepted" : "rejected",
        result.accepted ? "ok" : result.reason,
      ]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    if (!result.accepted)
      await this.ledger.record(input.incidentId, "keypad_rejected", input.role, `Keypad input rejected: ${result.reason}.`, { proposalId, reason: result.reason }, input.callSid);
    else this.ledger.notify(input.incidentId);
    return result;
  }

  private async spentCodeReason(client: pg.PoolClient, incidentId: string, digits: string): Promise<"code_already_used" | "expired" | "no_pending_proposal" | "too_many_attempts"> {
    const spent = (
      await client.query<{ id: string; code_hash: string; status: string }>(
        "SELECT id, code_hash, status FROM pageout.proposals WHERE incident_id = $1 AND status IN ('consumed', 'expired','locked') ORDER BY created_at DESC",
        [incidentId],
      )
    ).rows;
    const match = spent.find((p) => timingSafeEqual(Buffer.from(hashCode(p.id, digits)), Buffer.from(p.code_hash)));
    if (!match) return "no_pending_proposal";
    if (match.status === "locked") return "too_many_attempts";
    return match.status === "consumed" ? "code_already_used" : "expired";
  }

  async refuseChannel(incidentId: string, channel: Exclude<Channel, "relay_dtmf">, callSid: string | null, detail: string): Promise<void> {
    const pending = (await this.db.query<{ id: string }>("SELECT id FROM pageout.proposals WHERE incident_id = $1 AND status = 'pending'", [incidentId])).rows[0];
    await this.db.query("INSERT INTO pageout.keypad_attempts (incident_id, proposal_id, call_sid, channel, outcome, reason) VALUES ($1, $2, $3, $4, 'rejected', $5)", [
      incidentId,
      pending?.id ?? null,
      callSid,
      channel,
      detail,
    ]);
    await this.ledger.record(
      incidentId,
      "approval_refused",
      "pageout",
      `Refused approval via ${channel.replace("_", " ")}: only the primary on-call's keypad digits on the live call count.`,
      { channel, detail },
      callSid,
    );
  }

  async clearForNewCall(incidentId: string, callSid: string): Promise<number> {
    return this.clear(incidentId, callSid, "cleared_new_call", "A new call started, so the unfinished proposal was cleared.", "any");
  }

  async clearForCallEnded(incidentId: string, callSid: string): Promise<number> {
    return this.clear(incidentId, callSid, "cleared_call_ended", "The call ended before a valid confirmation, so its proposal was cleared.", "bound_to_call");
  }

  async expireStale(): Promise<number> {
    return this.clear(null, null, "expired", "The keypad proposal expired before a valid confirmation.", "expired");
  }

  private async clear(incidentId: string | null, callSid: string | null, status: Proposal["status"], summary: string, which: "any" | "bound_to_call" | "expired"): Promise<number> {
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      const rows = (
        await client.query(
          `UPDATE pageout.proposals SET status = $2, decided_at = clock_timestamp()
           WHERE ($1::text IS NULL OR incident_id = $1) AND status = 'pending'
             AND ($3 <> 'expired' OR expires_at <= clock_timestamp())
             AND ($3 <> 'bound_to_call' OR call_sid = $4) RETURNING id, incident_id`,
          [incidentId, status, which, callSid],
        )
      ).rows;
      for (const row of rows) {
        await this.ledger.transition(row.incident_id, "diagnosing", client);
        await this.ledger.record(row.incident_id, "proposal_cleared", "pageout", summary, { proposalIds: [row.id], status }, callSid, client);
      }
      await client.query("COMMIT");
      for (const row of rows) this.ledger.notify(row.incident_id);
      return rows.length;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async pending(incidentId: string): Promise<Proposal | null> {
    const row = (await this.db.query("SELECT * FROM pageout.proposals WHERE incident_id = $1 AND status = 'pending'", [incidentId])).rows[0];
    return row ? toProposal(row) : null;
  }

  async attempts(incidentId: string): Promise<{ at: string; channel: string; outcome: string; reason: string; callSid: string | null }[]> {
    const rows = (await this.db.query("SELECT * FROM pageout.keypad_attempts WHERE incident_id = $1 ORDER BY id", [incidentId])).rows;
    return rows.map((r) => ({
      at: r.at.toISOString(),
      channel: r.channel,
      outcome: r.outcome,
      reason: r.channel === "spoken_digits" && /^spoke \d{1,3} digits$/.test(r.reason) ? r.reason : maskSpeech(r.reason),
      callSid: r.call_sid,
    }));
  }

  async proposals(incidentId: string): Promise<Proposal[]> {
    const rows = (await this.db.query("SELECT * FROM pageout.proposals WHERE incident_id = $1 ORDER BY created_at", [incidentId])).rows;
    return rows.map(toProposal);
  }
}

function toProposal(row: Record<string, any>): Proposal {
  return {
    id: row.id,
    incidentId: row.incident_id,
    action: row.action,
    targetRelease: row.target_release,
    authorizedRole: row.authorized_role,
    callSid: row.call_sid,
    sessionId: row.session_id,
    expiresAt: row.expires_at,
    idempotencyKey: row.idempotency_key,
    status: row.status,
  };
}

export function rejectionLine(reason: string, digits: string): string {
  switch (reason) {
    case "no_pending_proposal":
      return `Got ${digits.length ? digits.split("").join(" ") : "no digits"}. Nothing is waiting for a code, so nothing changed.`;
    case "code_already_used":
      return "That code was already used once. Nothing changed.";
    case "wrong_code":
      return "That code doesn't match. Nothing changed. Try again.";
    case "wrong_length":
      return "That wasn't four digits. Nothing changed. Key all four, then pound.";
    case "expired":
      return "That code expired. Nothing changed. Ask for the fix again to get a new code.";
    case "too_many_attempts":
      return "Too many wrong codes. I cancelled that fix. Ask for a new code to try again.";
    case "wrong_call":
    case "wrong_session":
      return "That code belongs to another call. Nothing changed.";
    case "wrong_role":
      return "Only the primary on-call can confirm. Nothing changed.";
    default:
      return `Rejected: ${reason}. Nothing changed.`;
  }
}
