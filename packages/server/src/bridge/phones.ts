import { randomInt, randomUUID } from "node:crypto";
import { parsePhoneNumberFromString } from "libphonenumber-js/max";
import type pg from "pg";
import { HttpError } from "../shared/http.ts";
import type { BridgeConfig } from "./app.ts";
import type { Ledger } from "./ledger.ts";
import { field, type Vault } from "./services.ts";
import { hangupTwiml, sayTwiml, type CallControl } from "./twilio.ts";

type Signup = { purpose: "create" | "join" | "signin"; name: string; workspace: string; invite: string; phone: string };
type Member = { id: string; name: string; phone: string; contact: string; position: number };
type Team = { id: string; name: string; ring: number; rotation: Date | null; cover: string | null; cover_until: Date | null };
type Dial = {
  id: string;
  sid: string;
  incident: string | null;
  member: string | null;
  owner: string;
  contact: string;
  state: string;
  remaining: string[];
  purpose: string;
  signup: Signup | null;
  challenge: string | null;
};
export type Limits = { number: number; visitor: number; dailyMicros: number };
const WEEK = 7 * 86400000;
export function callOrder(team: Team, people: Member[], now = Date.now()) {
  const offset = team.rotation ? Math.max(0, 1 + Math.floor((now - team.rotation.getTime()) / WEEK)) % people.length : 0;
  const order = [...people.slice(offset), ...people.slice(0, offset)];
  const cover = order.find((p) => p.id === team.cover);
  return cover && team.cover_until && team.cover_until.getTime() > now ? [cover, ...order.slice(1).filter((p) => p.id !== cover.id)] : order;
}
export function normalizePhone(value: unknown) {
  const number = parsePhoneNumberFromString(field(value, 32), { extract: false });
  if (!number?.isValid() || number.ext) throw new HttpError(400, "invalid_number");
  if (number.country !== "US" && number.country !== "CA") throw new HttpError(400, "country");
  if (!["FIXED_LINE", "MOBILE", "FIXED_LINE_OR_MOBILE", "VOIP"].includes(number.getType() ?? "")) throw new HttpError(400, "unsupported_number");
  return number.number;
}
const missed = ["completed", "busy", "no-answer", "failed", "canceled"];

const openGroup = `SELECT i.id FROM pageout.incidents i JOIN pageout.incidents source
  ON i.service_id=source.service_id AND (i.id=source.id OR i.paging_group=source.paging_group)
  WHERE source.id=$1 AND i.resolved_at IS NULL`;
const activeCalls = `SELECT * FROM pageout.dials WHERE incident IN (${openGroup})
  AND member IS NOT NULL AND state IN ('ringing','waiting','answered') FOR UPDATE`;

async function pageTarget(client: pg.Pool | pg.PoolClient, id: string) {
  return (await client.query<{ id: string }>(openGroup + " ORDER BY (i.id=$1) DESC,i.opened_at,i.id LIMIT 1", [id])).rows[0]?.id;
}

export class Phones {
  ledger: Ledger;
  db: pg.Pool;
  vault: Vault;
  config: BridgeConfig;
  control: CallControl;
  constructor(ledger: Ledger, vault: Vault, config: BridgeConfig, control: CallControl) {
    this.ledger = ledger;
    this.db = ledger.pool;
    this.vault = vault;
    this.config = config;
    this.control = control;
  }
  get number() {
    return this.config.transport.kind === "twilio" ? this.config.transport.phoneNumber : null;
  }
  async roster(id: string) {
    const team = (await this.db.query<Team>("SELECT * FROM pageout.teams WHERE id=$1", [id])).rows[0]!;
    const members = (await this.db.query<Member>("SELECT * FROM pageout.members WHERE team=$1 ORDER BY position,id", [id])).rows;
    return { team, members, order: callOrder(team, members) };
  }
  async start(owner: string, visitor: string, body: Record<string, unknown>, sample: () => Promise<{ incidentId: string }>) {
    const to = normalizePhone(body.phone);
    const purpose = field(body.purpose, 10);
    if (!["sample", "create", "join", "signin"].includes(purpose)) throw new HttpError(400, "invalid_purpose");
    const contact = this.vault.digest(to);
    const code = String(randomInt(1000, 9000));
    const signup: Signup | null =
      purpose === "sample"
        ? null
        : {
            purpose: purpose === "create" ? "create" : purpose === "join" ? "join" : "signin",
            name: purpose === "signin" ? "" : field(body.name, 60),
            workspace: purpose === "create" ? field(body.workspace, 80) : "",
            invite: purpose === "join" ? this.vault.digest(field(body.invite, 100)) : "",
            phone: this.vault.seal(to, contact),
          };
    if (signup?.invite && !(await this.db.query("SELECT FROM pageout.invites WHERE digest=$1 AND expires>now()", [signup.invite])).rowCount)
      throw new HttpError(410, "invite_expired");
    let incident: string | undefined;
    const id = await this.place({
      owner,
      visitor: this.vault.digest(visitor),
      to,
      purpose,
      stage: purpose === "sample" ? async () => (incident = (await sample()).incidentId) : undefined,
      signup,
      code,
      ring: 30,
      remaining: [],
    });
    return { id, code, incidentId: incident };
  }

  private async place(input: {
    owner?: string;
    visitor: string;
    to: string;
    purpose: string;
    incident?: string;
    stage?: () => Promise<string>;
    signup?: Signup | null;
    member?: Member;
    code?: string;
    ring: number;
    remaining: string[];
  }) {
    if (!this.number) throw new HttpError(503, "phone_unavailable");
    const to = normalizePhone(input.to);
    const contact = this.vault.digest(to);
    const id = randomUUID();
    const relay = input.incident || input.stage;
    const seconds = relay ? this.config.maxCallSeconds : 60;
    const cost = Math.ceil((seconds + 5) / 60) * (relay ? 84000 : 14000) + 7500;
    const limits = this.config.limits;
    if (!Number.isSafeInteger(limits.dailyMicros) || limits.dailyMicros < cost) throw new HttpError(429, "spend_limit");
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('pageout phone budget'))");
      if (input.purpose !== "page" && (await client.query("SELECT FROM pageout.blocked WHERE contact=$1", [contact])).rowCount)
        throw new HttpError(403, "blocked_number");
      const counts = (
        await client.query(
          `SELECT count(*) FILTER(WHERE contact=$1) calls, count(*) FILTER(WHERE visitor=$2) visits,
        coalesce(sum(cost),0) spend FROM pageout.dials WHERE purpose<>'browser' AND (purpose='page')=$3 AND placed>now()-interval '24 hours'`,
          [contact, input.visitor, input.purpose === "page"],
        )
      ).rows[0];
      if (Number(counts.calls) >= limits.number || Number(counts.visits) >= limits.visitor) throw new HttpError(429, "call_limit");
      if (Number(counts.spend) + cost > limits.dailyMicros) throw new HttpError(429, "spend_limit");
      if (input.member && input.incident) {
        const open = await pageTarget(client, input.incident);
        if (!open) throw new HttpError(409, "page_closed");
        if ((await client.query(activeCalls, [open])).rowCount) throw new HttpError(409, "already_calling");
        input.incident = open;
      }
      if (
        input.member &&
        !(
          await client.query(
            "SELECT FROM pageout.incidents i JOIN pageout.services s ON s.id=i.service_id JOIN pageout.members m ON m.team=s.team WHERE i.id=$1 AND i.resolved_at IS NULL AND m.id=$2 AND NOT s.retired",
            [input.incident, input.member.id],
          )
        ).rowCount
      )
        throw new HttpError(409, "page_closed");
      const dial = await client.query(
        `INSERT INTO pageout.dials(id,owner,visitor,contact,purpose,incident,member,remaining,challenge,signup,cost,deadline)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now()+make_interval(secs=>$12)) ON CONFLICT DO NOTHING`,
        [
          id,
          input.owner,
          input.visitor,
          contact,
          input.purpose,
          input.incident,
          input.member?.id,
          input.remaining,
          input.code ? this.vault.digest(id + input.code) : null,
          input.signup,
          cost,
          input.ring + 60,
        ],
      );
      if (!dial.rowCount) throw new HttpError(409, "already_calling");
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    if (input.stage) {
      try {
        input.incident = await input.stage();
        await this.db.query("UPDATE pageout.dials SET incident=$2 WHERE id=$1", [id, input.incident]);
      } catch (error) {
        await this.db.query("DELETE FROM pageout.dials WHERE id=$1 AND sid IS NULL", [id]);
        throw error;
      }
    }
    const url = this.config.twilio.publicBaseUrl + "/twilio/dials/" + id;
    let sid;
    try {
      sid = await this.control.dial({
        From: this.number,
        To: to,
        Timeout: String(input.ring),
        TimeLimit: String(seconds),
        MachineDetection: "Enable",
        MachineDetectionSilenceTimeout: "2500",
        Url: url,
        StatusCallback: url + "/status",
        StatusCallbackEvent: "completed",
      });
    } catch {
      await this.db.query("UPDATE pageout.dials SET state='failed',cost=0,signup=null,challenge=null WHERE id=$1 AND state='ringing'", [id]);
      throw new HttpError(502, "dial_failed");
    }
    const attached = await this.db.query("UPDATE pageout.dials SET sid=$1 WHERE id=$2 AND sid IS NULL RETURNING state,incident", [sid, id]);
    if (attached.rows[0]?.state === "canceled") {
      this.stopOutbound(sid, "ringing");
      return id;
    }
    const target = attached.rows[0]?.incident ?? input.incident;
    if (target) await this.ledger.record(target, "dial", input.member?.name ?? "Sam", "Calling " + (input.member?.name ?? "Sam") + ".", {}, sid);
    return id;
  }

  private stopOutbound(sid: string, state: string) {
    void this.control.complete(sid, state === "ringing" ? "canceled" : "completed").catch((error: Error) => {
      const log = this.config.log ?? console.warn;
      log("Unable to stop outbound call: " + error.name);
    });
  }

  async answerInBrowser(incident: string, sid: string): Promise<boolean> {
    const client = await this.db.connect();
    let pending: Dial | undefined;
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('pageout phone budget'))");
      pending = (await client.query<Dial>(activeCalls, [incident])).rows[0];
      if (pending?.state === "answered") {
        await client.query("ROLLBACK");
        return pending.sid === sid;
      }
      if (pending)
        await client.query(
          "UPDATE pageout.dials SET cost=CASE WHEN state='ringing' THEN 0 ELSE least(cost,21500) END,state='canceled',remaining='{}' WHERE id=$1",
          [pending.id],
        );
      const claim = await client.query(
        `INSERT INTO pageout.dials(sid,contact,visitor,incident,member,remaining,purpose,cost,deadline,state)
        SELECT a.call_sid,m.contact,'team:'||m.id,a.incident_id,m.id,'{}','browser',0,a.deadline_at,'answered'
        FROM pageout.admissions a JOIN pageout.members m ON a.member=m.id
        WHERE a.call_sid=$1 AND a.incident_id=$2 AND EXISTS(SELECT FROM pageout.incidents WHERE id=$2 AND resolved_at IS NULL) AND a.status='active' AND a.route='voice_sdk'
        ON CONFLICT DO NOTHING`,
        [sid, incident],
      );
      if (!claim.rowCount) {
        await client.query("ROLLBACK");
        return false;
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    if (pending?.sid) this.stopOutbound(pending.sid, pending.state);
    const name = await this.name(sid);
    await this.ledger.record(incident, "answered", name, name + " answered in the browser.", {}, sid);
    return true;
  }

  async groupSize(incident: string) {
    return (await this.db.query(openGroup, [incident])).rowCount ?? 0;
  }
  async canRespond(sid: string, incident: string) {
    const active = await this.db.query(
      `SELECT FROM pageout.dials d JOIN pageout.admissions a ON a.call_sid=d.sid
       WHERE d.sid=$1 AND d.incident=$2 AND d.member IS NOT NULL AND d.state='answered' AND a.status='active'`,
      [sid, incident],
    );
    return active.rowCount === 1;
  }

  revoke?: (owners: string[], sids: string[]) => Promise<void>;
  async removeMember(team: string, id: string) {
    const client = await this.db.connect();
    let dials: Dial[] = [],
      owners: string[] = [];
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('pageout phone budget'))");
      const member = await client.query("SELECT FROM pageout.members WHERE team=$1 AND id=$2 FOR UPDATE", [team, id]);
      if (!member.rowCount) throw new HttpError(404, "member_missing");
      owners = (await client.query("DELETE FROM pageout.sessions WHERE member=$1 RETURNING owner", [id])).rows.map((row) => row.owner);
      await client.query("DELETE FROM pageout.invites WHERE team=$1", [team]);
      await client.query("UPDATE pageout.teams SET cover=null, cover_until=null WHERE cover=$1", [id]);
      await client.query(
        "UPDATE pageout.admissions SET deadline_at=CASE WHEN status='token_issued' THEN now() ELSE deadline_at END,member=null WHERE member=$1",
        [id],
      );
      dials = (await client.query<Dial>("SELECT * FROM pageout.dials WHERE member=$1 AND state IN ('ringing','waiting','answered') FOR UPDATE", [id]))
        .rows;
      await client.query(
        `UPDATE pageout.dials SET member=null, state=CASE WHEN state IN ('ringing','waiting','answered') THEN 'canceled' ELSE state END,
        cost=CASE WHEN state='ringing' THEN 0 WHEN state='waiting' THEN least(cost,21500) ELSE cost END WHERE member=$1`,
        [id],
      );
      await client.query("DELETE FROM pageout.members WHERE id=$1", [id]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    await this.revoke?.(owners, dials.map((d) => d.sid).filter(Boolean));
    for (const dial of dials) {
      if (dial.sid) this.stopOutbound(dial.sid, dial.state);
      if (dial.incident && !(await this.ledger.incident(dial.incident))?.resolvedAt)
        await this.next(
          dial.incident,
          dial.remaining.filter((m) => m !== id),
        );
    }
  }
  async removeService(id: string) {
    const { rows } = await this.db.query(
      `WITH retired AS (
      UPDATE pageout.services SET retired=true,runbook='',health='',digest=gen_random_uuid()::text WHERE id=$1 RETURNING id
    ), deleted AS (DELETE FROM pageout.requests WHERE service IN (SELECT id FROM retired))
    SELECT id FROM pageout.incidents WHERE service_id=$1 AND resolved_at IS NULL`,
      [id],
    );
    for (const row of rows) await this.resolve(row.id, "Service removed");
    const calls = await this.db.query(
      "SELECT sid FROM pageout.dials d JOIN pageout.incidents i ON i.id=d.incident WHERE i.service_id=$1 AND state='answered'",
      [id],
    );
    await this.revoke?.(
      [],
      calls.rows.map((r) => r.sid),
    );
    for (const row of calls.rows) this.stopOutbound(row.sid, "answered");
  }
  async resolve(id: string, actor: string) {
    const client = await this.db.connect();
    let pending: Dial[] = [];
    let next: string | undefined;
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('pageout phone budget'))");
      await client.query("UPDATE pageout.proposals SET status='superseded',decided_at=now() WHERE incident_id=$1 AND status='pending'", [id]);
      const closed = await client.query(
        "UPDATE pageout.incidents SET stage='resolved',resolved_at=now() WHERE id=$1 AND service_id IS NOT NULL AND resolved_at IS NULL",
        [id],
      );
      if (closed.rowCount) {
        pending = (await client.query<Dial>("SELECT * FROM pageout.dials WHERE incident=$1 AND state IN ('ringing','waiting') FOR UPDATE", [id]))
          .rows;
        if (pending.length) next = await pageTarget(client, id);
        if (next) {
          await client.query("UPDATE pageout.dials SET incident=$2 WHERE incident=$1 AND state IN ('ringing','waiting')", [id, next]);
          await this.ledger.record(next, "dial", "PageOut", "Paging continues from " + id + ".", {}, pending[0]?.sid, client);
        } else {
          await client.query(
            `UPDATE pageout.dials SET cost=CASE WHEN state='ringing' THEN 0 ELSE least(cost,21500) END,
             state='canceled',remaining='{}' WHERE incident=$1 AND state IN ('ringing','waiting')`,
            [id],
          );
        }
        await this.ledger.record(
          id,
          "closed",
          actor,
          actor === "Service removed" ? "Closed when the service was removed." : actor + " marked the incident resolved.",
          {},
          null,
          client,
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    this.ledger.notify(id);
    if (next) this.ledger.notify(next);
    else for (const dial of pending) if (dial.sid) this.stopOutbound(dial.sid, dial.state);
  }

  async page(incident: string, fromSid?: string, onlyMember?: string, grouped = false) {
    if (grouped) incident = (await pageTarget(this.db, incident)) ?? incident;
    const incidentRow = await this.ledger.incident(incident);
    if (!incidentRow?.serviceId || incidentRow.resolvedAt) return;
    const service = (await this.db.query("SELECT team FROM pageout.services WHERE id=$1", [incidentRow.serviceId])).rows[0];
    const { order } = await this.roster(service.team);
    let list = order.map((p) => p.id);
    if (onlyMember) list = [onlyMember];
    if (fromSid) {
      const previous = (
        await this.db.query("UPDATE pageout.dials SET state='handed' WHERE sid=$1 AND incident=$2 AND state='answered' RETURNING member", [
          fromSid,
          incident,
        ])
      ).rows[0];
      const responder =
        previous?.member ??
        (await this.db.query("SELECT member FROM pageout.admissions WHERE call_sid=$1 AND incident_id=$2", [fromSid, incident])).rows[0]?.member;
      if (responder) {
        const index = list.indexOf(responder);
        list = [...list.slice(index + 1), ...list.slice(0, Math.max(index, 0))];
      }
    }
    if (!list.length) return null;
    return this.next(incident, onlyMember || grouped ? list : [...list, ...list, ...list]);
  }
  private async next(source: string, remaining: string[]): Promise<string | null> {
    const id = await pageTarget(this.db, source);
    if (!id) return null;
    if (!this.number) {
      await this.ledger.record(id, "exhausted", "PageOut", "Phone calls are unavailable. Answer in the browser.");
      return null;
    }
    while (remaining.length) {
      const member = remaining.shift()!;
      const person = (
        await this.db.query<Member & { ring: number }>(
          `SELECT m.*,t.ring FROM pageout.members m JOIN pageout.teams t ON m.team=t.id
        JOIN pageout.services s ON s.team=t.id JOIN pageout.incidents i ON i.service_id=s.id WHERE i.id=$1 AND m.id=$2`,
          [id, member],
        )
      ).rows[0];
      if (!person) continue;
      try {
        await this.place({
          visitor: "team:" + person.id,
          to: this.vault.open(person.phone, person.contact),
          purpose: "page",
          incident: id,
          member: person,
          remaining,
          ring: person.ring,
        });
        return person.name;
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        if (error.status === 409) return null;
        await this.ledger.record(id, "missed", person.name, "Couldn’t call " + person.name + ".");
        if (error.message === "spend_limit") break;
      }
    }
    await this.ledger.record(id, "exhausted", "PageOut", "Nobody answered.");
    return null;
  }
  async finish(id: string, reason: string) {
    const row = (
      await this.db.query<Dial>(
        `UPDATE pageout.dials SET state=CASE WHEN state='answered' THEN 'ended' ELSE $2 END,
      cost=CASE WHEN state='answered' THEN cost WHEN state='waiting' OR $2 IN ('voicemail','completed') THEN least(cost,21500) ELSE 0 END,
      signup=null,challenge=null WHERE id=$1 AND state IN ('ringing','waiting','answered') RETURNING *`,
        [id, reason],
      )
    ).rows[0];
    if (!row?.incident || !row.member || row.state === "ended") return;
    const target = await pageTarget(this.db, row.incident);
    if (!target) return;
    const name = await this.name(row.sid);
    await this.ledger.record(target, "missed", name, name + (reason === "voicemail" ? " went to voicemail." : " didn’t answer."), {}, row.sid);
    await this.next(target, row.remaining);
  }
  async sweep() {
    const stale = await this.db.query("SELECT id FROM pageout.dials WHERE state IN ('ringing','waiting','answered') AND deadline<now()");
    for (const row of stale.rows) await this.finish(row.id, "no-answer");
    await this.db.query(`DELETE FROM pageout.dials WHERE placed<now()-interval '24 hours' AND member IS NULL;
      DELETE FROM pageout.sessions WHERE expires<=now(); DELETE FROM pageout.invites WHERE expires<=now()`);
  }
  async name(sid: string) {
    return (
      (
        await this.db.query(
          "SELECT name FROM pageout.members WHERE id IN (SELECT member FROM pageout.dials WHERE sid=$1 UNION SELECT member FROM pageout.admissions WHERE call_sid=$1)",
          [sid],
        )
      ).rows[0]?.name ?? "Sam"
    );
  }
  async webhook(id: string, action: string, params: Record<string, string>, connect: (incident: string, team: boolean) => Promise<string>) {
    const sid = params.CallSid!;
    const row = (await this.db.query<Dial>("UPDATE pageout.dials SET sid=$2 WHERE id=$1 AND (sid=$2 OR sid IS NULL) RETURNING *", [id, sid])).rows[0];
    if (!row) return hangupTwiml();
    if (action === "status") {
      if (missed.includes(params.CallStatus!)) await this.finish(id, params.CallStatus!);
      return hangupTwiml();
    }
    if (!action && row.state === "ringing") {
      if (params.AnsweredBy?.startsWith("machine") || params.AnsweredBy === "fax") {
        await this.finish(id, "voicemail");
        return hangupTwiml();
      }
      const waiting = await this.db.query("UPDATE pageout.dials SET state='waiting' WHERE id=$1 AND state='ringing'", [id]);
      if (!waiting.rowCount) return hangupTwiml();
      const input = row.member ? 'input="speech dtmf" speechTimeout="auto" numDigits="1"' : 'input="dtmf" numDigits="4"';
      let prompt = "Hi, it’s PageOut. Key in the four digits on your screen.";
      if (row.member && row.incident) {
        const incident = params.AnsweredBy === "human" ? await this.ledger.incident(row.incident) : null;
        prompt = `${incident?.title ?? "You have a page"}. Say hello or press one to take the page from PageOut.`;
      } else if (row.purpose !== "page") {
        prompt += " If you didn’t ask for this call, press nine to stop sample and verification calls.";
      }
      return `<Response><Gather ${input} timeout="7" actionOnEmptyResult="true" action="/twilio/dials/${id}/answer">${sayTwiml(prompt)}</Gather><Hangup/></Response>`;
    }
    if (action !== "answer" || row.state !== "waiting") return hangupTwiml();
    if (row.purpose !== "page" && params.Digits === "9") {
      await this.db.query("INSERT INTO pageout.blocked VALUES($1) ON CONFLICT DO NOTHING", [row.contact]);
      await this.finish(id, "blocked");
      return hangupTwiml("We won’t make any more sample or verification calls to this number.");
    }
    if (row.member ? !(params.SpeechResult?.trim() || params.Digits === "1") : row.challenge !== this.vault.digest(id + (params.Digits ?? ""))) {
      await this.finish(id, "no-answer");
      return hangupTwiml("I couldn’t confirm that. Goodbye.");
    }
    if (row.signup) return this.authenticate(row);
    if (!row.incident) return hangupTwiml();
    const claimed = await this.db.query(
      `UPDATE pageout.dials SET state='answered',challenge=null,deadline=now()+make_interval(secs=>$2)
      WHERE id=$1 AND state='waiting' AND deadline>now() AND EXISTS(SELECT FROM pageout.incidents i WHERE i.id=incident AND i.resolved_at IS NULL) RETURNING incident`,
      [id, this.config.maxCallSeconds + 10],
    );
    if (!claimed.rowCount) return hangupTwiml();
    const incident: string = claimed.rows[0].incident;
    const xml = await connect(incident, Boolean(row.member));
    if (!xml.includes("<ConversationRelay")) {
      await this.db.query("UPDATE pageout.dials SET state='waiting' WHERE id=$1", [id]);
      await this.finish(id, "failed");
      return hangupTwiml("We couldn't start the call. Try the browser instead.");
    }
    const name = await this.name(sid);
    await this.ledger.record(incident, "answered", name, name + " answered.", {}, sid);
    return xml;
  }
  private async authenticate(row: Dial) {
    const client = await this.db.connect();
    const info = row.signup!;
    try {
      await client.query("BEGIN");
      const claim = await client.query(
        "UPDATE pageout.dials SET state='verified',signup=null,challenge=null WHERE id=$1 AND state='waiting' AND deadline>now()",
        [row.id],
      );
      if (!claim.rowCount) throw new HttpError(410, "expired");
      let team;
      if (info.purpose === "create")
        team = (await client.query("INSERT INTO pageout.teams(name) VALUES($1) RETURNING id", [info.workspace])).rows[0].id;
      if (info.purpose === "join") {
        team = (await client.query("DELETE FROM pageout.invites WHERE digest=$1 AND expires>now() RETURNING team", [info.invite])).rows[0]?.team;
        if (!team) throw new HttpError(410, "expired");
      }
      let member;
      if (team) {
        await client.query("SELECT FROM pageout.teams WHERE id=$1 FOR UPDATE", [team]);
        member = (
          await client.query(
            `INSERT INTO pageout.members(name,team,phone,contact,position) VALUES ($1,$2,$3,$4,
          (SELECT coalesce(max(position),0)+1 FROM pageout.members WHERE team=$2)) ON CONFLICT(team,contact) DO UPDATE SET name=excluded.name RETURNING id`,
            [info.name, team, info.phone, row.contact],
          )
        ).rows[0];
      } else member = (await client.query("SELECT id FROM pageout.members WHERE contact=$1 ORDER BY id LIMIT 1", [row.contact])).rows[0];
      if (!member) throw new HttpError(404, "no_account");
      await client.query(
        `INSERT INTO pageout.sessions VALUES($1,$2,now()+interval '30 days')
        ON CONFLICT(owner) DO UPDATE SET member=excluded.member,expires=excluded.expires`,
        [row.owner, member.id],
      );
      await client.query("COMMIT");
      return hangupTwiml("You’re signed in. You can hang up.");
    } catch (error) {
      await client.query("ROLLBACK");
      if (!(error instanceof HttpError)) throw error;
      await this.finish(row.id, error.message);
      return hangupTwiml("I couldn’t sign you in. Please check the link or create a workspace.");
    } finally {
      client.release();
    }
  }
}
