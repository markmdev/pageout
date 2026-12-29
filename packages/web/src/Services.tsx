import { useState, type FormEvent } from "react";
import {
  Activity,
  BellRing,
  BookOpen,
  ChevronRight,
  GitBranch,
  KeyRound,
  Layers3,
  Mail,
  PenLine,
  Plus,
  Search,
  ShoppingCart,
  Trash2,
  Wrench,
} from "lucide-react";
import { api, type Service } from "./api";
import { Back, Confirm, Copy, Field, Jump, Loading, Notice, Panel, Title, useAction, type PageProps } from "./Controls";
import { Button } from "./components/ui/button";
import { Input } from "./components/ui/input";
import { cn } from "./components/ui/utils";
import { browserHref } from "./Dial";

type Props = PageProps & { services: Service[]; id?: string };
type Issued = { id: string; value: string };
type Request = Service["requests"][number];
const area =
  "min-w-0 resize-y rounded-lg border border-input p-3 text-base font-normal shadow-xs focus-visible:ring-2 focus-visible:ring-ring/40 sm:text-sm";
const group = "flex flex-wrap items-center justify-between gap-3";
const heading = "flex items-center gap-2 text-base font-semibold tracking-tight";
const hint = "mt-1 text-[13px] leading-5 text-muted-foreground";
const icons = [ShoppingCart, Search, Mail];

export function Services(props: Props) {
  const { data, services, id } = props;
  const [issued, setIssued] = useState<Issued>();
  if (issued && issued.id !== id && id !== "new") setIssued(undefined);
  if (id) return <ServicePage key={id} {...props} id={id} token={issued?.id === id ? issued.value : undefined} onIssue={setIssued} />;
  return (
    <>
      <Title
        description="Manage the alerts, runbooks and fixes PageOut uses on calls."
        actions={
          (data.team || data.phone) && (
            <Button asChild>
              <a href={data.team ? "#services/new" : "#create"}>
                <Plus />
                Add a service
              </a>
            </Button>
          )
        }
      >
        Services
      </Title>
      <div className="divide-y overflow-hidden rounded-xl border shadow-panel">
        {!services.length && <p className="p-10 text-center text-muted-foreground">Add the service you’d least like to be woken up for.</p>}
        {services.map((s, i) => {
          const open = data.incidents.some(
            (incident) => !incident.resolvedAt && !incident.superseded && (data.team ? incident.serviceId === s.id : s.id === "0"),
          );
          const Icon = data.team ? Layers3 : icons[i]!;
          return (
            <a
              key={s.id}
              href={"#services/" + s.id}
              className="group flex items-center gap-4 px-4 py-5 transition-colors hover:bg-muted/70 sm:px-6 sm:py-6"
            >
              <span
                className={cn(
                  "grid size-10 shrink-0 place-items-center rounded-xl bg-accent text-primary",
                  !data.team && i === 1 && "bg-sky-50 text-sky-700",
                  !data.team && i === 2 && "bg-orange-50 text-orange-700",
                )}
              >
                <Icon className="size-5" />
              </span>
              <div className="min-w-0 flex-1">
                <strong className="font-semibold group-hover:text-primary">{s.name}</strong>
                <p className={cn(hint, "line-clamp-2 max-w-[590px]")}>
                  {data.team ? (s.received ? "Alerts connected" : "Waiting for first alert") : s.runbook}
                </p>
              </div>
              <span
                className={cn(
                  "hidden items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-xs font-medium text-muted-foreground sm:inline-flex",
                  open && "flex bg-rose-50 text-rose-700",
                )}
              >
                <span className="size-1.5 rounded-full bg-current" />
                {open ? "Open incident" : "No open incidents"}
              </span>
              <ChevronRight className="text-muted-foreground" />
            </a>
          );
        })}
      </div>
    </>
  );
}
function ServicePage({
  data,
  reload,
  id,
  services,
  token,
  onIssue,
}: Props & { id: string; token?: string; onIssue: (issued: Issued) => void }) {
  const service = services.find((s) => s.id === id);
  const [edit, setEdit] = useState(false);
  const [request, open] = useState<{ kind: string; saved?: Request }>();
  const { run, busy, error } = useAction();
  const base = location.origin + "/api/hooks/" + id;
  type Result = { id: string; token?: string; incidentId?: string };
  const action = (path: string, body: object, done?: (result: Result) => void) =>
    run(async () => {
      const r = await api<Result>("workspace/" + path, { ...body, service: id });
      if (r.token) onIssue({ id: r.id ?? id, value: r.token });
      done?.(r);
      reload();
    });
  const submit = (path: string, done?: (result: Result) => void) => (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void action(path, Object.fromEntries(new FormData(e.currentTarget)), done);
  };
  const back = <Back href="#services">Services</Back>;
  if (data.team && (id === "new" || (edit && service)))
    return (
      <div className="mx-auto max-w-[620px]">
        {back}
        <Title>{edit ? "Edit service" : "Add a service"}</Title>
        <Panel>
          <form
            className="grid gap-5"
            onSubmit={submit("services", (r) => {
              location.hash = "services/" + r.id;
              setEdit(false);
            })}
          >
            {service && <input type="hidden" name="id" value={service.id} />}
            <Field label="Service name" hint="Use the name your team says out loud.">
              <Input name="name" required maxLength={64} placeholder="Dispatch" defaultValue={service?.name} />
            </Field>
            <Field label="Runbook">
              <textarea
                name="runbook"
                className={area}
                rows={6}
                maxLength={8000}
                placeholder="What should PageOut know at 3 AM?"
                defaultValue={service?.runbook}
              />
            </Field>
            <Field label="Health check" hint="Use a public HTTPS address that returns a successful response when healthy.">
              <Input type="url" name="health" required placeholder="https://service.example/health" defaultValue={service?.health} />
            </Field>
            <Notice>{error}</Notice>
            <div className="flex items-center justify-end gap-2">
              <Button disabled={busy} type="submit" data-testid="save-service">
                Save service
              </Button>
            </div>
          </form>
        </Panel>
      </div>
    );
  if (!service)
    return (
      <>
        {back}
        {token ? <Loading>Opening service…</Loading> : <Notice>Service unavailable</Notice>}
      </>
    );
  if (!data.team)
    return (
      <>
        {back}
        <Title>{service.name}</Title>
        <Panel>
          <h2 className={heading}>
            <BookOpen />
            Runbook
          </h2>
          <p className="my-4 leading-relaxed text-muted-foreground">{service.runbook}</p>
          {id === "0" && <Jump href={data.phone ? "#sample" : browserHref}>Try a checkout call</Jump>}
        </Panel>
      </>
    );
  if (request) {
    const { kind, saved } = request;
    return (
      <div className="mx-auto max-w-[620px]">
        <button type="button" className="mb-5 text-[13px] text-muted-foreground hover:text-primary" onClick={() => open(undefined)}>
          Back to {service.name}
        </button>
        <Title>
          {saved ? "Replace" : "Add a"} {kind}
        </Title>
        <Panel>
          <form className="grid gap-5" onSubmit={submit("requests", () => open(undefined))}>
            <input type="hidden" name="kind" value={kind} />
            {saved && <input type="hidden" name="replace" value={saved.id} />}
            <Field label="Name">
              <Input
                name="name"
                placeholder={kind === "fix" ? "Restart worker" : "Inspect queue"}
                required
                maxLength={64}
                defaultValue={saved?.name}
              />
            </Field>
            <Field label="What will it do?">
              <Input
                name="description"
                placeholder="One sentence, read out on the call"
                required
                maxLength={250}
                defaultValue={saved?.description}
              />
            </Field>
            <Field label={"HTTPS address (" + (kind === "fix" ? "POST" : "GET") + ")"}>
              <Input name="url" type="url" required placeholder="https://service.example/action" defaultValue={saved?.url} />
            </Field>
            {kind === "fix" && (
              <Field
                label="JSON body"
                hint="For a GitHub Actions workflow, use its dispatches address and provide the branch in the ref field."
              >
                <textarea className={cn(area, "font-mono")} rows={3} name="payload" required defaultValue={saved ? "" : "{}"} />
              </Field>
            )}
            <Field label="Bearer key" hint="Keys and request bodies are encrypted. Enter them again when replacing a request.">
              <Input name="key" type="password" autoComplete="new-password" required={saved?.hasKey} />
            </Field>
            <Notice>{error}</Notice>
            <Button data-testid="save-request" disabled={busy}>
              Save {kind}
            </Button>
          </form>
        </Panel>
      </div>
    );
  }
  return (
    <>
      {back}
      <Title
        actions={
          <>
            <Button variant="outline" data-testid="edit-service" onClick={() => setEdit(true)}>
              <PenLine />
              Edit service
            </Button>
            <Button disabled={busy} onClick={() => action("test", {}, (r) => (location.hash = "incident/" + r.incidentId))}>
              <BellRing />
              Send a test page
            </Button>
          </>
        }
      >
        {service.name}
      </Title>
      <div className="grid gap-5">
        <Notice className="sticky top-16 z-10 shadow-sm">{error}</Notice>
        <Panel>
          <div className={group}>
            <h2 className={heading}>
              <BellRing />
              Alert destination
            </h2>
            <span className={hint}>{service.received ? "Alerts connected" : "Waiting for the first alert"}</span>
          </div>
          <p className={hint}>Add this address and a Bearer token to Alertmanager or Grafana.</p>
          <code className="my-4 block rounded-lg bg-muted p-3 text-[13px]">{base}/alerts</code>
          <div className="flex flex-wrap items-center gap-2">
            <Copy value={base + "/alerts"}>Copy address</Copy>
            {token ? (
              <>
                <Copy value={token} testId="copy-token">
                  Copy token
                </Copy>
                <span className={hint}>Copy the token before leaving this page.</span>
              </>
            ) : (
              <Confirm
                title="Replace token?"
                body="The current token will stop working. Update your alert and release integrations with the new token."
                action="Replace token"
                onConfirm={() => action("token", {})}
              >
                <Button size="sm" variant="outline" disabled={busy}>
                  <KeyRound />
                  Replace token
                </Button>
              </Confirm>
            )}
          </div>
        </Panel>
        <div className="grid gap-5 xl:grid-cols-2">
          <Panel>
            <h2 className={heading}>
              <BookOpen />
              Runbook
            </h2>
            <p className="my-4 whitespace-pre-line leading-relaxed">{service.runbook || "No runbook yet."}</p>
            <p className={hint}>Health check</p>
            <p className="mt-1 font-mono text-xs">{service.health}</p>
          </Panel>
          <Panel>
            <div className={group}>
              <h2 className={heading}>
                <GitBranch />
                Release log
              </h2>
              <Copy
                value={`curl -fsS -X POST '${base}/releases' -H "Authorization: Bearer $PAGEOUT_TOKEN" -H "Content-Type: application/json" -d '{"version":"1.0.0"}'`}
              >
                Copy command
              </Copy>
            </div>
            <form
              className="mt-4 flex gap-2"
              onSubmit={(e) => {
                const form = e.currentTarget;
                submit("releases", () => form.reset())(e);
              }}
            >
              <Input name="version" aria-label="Release version" placeholder="Version" required maxLength={100} />
              <Button variant="outline" disabled={busy}>
                Log release
              </Button>
            </form>
            {service.releases.map((r, i) => (
              <div key={i} className={cn(group, "mt-4 border-t pt-3")}>
                <strong className="font-mono text-xs">{r.version}</strong>
                <time className="text-xs text-muted-foreground">{new Date(r.at).toLocaleString()}</time>
              </div>
            ))}
          </Panel>
          {["check", "fix"].map((kind) => (
            <Panel key={kind}>
              <div className={group}>
                <h2 className={heading}>
                  {kind === "fix" ? (
                    <>
                      <Wrench />
                      Fixes
                    </>
                  ) : (
                    <>
                      <Activity />
                      Checks
                    </>
                  )}
                </h2>
                <Button size="sm" variant="outline" data-testid={"add-" + kind} onClick={() => open({ kind })}>
                  <Plus />
                  Add a {kind}
                </Button>
              </div>
              <p className={hint}>
                {kind === "fix"
                  ? "A fix changes your service and needs a keypad code every time."
                  : "Checks are read-only. Say the name on the call to run one."}
              </p>
              {service.requests
                .filter((r) => r.kind === kind)
                .map((r) => (
                  <div key={r.id} className="mt-4 flex items-center gap-2 border-t pt-4">
                    <button
                      className="min-w-0 grow text-left hover:text-primary"
                      data-testid={"replace-" + kind}
                      onClick={() => open({ kind, saved: r })}
                    >
                      <strong className="font-medium">{r.name}</strong>
                      <p className={hint}>{r.description}</p>
                      <span className="mt-2 block text-xs text-primary">Replace</span>
                    </button>
                    <Confirm
                      title={"Remove " + r.name + "?"}
                      body={"This removes the " + kind + " from " + service.name + "."}
                      action="Remove"
                      onConfirm={() => action("remove", { kind: "request", id: r.id })}
                    >
                      <Button
                        disabled={busy}
                        aria-label={"Remove " + r.name}
                        data-testid={"remove-" + kind}
                        variant="ghost"
                        size="icon"
                        className="text-destructive"
                      >
                        <Trash2 />
                      </Button>
                    </Confirm>
                  </div>
                ))}
            </Panel>
          ))}
        </div>
        <div className={cn(group, "mb-6 border-t pt-5")}>
          <p className={hint}>Removing this service stops alerts and closes open incidents. Previous records stay in your workspace.</p>
          <Confirm
            title={"Remove " + service.name + "?"}
            body="All saved checks and fixes will be removed. Open incidents will close."
            action="Remove service"
            onConfirm={() => action("remove", { kind: "service", id }, () => (location.hash = "services"))}
          >
            <Button
              variant="outline"
              disabled={busy}
              data-testid="remove-service"
              className="text-destructive hover:bg-rose-50 hover:text-destructive"
            >
              <Trash2 />
              Remove service
            </Button>
          </Confirm>
        </div>
      </div>
    </>
  );
}
