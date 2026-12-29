import { useState } from "react";
import {
  Activity,
  ArrowUpRight,
  BellRing,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleDot,
  Layers3,
  LogOut,
  Menu,
  Phone,
  Plus,
  Users,
  X,
} from "lucide-react";
import { api, problem, type Workspace, type Service } from "./api.ts";
import { Brand, Home, Privacy, Sample } from "./Home.tsx";
import { IncidentPage } from "./Incident.tsx";
import { OnCall, Services } from "./Settings.tsx";
import { useWorkspace, useDial } from "./shared-hooks/workspace.ts";

import { Back, Copy, Jump } from "./Controls.tsx";
export const sampleMembers = ["Sam", "Priya", "Leo"].map((name, i) => ({ name, id: String(i) }));
export const samples: Service[] = ["Checkout", "Search", "Email"].map((name, i) => ({
  name,
  id: String(i),
  health: "",
  runbook: [
    "Check the products table for a blocking job. Roll checkout back to version 2.14.1 and verify that orders go through.",
    "Check the search index and queue depth.",
    "Check the delivery queue and the last release.",
  ][i]!,
  releases: [],
  requests: [],
}));
const history = [
  ["Checkout is returning errors", "Rolled back to 2.14.1 by Priya", "Checkout", "4 min", "12 Dec"],
  ["Search results are slow", "Cleared before the first call", "Search", "1 min", "9 Dec"],
  ["Emails are going out late", "Leo cleared the delivery queue", "Email", "18 min", "6 Dec"],
];
export function App() {
  const { hash, data, error, show, setShow, menu, setMenu, section, id, inApp, reload } = useWorkspace();
  if (location.pathname === "/privacy") return <Privacy />;
  if (location.pathname === "/") return <Home data={data} />;
  if (!inApp)
    return (
      <div className="auth">
        <Brand />
        <h1>Page not found</h1>
        <Jump href="/">Go home</Jump>
      </div>
    );
  if (!data)
    return (
      <div className="auth">
        <Brand />
        {error ? (
          <>
            <p role="alert">{error}</p>
            <button onClick={reload}>Try again</button>
          </>
        ) : (
          <span role="status">Opening workspace…</span>
        )}
      </div>
    );
  const account = ["create", "join", "signin"].includes(section ?? "");
  if (account && data.phone) return <Account type={section!} invite={id} />;
  const team = data.team;
  const members = data.members ?? sampleMembers;
  const person = members.find((p) => p.id === data.order?.[0]) ?? members[0];
  const services = data.services ?? samples;
  const props = { data, reload };
  return (
    <div className="workspace">
      <aside className={show ? "open" : ""}>
        <div className="sidehead">
          <Brand />
          <button className="mobile" onClick={() => setShow(false)} aria-label="Close navigation">
            <X />
          </button>
        </div>
        <button className="switch" aria-expanded={menu} onClick={() => setMenu(!menu)}>
          <span className="monogram">{team?.name[0] ?? "S"}</span>
          <b>{team?.name ?? "Sample workspace"}</b>
          <ChevronDown />
        </button>
        {menu && (
          <div className="switcher">
            <a href="/app?sample=1">Sample workspace</a>
            {!team && data.member && <a href="/app">My workspace</a>}
            {data.teams?.map((t) => (
              <button
                key={t.id}
                onClick={async () => {
                  await api("workspace/switch", { team: t.id });
                  location.assign("/app");
                }}
              >
                {t.name}
              </button>
            ))}
            {data.phone && (
              <>
                <a href="/app#create">
                  <Plus />
                  Create a workspace
                </a>
                <a href="/app#signin">Sign in</a>
              </>
            )}
          </div>
        )}
        <nav>
          {(
            [
              ["incidents", "Incidents", Activity],
              ["services", "Services", Layers3],
              ["on-call", "On call", Users],
            ] as const
          ).map(([path, label, Icon]) => (
            <a
              key={String(path)}
              href={"#" + String(path)}
              className={(section === "services" || section === "on-call" ? section : "incidents") === path ? "active" : ""}
            >
              <Icon />
              {String(label)}
            </a>
          ))}
        </nav>
        <div className="sidefoot">
          {person && (
            <a href="#on-call">
              <span className="avatar">{person.name[0]}</span>
              <div>
                <small>On call now</small>
                <b>{person.name}</b>
              </div>
              <ChevronRight />
            </a>
          )}
          {!team ? (
            data.phone && (
              <a href="/app#create">
                <Plus />
                Create a workspace
              </a>
            )
          ) : (
            <button
              onClick={async () => {
                await api("workspace/logout", {});
                location.assign("/app");
              }}
            >
              <LogOut />
              Sign out
            </button>
          )}
          <a href="/privacy">
            Privacy <ArrowUpRight />
          </a>
        </div>
      </aside>
      <div className="workbody">
        <div className="crumb">
          <button className="mobile" onClick={() => setShow(true)} aria-label="Open navigation">
            <Menu />
          </button>
          <a href="#incidents">{team?.name ?? "Sample workspace"}</a>
          <ChevronRight />
          {section === "on-call" ? "On call" : section === "services" ? "Services" : "Incidents"}
          {!team && data.phone && <a href="/app#signin">Sign in</a>}
        </div>
        <main className="content">
          {error && (
            <p role="alert">
              {error} <button onClick={reload}>Retry</button>
            </p>
          )}
          {section === "services" ? (
            <Services {...props} services={services} id={id} />
          ) : section === "on-call" ? (
            <OnCall key={members.map((m) => m.id).join()} {...props} members={members} />
          ) : section === "sample" || account ? (
            <div className="narrow">
              <Back />
              <h1>{data.phone ? "Where should we call you?" : "Take a sample call"}</h1>
              <p>We’ll break checkout in the sample workspace and walk you through the fix.</p>
              <Sample phone={data.phone} compact />
            </div>
          ) : section === "archive" ? (
            <Archive index={Number(id)} />
          ) : section === "browser" || section === "incident" ? (
            <IncidentPage key={hash} {...props} initial={id} auto={section === "browser"} />
          ) : (
            <Incidents data={data} />
          )}
        </main>
      </div>
    </div>
  );
}

function Account({ type, invite }: { type: string; invite?: string }) {
  const [dial, set] = useState<{ code: string; id: string }>(),
    [error, fail] = useState(""),
    [busy, wait] = useState(false);
  useDial(dial, () => set(undefined), fail);
  return (
    <div className="auth">
      <Brand />
      <form
        className="stack"
        onSubmit={async (e) => {
          e.preventDefault();
          wait(true);
          fail("");
          try {
            set(await api("workspace/call", { purpose: type, invite, ...Object.fromEntries(new FormData(e.currentTarget)) }));
          } catch (e) {
            fail(problem(e));
          } finally {
            wait(false);
          }
        }}
      >
        <h1>{type === "create" ? "Create a workspace" : type === "join" ? "Join your team" : "Sign in"}</h1>
        {dial ? (
          <div className="confirm">
            When you answer, key in <b>{dial.code.split("").join(" ")}</b>
          </div>
        ) : (
          <>
            <p>
              We’ll call you with an AI voice to check your number.{" "}
              {type !== "signin" && "By joining you agree to on-call alerts. Calls are transcribed and saved with the incident."}
            </p>
            {type !== "signin" && (
              <label>
                Your name
                <input name="name" autoComplete="name" maxLength={60} required />
              </label>
            )}
            {type === "create" && (
              <label>
                Workspace name
                <input name="workspace" required maxLength={80} />
              </label>
            )}
            <label>
              Your phone number
              <input type="tel" placeholder="+1 415 555 0134" name="phone" required />
            </label>
            <button className="dark" disabled={busy}>
              <Phone />
              Call me to confirm
            </button>
          </>
        )}
        {error && <div role="alert">{error}</div>}
        <Back href="/app">Back to app</Back>
      </form>
    </div>
  );
}

function Incidents({ data }: { data: Workspace }) {
  const active = data.incidents.filter((i) => !i.resolvedAt && !i.superseded),
    done = data.incidents.filter((i) => i.resolvedAt || i.superseded);
  const team = data.team;
  const target = data.services?.[0];
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const page = async () => {
    if (!target) {
      location.hash = "services/new";
      return;
    }
    setBusy(true);
    try {
      const result = await api<{ incidentId: string }>("workspace/test", { service: target.id });
      location.hash = "incident/" + result.incidentId;
    } catch (e) {
      setError(problem(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className="pagehead">
        <h1>Incidents</h1>
        {team ? (
          <button className="dark" onClick={page} disabled={busy}>
            {target ? <BellRing /> : <Plus />}
            {target ? "Send a test page" : "Add a service"}
          </button>
        ) : (
          <a className="btn dark" href={data.phone ? "#sample" : "/app?sample=1#browser"}>
            <BellRing />
            {data.phone ? "Send me a sample page" : "Talk in the browser"}
          </a>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="group">
        Open <span>{active.length}</span>
      </div>
      {active.map((i) => (
        <a className="incidentrow activeRow" key={i.id} href={"#incident/" + i.id}>
          <CircleDot />
          <div>
            <strong>{team ? i.title : i.resolvedAt ? "Checkout returned errors" : "Checkout is returning errors"}</strong>
            <small>
              {team ? i.service : "Checkout"} · Opened at {i.openedAt.slice(11, 16) + " UTC"}
            </small>
          </div>
          <ChevronRight />
        </a>
      ))}
      {!active.length && (
        <p className="empty">
          {team && !done.length ? "No incidents yet. Send a test page to hear what your team will hear." : "Nothing’s broken right now."}
        </p>
      )}
      {(done.length > 0 || !team) && <div className="group">Finished</div>}
      {done.map((i) => (
        <a className="incidentrow" key={i.id} href={"#incident/" + i.id}>
          <CircleCheck />
          <div>
            <strong>{team ? i.title : i.resolvedAt ? "Checkout returned errors" : "Checkout is returning errors"}</strong>
            <small>{!i.resolvedAt ? "Call ended" : team ? "Resolved" : "Recovered"}</small>
          </div>
          <time>{new Date(i.openedAt).toLocaleDateString()}</time>
          <ChevronRight />
        </a>
      ))}
      {!team &&
        history.map(([title, summary, service, duration, date], i) => (
          <a key={title} className="incidentrow" href={"#archive/" + i}>
            <CircleCheck />
            <div>
              <strong>{title}</strong>
              <small>{summary}</small>
            </div>
            <span>{service}</span>
            <span>{duration}</span>
            <time>{date}</time>
            <ChevronRight />
          </a>
        ))}
    </>
  );
}
function Archive({ index }: { index: number }) {
  const [title, summary, service, duration, date] = history[index] ?? history[0]!;
  const text = title + ". " + summary + ". Back in " + duration + ".";
  return (
    <>
      <Back />
      <h1>{title}</h1>
      <p className="good">
        <CircleCheck />
        Recovered in {duration}
      </p>
      <h3>Summary</h3>
      <p>{text}</p>
      <Copy value={text}>Copy summary</Copy>
      <h3>Timeline</h3>
      <p>
        {date} · {service} alert received
      </p>
      <p>{summary}</p>
      {index === 0 && (
        <>
          <p>Three checks passed. All 330 orders went through.</p>
          <h3>Transcript</h3>
          <p>Priya — Roll it back.</p>
          <p>PageOut — Key in • • • •, then pound.</p>
          <p>PageOut — Checkout is back.</p>
        </>
      )}
    </>
  );
}
