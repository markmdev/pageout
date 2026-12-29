import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { HttpError, readBody, readJson, sendJson } from "../shared/http.ts";
import { field, privateText, type Services, type Service } from "./services.ts";
import { normalizePhone, type Phones } from "./phones.ts";
import { parseAlert } from "./alerts.ts";

export class Workspace {
  services: Services;
  phones: Phones;
  constructor(services: Services, phones: Phones) {
    this.services = services;
    this.phones = phones;
  }
  async route(req: IncomingMessage, res: ServerResponse, url: URL, owner: string, sample: () => Promise<{ incidentId: string }>) {
    const path = url.pathname.slice("/api/workspace".length);
    const { db, vault, ledger } = this.services;
    const post = req.method === "POST";
    const ok = (data: unknown = {}) => sendJson(res, 200, data);
    const hooks = /^\/api\/hooks\/([a-f0-9-]{36})\/(alerts|releases)$/.exec(url.pathname);
    if (post && hooks) {
      const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
      if (!token || !(await db.query("SELECT FROM pageout.services WHERE id=$1 AND digest=$2", [hooks[1], vault.digest(token)])).rowCount)
        throw new HttpError(401, "invalid_token");
      const service = await this.services.get(hooks[1]!);
      if (hooks[2] === "releases") {
        await this.services.release(service.id, (await readJson<{ version: string }>(req)).version);
        return ok();
      }
      const raw = await readBody(req);
      let alerts;
      try {
        alerts = parseAlert(raw).alerts;
      } catch {
        throw new HttpError(400, "invalid_alert");
      }
      await db.query("UPDATE pageout.services SET received=now() WHERE id=$1", [service.id]);
      const results = [];
      for (const alert of alerts)
        results.push(
          await this.receive(
            service,
            alert.fingerprint,
            alert.annotations.summary || alert.labels.alertname!,
            alert.labels.severity,
            alert.annotations.description,
          ),
        );
      return sendJson(res, results.some((i) => i.created) ? 201 : 200, { incidents: results });
    }
    const input = post ? await readJson<Record<string, unknown>>(req) : {};
    if (post && path === "/sample") return ok(await sample());
    if (post && path === "/call") {
      if (!this.phones.number) throw new HttpError(503, "phone_unavailable");
      normalizePhone(input.phone);
      const forwarded = req.headers["x-forwarded-for"]?.toString().split(",").at(-1)?.trim();
      const visitor = (req.headers["x-forwarded-proto"] === "https" ? forwarded : null) || req.socket.remoteAddress || owner;
      const incident = input.purpose === "sample" ? (await sample()).incidentId : undefined;
      return ok(await this.phones.start(owner, visitor, input, incident));
    }
    if (!post && path === "/call") {
      const row = (await db.query("SELECT state,incident FROM pageout.dials WHERE id=$1 AND owner=$2", [url.searchParams.get("id"), owner]))
        .rows[0];
      if (!row) throw new HttpError(404, "call_missing");
      return ok(row);
    }
    if (post && path === "/logout") {
      await db.query("DELETE FROM pageout.sessions WHERE owner=$1", [owner]);
      res.setHeader("set-cookie", "pageout_caller=; Path=/api; HttpOnly; SameSite=Strict; Max-Age=0");
      return ok();
    }
    const me = (
      await db.query(
        "SELECT m.id,m.team,m.name,m.contact FROM pageout.members m JOIN pageout.sessions a ON a.member=m.id WHERE a.owner=$1 AND expires>now()",
        [owner],
      )
    ).rows[0];
    if (!post && path === "") {
      const common = { phone: this.phones.number, local: this.phones.config.transport.kind === "local" };
      const incidents = await ledger.visibleIncidents(owner);
      if (!me || url.searchParams.has("sample"))
        return ok({
          ...common,
          member: me?.name,
          incidents: incidents.filter((i) => i.source === "public" && i.service === "checkout-service" && !i.superseded).slice(0, 1),
        });
      const { team, members, order } = await this.phones.roster(me.team);
      const teams = (
        await db.query("SELECT t.id,t.name FROM pageout.teams t JOIN pageout.members m ON m.team=t.id WHERE m.contact=$1", [me.contact])
      ).rows;
      return ok({
        ...common,
        teams,
        team,
        member: me.name,
        members: members.map(({ id, name }) => ({ id, name })),
        order: order.map((m) => m.id),
        services: await this.services.list(me.team),
        incidents: incidents.filter((i) => i.source === "team"),
      });
    }
    if (!me) throw new HttpError(401, "signin_required");
    if (post && path === "/switch") {
      const row = await db.query(
        "UPDATE pageout.sessions SET member=m.id FROM pageout.members m WHERE owner=$1 AND m.contact=$2 AND m.team=$3",
        [owner, me.contact, input.team],
      );
      if (!row.rowCount) throw new HttpError(403, "not_member");
      return ok();
    }
    if (post && path === "/invite") {
      const invite = randomBytes(32).toString("base64url");
      await db.query("INSERT INTO pageout.invites VALUES ($1,$2,now()+interval '1 day')", [vault.digest(invite), me.team]);
      return ok({ invite });
    }
    if (post && path === "/schedule") {
      const { members } = await this.phones.roster(me.team);
      const order = input.order;
      if (!Array.isArray(order) || order.length !== members.length || !members.every((m) => order.includes(m.id)))
        throw new HttpError(400, "invalid_order");
      const ring = Number(input.ring);
      if (!Number.isInteger(ring) || ring < 10 || ring > 60) throw new HttpError(400, "invalid_ring");
      if (input.cover && (!order.includes(input.cover) || !(Date.parse(String(input.until)) > Date.now())))
        throw new HttpError(400, "invalid_cover");
      if (input.rotation && !Number.isFinite(Date.parse(String(input.rotation)))) throw new HttpError(400, "invalid_rotation");
      await db.query(
        `WITH changed AS (UPDATE pageout.members SET position=array_position($2::uuid[],id) WHERE team=$1)
        UPDATE pageout.teams SET ring=$3,rotation=$4,cover=$5,cover_until=$6 WHERE id=$1`,
        [me.team, order, ring, input.rotation || null, input.cover || null, input.cover ? input.until : null],
      );
      return ok();
    }
    if (post && path === "/services") return ok(await this.services.save(me.team, input));
    if (post && path === "/callback") {
      const incident = (await ledger.visibleIncidents(owner, field(input.id, 60)))[0];
      if (!incident?.serviceId) throw new HttpError(404, "incident_missing");
      return ok({ called: await this.phones.page(incident.id, undefined, me.id) });
    }
    if (post && ["/requests", "/test", "/releases", "/token"].includes(path)) {
      const service = await this.services.get(field(input.service, 36), me.team);
      if (path === "/requests") return ok(await this.services.saveRequest(service, input));
      if (path === "/test") return ok(await this.receive(service, randomUUID(), service.name + " needs attention"));
      if (path === "/releases") {
        await this.services.release(service.id, input.version);
        return ok();
      }
      const token = randomBytes(32).toString("base64url");
      await db.query("UPDATE pageout.services SET digest=$1 WHERE id=$2", [vault.digest(token), service.id]);
      return ok({ token });
    }
    throw new HttpError(404, "not_found");
  }

  private async receive(service: Service, fingerprint: string, title: string, severity = "critical", description = "") {
    const { ledger } = this.services;
    const { incident, created } = await ledger.openIncident({
      serviceId: service.id,
      service: service.name,
      title: privateText(title).slice(0, 250),
      severity,
      suspectRelease: service.releases[0]?.version ?? null,
      fingerprint: service.id + ":" + field(fingerprint, 256),
    });
    if (created) {
      await ledger.record(incident.id, "alert_ingested", "PageOut", incident.title, {
        description: privateText(description).slice(0, 1000),
        release: service.releases[0],
      });
      await Promise.all([this.services.health(incident.id, service), this.phones.page(incident.id)]);
    }
    return { incidentId: incident.id, created };
  }
}
