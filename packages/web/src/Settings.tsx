import { useState, type FormEvent } from "react";
import { ArrowDown, ArrowUp, BellRing, ChevronRight, Clock, Contact, Layers3, Plus, UserPlus } from "lucide-react";
import { Back, Copy, Jump, type PageProps, type Roster } from "./Controls.tsx";
import { api, problem, type Service } from "./api.ts";

type ServiceProps = PageProps & { services: Service[]; id?: string };
type IssuedToken = { id: string; value: string };

export function Services(props: ServiceProps) {
  const { data, services, id } = props;
  const team = data.team;
  const [issued, setIssued] = useState<IssuedToken>();
  if (issued && id !== issued.id && id !== "new") setIssued(undefined);
  if (!id)
    return (
      <>
        <div className="pagehead">
          <h1>Services</h1>
          {(team || data.phone) && (
            <a className="btn dark" href={team ? "#services/new" : "#create"}>
              <Plus />
              Add a service
            </a>
          )}
        </div>
        {!services.length && <p>Add the service you’d least like to be woken up for.</p>}
        {services.map((s) => {
          const incident = data.incidents.find((i) => i.serviceId === s.id || (!team && s.id === "0"));
          return (
            <a className="incidentrow" href={"#services/" + s.id} key={s.id}>
              <Layers3 />
              <div>
                <strong>{s.name}</strong>
                <small>{team ? (s.received ? "Alerts connected" : "Waiting for first alert") : s.runbook}</small>
              </div>
              <span>{incident && !incident.resolvedAt ? "Open incident" : team ? (incident ? "Resolved" : "No incidents") : "Healthy"}</span>
              <ChevronRight />
            </a>
          );
        })}
      </>
    );
  return <ServicePage key={id} {...props} id={id} token={issued?.id === id ? issued.value : undefined} onIssue={setIssued} />;
}

function ServicePage({
  data,
  reload,
  services,
  id,
  token,
  onIssue,
}: ServiceProps & { id: string; token?: string; onIssue: (issued: IssuedToken) => void }) {
  const service = services.find((s) => s.id === id);
  const team = data.team;
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [edit, setEdit] = useState(false);
  const [request, open] = useState<{ kind: string; id?: string }>();
  const saved = service?.requests.find((r) => r.id === request?.id);
  const base = location.origin + "/api/hooks/" + id;
  const action = async (path: string, body: object, done?: (r: { id?: string; incidentId?: string; token?: string }) => void) => {
    setError("");
    setBusy(true);
    try {
      const r = await api<{ id?: string; incidentId?: string; token?: string }>("workspace/" + path, { ...body, service: id });
      if (r.token) onIssue({ id: r.id ?? id, value: r.token });
      done?.(r);
      reload();
    } catch (e) {
      setError(problem(e));
    } finally {
      setBusy(false);
    }
  };
  const post = (path: string, done?: Parameters<typeof action>[2]) => (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void action(path, Object.fromEntries(new FormData(e.currentTarget)), done);
  };
  const errorLine = error && <p role="alert">{error}</p>;
  if (!team && !service)
    return data.phone ? <Jump href="#create">Create a workspace</Jump> : <Jump href="/app?sample=1#browser">Try a browser call</Jump>;
  if (id === "new" || edit)
    return (
      <div className="narrow">
        <Back href="#services">Services</Back>
        <form
          className="stack"
          onSubmit={post("services", (r) => {
            location.hash = "services/" + r.id;
            setEdit(false);
          })}
        >
          <h1>{edit ? "Edit service" : "Add a service"}</h1>
          {service && <input type="hidden" name="id" value={service.id} />}
          <label>
            What’s it called?
            <input name="name" required maxLength={64} placeholder="Dispatch" defaultValue={service?.name} />
          </label>
          <label>
            Runbook
            <textarea name="runbook" rows={6} maxLength={8000} placeholder="What should PageOut know at 3 AM?" defaultValue={service?.runbook} />
          </label>
          <label>
            Health check
            <input type="url" name="health" required placeholder="https://service.example/health" defaultValue={service?.health} />
            <small>Use a public HTTPS address that returns a successful response when healthy.</small>
          </label>
          {errorLine}
          <button className="dark" disabled={busy}>
            Save service
          </button>
        </form>
      </div>
    );
  if (!service) return <p>Loading service…</p>;
  if (!team)
    return (
      <>
        <Back href="#services">Services</Back>
        <h1>{service.name}</h1>
        <h3>Runbook</h3>
        <p>{service.runbook}</p>
        {id === "0" && <Jump href="#sample">Try a checkout call</Jump>}
      </>
    );
  const label = request?.kind === "fix" ? "fix" : "check";
  if (request)
    return (
      <div className="narrow">
        <button onClick={() => open(undefined)}>Back to {service.name}</button>
        <form className="stack" onSubmit={post("requests", () => open(undefined))}>
          <h1>
            {saved ? "Replace" : "Add a"} {label}
          </h1>
          <input type="hidden" name="kind" value={label} />
          {saved && <input type="hidden" name="replace" value={saved.id} />}
          <label>
            What should PageOut call it?
            <input
              name="name"
              placeholder={label === "fix" ? "Restart worker" : "Inspect queue"}
              required
              maxLength={64}
              defaultValue={saved?.name}
            />
          </label>
          <label>
            What will it do?
            <input
              name="description"
              placeholder="One sentence, read out on the call"
              required
              maxLength={250}
              defaultValue={saved?.description}
            />
          </label>
          <label>
            HTTPS address ({label === "fix" ? "POST" : "GET"})
            <input name="url" type="url" required placeholder="https://service.example/action" defaultValue={saved?.url} />
          </label>
          {label === "fix" && (
            <label>
              JSON body
              <textarea rows={3} name="payload" defaultValue="{}" />
              <small>For a GitHub Actions workflow, use its dispatches address and provide the branch in the ref field.</small>
            </label>
          )}
          <label>
            Bearer key
            <input name="key" type="password" autoComplete="new-password" required={saved?.hasKey} />
            <small>Keys and request bodies are encrypted. Enter them again when replacing a request.</small>
          </label>
          {errorLine}
          <button className="dark" disabled={busy}>
            Save {label}
          </button>
        </form>
      </div>
    );
  return (
    <>
      <Back href="#services">Services</Back>
      <div className="pagehead">
        <h1>{service.name}</h1>
        <button data-testid="edit-service" onClick={() => setEdit(true)}>
          Edit service
        </button>
        <button className="dark" disabled={busy} onClick={() => action("test", {}, (r) => (location.hash = "incident/" + r.incidentId))}>
          <BellRing />
          Send a test page
        </button>
      </div>
      {errorLine}
      <div className="group">Send alerts here</div>
      <p>Add this address and a Bearer token to Alertmanager or Grafana.</p>
      <code>{base}/alerts</code>
      <div className="row">
        <Copy value={base + "/alerts"}>Copy address</Copy>
        {token ? (
          <Copy value={token} testId="copy-token">
            Copy token
          </Copy>
        ) : (
          <button onClick={() => action("token", {})} disabled={busy}>
            Replace token
          </button>
        )}
        <small>{service.received ? "Alerts connected" : "Waiting for the first alert…"}</small>
      </div>
      <small>{token ? "Copy the token before leaving this page." : "Replacing the token disconnects the previous one."}</small>
      <div className="group">Runbook</div>
      <p className="notes">{service.runbook || "No runbook yet."}</p>
      <small>Health check · {service.health}</small>
      <div className="group">
        Release log{" "}
        <Copy
          value={`curl -fsS -X POST '${base}/releases' -H "Authorization: Bearer $PAGEOUT_TOKEN" -H "Content-Type: application/json" -d '{"version":"1.0.0"}'`}
        >
          Copy command
        </Copy>
      </div>
      <form className="row" onSubmit={post("releases")}>
        <input name="version" placeholder="Release version" required maxLength={100} />
        <button disabled={busy}>Log release</button>
      </form>
      {service.releases.map((r, i) => (
        <div className="event" key={i}>
          <time>{new Date(r.at).toLocaleString()}</time>
          {r.version}
        </div>
      ))}
      {["check", "fix"].map((kind) => (
        <div key={kind}>
          <div className="group">
            {kind === "fix" ? "Fixes" : "Checks"}
            <button data-testid={"add-" + kind} onClick={() => open({ kind })}>
              <Plus />
              Add a {kind}
            </button>
          </div>
          <p>
            {kind === "fix"
              ? "A fix changes your service and needs a keypad code every time."
              : "Checks are read-only. Say the name on the call to run one."}
          </p>
          {service.requests
            .filter((r) => r.kind === kind)
            .map((r) => (
              <div className="requestrow" key={r.id}>
                <button className="incidentrow" onClick={() => open(r)}>
                  <div>
                    <strong>{r.name}</strong>
                    <small>{r.description}</small>
                  </div>
                  Replace <ChevronRight />
                </button>
                <button
                  className="remove"
                  aria-label={"Remove " + r.name}
                  disabled={busy}
                  onClick={() => {
                    if (confirm("Remove " + r.name + " from " + service.name + "?")) void action("remove", { kind: "request", id: r.id });
                  }}
                >
                  Remove
                </button>
              </div>
            ))}
        </div>
      ))}
      <div className="group">Remove service</div>
      <p>Stops new alerts and closes open incidents. Previous records stay in your workspace.</p>
      <button
        className="remove"
        disabled={busy}
        onClick={() => {
          if (confirm("Remove " + service.name + " and all its checks and fixes?"))
            void action("remove", { kind: "service", id }, () => {
              location.hash = "services";
            });
        }}
      >
        Remove service
      </button>
    </>
  );
}
const dateValue = (at: string) => {
  if (!at) return "";
  const d = new Date(at);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
export function OnCall({ data, members, reload }: PageProps & { members: Roster }) {
  const team = data.team;
  const [order, setOrder] = useState(members),
    [invite, setInvite] = useState(""),
    [error, fail] = useState(""),
    [saved, save] = useState(false);
  const person = members.find((p) => p.id === data.order?.[0]) ?? members[0];
  function move(from: number, to: number) {
    const rows = order.slice();
    rows.splice(to, 0, rows.splice(from, 1)[0]!);
    setOrder(rows);
    save(false);
  }
  return (
    <>
      <div className="pagehead">
        <h1>On call</h1>
        {team ? (
          <button
            className="dark"
            onClick={async () => {
              try {
                const result = await api<{ invite: string }>("workspace/invite", {});
                setInvite(location.origin + "/app#join/" + result.invite);
              } catch (e) {
                fail(problem(e));
              }
            }}
          >
            <UserPlus />
            Add someone
          </button>
        ) : data.phone ? (
          <Jump href="#create">Create a workspace</Jump>
        ) : (
          <Jump href="/app?sample=1#browser">Try a browser call</Jump>
        )}
      </div>
      {invite && (
        <div className="notice">
          Send this link to one teammate. It expires tomorrow. <Copy value={invite}>Copy link</Copy>
        </div>
      )}
      {person && (
        <div className="duty">
          <span className="avatar">{person.name[0]}</span>
          <div>
            <b>{person.name} is on call now</b>
            <small>{team?.rotation ? "Weekly rotation" : team ? "Fixed call order" : "Rotates every Monday at 09:00"}</small>
          </div>
          <Clock />
        </div>
      )}
      <form
        className="schedule"
        onChange={() => save(false)}
        onSubmit={async (e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          const iso = (k: string) => (f.get(k) ? new Date(String(f.get(k))).toISOString() : null);
          try {
            await api("workspace/schedule", {
              order: order.map((m) => m.id),
              ring: Number(f.get("ring")),
              rotation: iso("rotation"),
              cover: f.get("cover"),
              until: iso("until"),
            });
            reload();
            save(true);
            fail("");
          } catch (e) {
            fail(problem(e));
          }
        }}
      >
        <div className="group">Call order</div>
        {order.map((m, i) => (
          <div className="person" key={m.id}>
            <span>{i + 1}</span>
            <i className="avatar">{m.name[0]}</i>
            <b>{m.name}</b>
            {team ? (
              <>
                {data.memberId !== m.id && (
                  <button
                    className="remove"
                    type="button"
                    aria-label={"Remove " + m.name}
                    onClick={async () => {
                      if (!confirm("Remove " + m.name + " from the workspace and call order? Unused invites will expire.")) return;
                      try {
                        await api("workspace/remove", { kind: "member", id: m.id });
                        setInvite("");
                        reload();
                      } catch (e) {
                        fail(problem(e));
                      }
                    }}
                  >
                    Remove
                  </button>
                )}
                <button type="button" aria-label="Move up" onClick={() => move(i, i - 1)} disabled={!i}>
                  <ArrowUp />
                </button>
                <button type="button" aria-label="Move down" onClick={() => move(i, i + 1)} disabled={i === order.length - 1}>
                  <ArrowDown />
                </button>
              </>
            ) : (
              <small>{i === 0 ? "On call" : i === 1 ? "Next" : "Backup"}</small>
            )}
          </div>
        ))}
        {team ? (
          <>
            <div className="group">Schedule</div>
            <div className="formgrid">
              <label>
                Ring each phone for (seconds)
                <input name="ring" type="number" min={10} max={60} defaultValue={team.ring} required />
              </label>
              <label>
                First weekly rotation (local time)
                <input type="datetime-local" name="rotation" defaultValue={dateValue(team.rotation)} />
              </label>
              <label>
                Cover for the first person
                <select name="cover" defaultValue={team.cover ?? ""}>
                  <option value="">No cover</option>
                  {members.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Cover until
                <input type="datetime-local" name="until" defaultValue={dateValue(team.cover_until)} />
              </label>
            </div>
            <button className="dark">Save schedule</button>
            {saved && <small role="status">Saved</small>}
          </>
        ) : (
          <div className="event">
            <Clock />
            Ring each person for 30 seconds
          </div>
        )}
        {error && <p role="alert">{error}</p>}
      </form>
      {data.phone && (
        <>
          <h3>Make sure it wakes you</h3>
          <p>On iPhone, save PageOut, edit the contact and turn on Emergency Bypass under Ringtone.</p>
          <a className="btn dark" href="/api/contact.vcf">
            <Contact />
            Save contact
          </a>
        </>
      )}
    </>
  );
}
