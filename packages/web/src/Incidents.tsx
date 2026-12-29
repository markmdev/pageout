import { useState } from "react";
import { BellRing, Check, CircleCheck, CircleDot, ChevronRight, Clock3, History, Inbox, Layers3, Phone, Plus, Search } from "lucide-react";
import { motion } from "motion/react";
import { api, type Workspace } from "./api";
import { Button } from "./components/ui/button";
import { Input } from "./components/ui/input";
import { cn } from "./components/ui/utils";
import { Back, Copy, Field, Notice, Panel, Title, useAction } from "./Controls";
import { Dialog, DialogContent, DialogTrigger, DialogDescription, DialogTitle } from "./components/ui/dialog";
import { browserHref } from "./Dial";
import { archives } from "./samples";

function TestPage({ services }: { services: NonNullable<Workspace["services"]> }) {
  const { busy, run, error } = useAction();
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button>
          <BellRing />
          Send a test page
        </Button>
      </DialogTrigger>
      <DialogContent className="rounded-2xl sm:max-w-sm">
        <DialogTitle>Send a test page</DialogTitle>
        <DialogDescription>PageOut will call the person on duty about the service you choose.</DialogDescription>
        <form
          className="grid gap-4 text-sm"
          onSubmit={(e) => {
            e.preventDefault();
            const service = new FormData(e.currentTarget).get("service");
            void run(async () => {
              const r = await api<{ incidentId: string }>("workspace/test", { service });
              location.hash = "incident/" + r.incidentId;
            });
          }}
        >
          <Field label="Service">
            <select required name="service" className="h-10 min-w-0 rounded-lg border px-3">
              {services.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </Field>
          <Notice>{error}</Notice>
          <Button disabled={busy}>Send page</Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
export function Incidents({ data }: { data: Workspace }) {
  const [query, search] = useState(""),
    [filter, select] = useState("All");
  const { team, phone } = data;
  const rows = data.incidents.map((i) => ({
    id: i.id,
    href: "#incident/" + i.id,
    title: team ? i.title : i.resolvedAt ? "Checkout returned errors" : "Checkout is returning errors",
    service: team ? i.service : "Checkout",
    date: new Date(i.openedAt).toLocaleDateString("en-GB", { day: "numeric", month: "short" }),
    detail: new Date(i.openedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
    duration: i.resolvedAt ? Math.max(1, Math.round((Date.parse(i.resolvedAt) - Date.parse(i.openedAt)) / 60000)) + " min" : "—",
    status: i.resolvedAt ? "Resolved" : i.superseded ? "Call ended" : "Open",
  }));
  if (!team)
    rows.push(
      ...archives.map(([title, detail, service, duration, date], i) => ({
        title,
        detail,
        service,
        duration,
        date,
        status: "Resolved",
        id: "",
        href: "#archive/" + i,
      })),
    );
  const opened = rows.filter((r) => r.status === "Open");
  const visible = rows
    .sort((a, b) => Number(b.status === "Open") - Number(a.status === "Open"))
    .filter(
      (r) =>
        (filter === "All" || (filter === "Open") === (r.status === "Open")) &&
        [r.id, r.title, r.detail, r.service].join(" ").toLowerCase().includes(query.trim().toLowerCase()),
    );
  const columns =
    "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-4 sm:grid-cols-[minmax(0,1fr)_110px_110px_78px_16px] sm:px-5 xl:grid-cols-[minmax(0,1fr)_140px_130px_90px_74px_16px]";
  return (
    <>
      <Title
        actions={
          team &&
          (data.services?.length ? (
            <TestPage services={data.services} />
          ) : (
            <Button asChild>
              <a href="#services/new">
                <Plus />
                Add a service
              </a>
            </Button>
          ))
        }
      >
        Incidents
      </Title>
      {!team && (
        <section className="relative isolate mb-8 flex flex-wrap items-center justify-between gap-5 overflow-hidden rounded-2xl bg-night px-6 py-7 text-white sm:px-8 sm:py-9">
          <img src="/nightfall.webp" alt="" className="absolute inset-0 -z-20 size-full object-cover object-[50%_83%]" />
          <div className="absolute inset-0 -z-10 bg-linear-to-r from-night/95 via-night/55 to-night/20" />
          <div>
            <h2 className="mb-1.5 text-xl font-semibold tracking-[-.035em]">Take a checkout call</h2>
            <p className="max-w-[410px] text-sm leading-6 text-indigo-50/90">
              Ask what changed, approve a rollback on the keypad and watch orders come back.
            </p>
          </div>
          <Button variant="outline" className="h-10 border-white/60 text-night" asChild>
            <a href={phone ? "#sample" : browserHref}>
              <Phone />
              {phone ? "Send me a sample page" : "Talk in the browser"}
            </a>
          </Button>
        </section>
      )}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div role="group" aria-label="Filter incidents" className="flex rounded-lg bg-muted p-1">
          {["All", "Open", "Closed"].map((k, i) => (
            <button
              type="button"
              data-testid={"filter-" + k.toLowerCase()}
              aria-pressed={filter === k}
              key={k}
              className="relative flex items-center gap-2 rounded-md px-3 py-1.5 text-[13px] font-medium text-muted-foreground aria-pressed:text-foreground"
              onClick={() => select(k)}
            >
              {filter === k && (
                <motion.span layoutId="filter" className="absolute inset-0 rounded-md bg-white shadow-sm" transition={{ duration: 0.18 }} />
              )}
              <span className="relative">{k}</span>
              <span className="relative text-xs tabular-nums text-muted-foreground">
                {[rows.length, opened.length, rows.length - opened.length][i]}
              </span>
            </button>
          ))}
        </div>
        <label className="relative w-full sm:max-w-[214px]">
          <Search className="absolute top-2.5 left-3 text-muted-foreground" />
          <Input
            type="search"
            aria-label="Search incidents"
            value={query}
            onChange={(e) => search(e.target.value)}
            className="pl-9 text-sm shadow-none md:text-[13px]"
            placeholder="Search incidents…"
          />
        </label>
      </div>
      <div className="overflow-hidden rounded-xl border bg-white shadow-panel">
        <div className={cn(columns, "bg-muted/80 py-2.5 text-xs font-medium text-muted-foreground")}>
          <span>Incident</span>
          <span className="hidden sm:block">Service</span>
          <span>Status</span>
          <span className="hidden xl:block">Duration</span>
          <span className="hidden sm:block">Opened</span>
        </div>
        {visible.map((r) => {
          const open = r.status === "Open";
          return (
            <a
              href={r.href}
              key={r.href}
              className={cn(columns, "group border-t py-4 transition-colors hover:bg-muted/70 focus-visible:-outline-offset-2")}
            >
              <div className="flex items-start gap-3">
                {open ? (
                  <CircleDot className="mt-0.5 size-[18px] text-rose-500" />
                ) : (
                  <CircleCheck className="mt-0.5 size-[18px] text-emerald-600" />
                )}
                <div className="min-w-0">
                  <strong className="block font-medium group-hover:text-primary">{r.title}</strong>
                  <p className="mt-1 text-[13px] leading-5 text-muted-foreground">
                    {r.detail}
                    <span className="block sm:hidden">
                      {r.service} • {r.date}
                    </span>
                  </p>
                </div>
              </div>
              <div className="hidden items-center gap-2 text-[13px] sm:flex">
                <Layers3 className="size-3.5 text-muted-foreground" />
                <span className="truncate">{r.service}</span>
              </div>
              <span
                className={cn(
                  "inline-flex w-fit items-center gap-1.5 rounded-full px-2 py-1 text-xs font-medium",
                  open
                    ? "bg-rose-50 text-rose-700"
                    : r.status === "Call ended"
                      ? "bg-muted text-muted-foreground"
                      : "bg-emerald-50 text-emerald-800",
                )}
              >
                <i className="size-1.5 rounded-full bg-current" />
                {r.status}
              </span>
              <span className="hidden text-[13px] text-muted-foreground xl:block">{r.duration}</span>
              <span className="hidden text-[13px] text-muted-foreground sm:block">{r.date}</span>
              <ChevronRight className="hidden text-slate-400 sm:block" />
            </a>
          );
        })}
        {!visible.length && (
          <div className="grid justify-items-center gap-3 px-6 py-14 text-center text-muted-foreground">
            <Inbox className="size-7" />
            <p>
              {query
                ? "No matching incidents."
                : filter === "Open"
                  ? "No open incidents."
                  : filter === "Closed"
                    ? "No closed incidents yet."
                    : "No incidents yet. Send a test page to hear what your team will hear."}
            </p>
          </div>
        )}
      </div>
    </>
  );
}
export function Archive({ index }: { index: number }) {
  const row = archives[index];
  if (!row)
    return (
      <>
        <Back />
        <Notice>Incident unavailable</Notice>
      </>
    );
  const [title, detail, service, duration, date] = row;
  const summary = title + ". " + detail + ". Back in " + duration + ".";
  return (
    <>
      <Back />
      <Title description={service + " • " + date}>{title}</Title>
      <div className="grid items-start gap-6 md:grid-cols-[1.3fr_1fr]">
        <Panel>
          <h2 className="flex items-center gap-2 font-semibold text-emerald-700">
            <Check />
            Resolved in {duration}
          </h2>
          <h3 className="mt-7 mb-4 flex items-center gap-2 font-semibold">
            <History />
            Timeline
          </h3>
          {[service + " alert received", detail, ...(index === 0 ? ["Three checks passed. All 330 orders went through."] : [])].map((s) => (
            <p key={s} className="flex items-center gap-3 py-2 text-muted-foreground">
              <Clock3 />
              {s}
            </p>
          ))}
          {index === 0 && (
            <>
              <h3 className="mt-7 mb-4 font-semibold">Transcript</h3>
              <div className="grid gap-2 text-muted-foreground">
                <p>Priya — Roll it back.</p>
                <p>PageOut — Key in • • • •, then pound.</p>
                <p>PageOut — Checkout is back.</p>
              </div>
            </>
          )}
        </Panel>
        <Panel>
          <h2 className="font-semibold">Summary</h2>
          <p className="my-4 leading-6">{summary}</p>
          <Copy value={summary}>Copy summary</Copy>
        </Panel>
      </div>
    </>
  );
}
