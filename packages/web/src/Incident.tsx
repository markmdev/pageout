import { ArrowRight, Check, CircleCheck, CircleDot, GitBranch, Headphones, History, MessagesSquare, Phone, Search } from "lucide-react";
import { useCall } from "./shared-hooks/useCall";
import { CallPanel } from "./CallPanel";
import { Back, Confirm, Copy, Loading, Notice, Panel, Title, useAction, type PageProps } from "./Controls";
import { api, clock, type RecordView } from "./api";
import { Button } from "./components/ui/button";
import { cn } from "./components/ui/utils";

function Activity({ record, copy }: { record: RecordView; copy: boolean }) {
  return (
    <div className="space-y-7">
      <section>
        <div className="mb-5 flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-base font-semibold tracking-tight">
            <History className="text-muted-foreground" />
            Timeline <span className="text-xs font-normal text-muted-foreground">UTC</span>
          </h2>
          {copy && (
            <Copy value={record.summary} testId="copy-summary">
              Copy summary
            </Copy>
          )}
        </div>
        <ol>
          {record.timeline.map(({ at, text }, i) => (
            <li
              className="relative flex items-start gap-3 pb-5 text-[13px] leading-5 before:absolute before:top-3 before:bottom-0 before:left-[7px] before:w-px before:bg-border last:before:hidden"
              key={at + i}
            >
              <div
                className={cn(
                  "z-10 mt-0.5 grid size-4 shrink-0 place-items-center rounded-full bg-muted ring-2 ring-white",
                  i === record.timeline.length - 1 && (record.recovered ? "bg-emerald-100 text-emerald-700" : "bg-indigo-100 text-primary"),
                )}
              >
                {i === record.timeline.length - 1 && record.recovered ? (
                  <Check className="size-3" />
                ) : (
                  <span className="size-1.5 rounded-full bg-current opacity-65" />
                )}
              </div>
              <time className="font-mono text-xs leading-5 text-muted-foreground">{clock(at)}</time>
              <p>{text}</p>
            </li>
          ))}
        </ol>
      </section>
      {record.transcript.length > 0 && (
        <section className="border-t pt-6">
          <h2 className="mb-5 flex items-center gap-2 text-base font-semibold">
            <MessagesSquare className="text-muted-foreground" />
            Transcript
          </h2>
          <div className="space-y-5">
            {record.transcript.map((line, i) => (
              <div key={line.at + i}>
                <div className="mb-1 flex items-center gap-2 text-[13px]">
                  <strong className="font-medium">{line.actor}</strong>
                  <time className="font-mono text-xs text-muted-foreground">{clock(line.at)}</time>
                </div>
                <p className="whitespace-pre-line text-muted-foreground leading-relaxed">{line.text}</p>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
function Bar({ value, max, label, recovery = false }: { value: number; max: number; label: string; recovery?: boolean }) {
  return (
    <div
      role={recovery ? "progressbar" : "meter"}
      aria-label={label}
      aria-valuemin={0}
      aria-valuenow={value}
      aria-valuemax={max}
      className={cn("h-1.5 grow overflow-hidden rounded-full bg-slate-200", recovery && "mt-4")}
    >
      <div
        className={cn("h-full rounded-full", recovery ? "bg-emerald-500" : "bg-rose-400")}
        style={{ width: (100 * value) / Math.max(1, max) + "%" }}
      />
    </div>
  );
}

function Findings({ record }: { record: RecordView }) {
  const { before, after, recovered, released, finding, stage, count, service } = record;
  return (
    <>
      {recovered && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-5 text-emerald-900">
          <h2 className="mb-2 flex items-center gap-2 text-lg font-semibold tracking-tight">
            <CircleCheck className="size-5" />
            {service} is back
          </h2>
          <p>
            {after
              ? after.errors + " of " + after.requests + " orders failed after the rollback."
              : "Three consecutive health checks passed."}
          </p>
        </div>
      )}
      {stage === "verifying" && (
        <Panel>
          <div className="flex items-center justify-between gap-2">
            <strong>Checking {service}</strong>
            <span>{count} of 3 passed</span>
          </div>
          <Bar value={count} max={3} label={service + " recovery checks passed"} recovery />
        </Panel>
      )}
      {stage === "verify_failed" && <Notice>Recovery isn’t confirmed. Ask PageOut to check again or hand off.</Notice>}
      {stage === "apply_failed" && <Notice>Check the service before trying another fix.</Notice>}
      {(before || released || finding) && (
        <div className="divide-y rounded-xl border bg-muted/50 px-5">
          {before && (
            <div className="py-4">
              <h3 className="text-xs font-medium text-muted-foreground">{recovered ? "Before the fix" : "Failed orders"}</h3>
              <div className="mt-2 flex items-center gap-4">
                <p className="shrink-0 text-lg font-semibold tracking-tight tabular-nums">
                  {before.errors} <span className="text-sm font-normal text-muted-foreground">of {before.requests}</span>
                </p>
                <Bar value={before.errors} max={before.requests} label="Failed orders" />
              </div>
            </div>
          )}
          {released && (
            <div className="flex flex-wrap items-center justify-between gap-2 py-4">
              <h3 className="text-[13px] text-muted-foreground">Release at alert</h3>
              <span className="inline-flex items-center gap-1.5 rounded-md border bg-white px-2 py-1 font-mono text-xs wrap-anywhere">
                <GitBranch className="size-3.5 text-muted-foreground" />
                {released}
              </span>
            </div>
          )}
          {finding && (
            <div className="py-4">
              <h3 className="mb-1.5 flex items-center gap-1.5 text-[13px] font-medium text-muted-foreground">
                <Search className="size-3.5" />
                What PageOut found
              </h3>
              <p className="leading-relaxed">{finding}</p>
            </div>
          )}
        </div>
      )}
    </>
  );
}
export function IncidentPage({ data, initial, auto, reload }: PageProps & { initial?: string; auto: boolean }) {
  const call = useCall({ data, initial, auto, reload });
  const { id, record, error, offline, onCall } = call;
  const { run, busy, error: actionError } = useAction();
  const service = data.services?.find((s) => s.id === data.incidents.find((i) => i.id === id)?.serviceId);
  const closed = record?.stage === "resolved" || record?.stage === "handed_off";
  const handoff = record?.handoff && !data.team && record.stage !== "handed_off";
  const showCall = (!closed || handoff) && !data.incidents.find((i) => i.id === id)?.superseded;
  const suggestions = data.team
    ? ["What changed?", ...(service?.requests.map((r) => r.name) ?? []), "Hand off"]
    : ["What changed?", "Is it the database?", "Roll it back.", "Hand off"];
  if (call.unavailable || (!id && !auto))
    return (
      <div className="mx-auto max-w-lg">
        <Back />
        <Panel>
          <Title
            description={
              data.phone
                ? "This link may be out of date, or the incident may belong to another workspace. Sign in with the phone number you use on call."
                : "This link may be out of date or belong to a different browser."
            }
          >
            Incident unavailable
          </Title>
          {data.phone && (
            <Button asChild>
              <a href="/app#signin">Sign in</a>
            </Button>
          )}
        </Panel>
      </div>
    );
  if (!id || !record)
    return (
      <>
        <Back />
        {error ? (
          <div className="grid justify-items-start gap-3">
            <Notice>{error}</Notice>
            <Button disabled={call.busy} onClick={call.stage}>
              Try again
            </Button>
          </div>
        ) : offline ? (
          <Notice>Updates paused. Reconnecting…</Notice>
        ) : (
          <Loading>Opening incident…</Loading>
        )}
      </>
    );
  return (
    <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(345px,40%)] xl:gap-12">
      <div className="min-w-0 space-y-6 lg:col-start-1">
        <div>
          <div className="mb-4 flex flex-wrap items-baseline justify-between gap-3">
            <a className="font-mono text-xs text-muted-foreground hover:text-primary" href="#incidents">
              {id}
            </a>
            <div
              data-testid="state"
              data-stage={record.stage}
              data-recovered={record.recovered && !offline}
              className={cn(
                "flex items-center gap-1.5 rounded-full bg-amber-50 px-2.5 py-1 text-xs font-medium wrap-anywhere text-amber-800",
                closed && "bg-emerald-50 text-emerald-800",
                offline && "bg-muted text-muted-foreground",
              )}
            >
              {closed ? <CircleCheck className="size-3.5" /> : <CircleDot className="size-3.5" />}
              {offline ? "Updating…" : record.status}
            </div>
          </div>
          <Title
            actions={
              data.team &&
              !closed && (
                <Confirm
                  title={"Resolve " + id + "?"}
                  body="This stops paging and cancels any pending approval."
                  action="Resolve incident"
                  destructive={false}
                  onConfirm={() =>
                    run(async () => {
                      await api("workspace/resolve", { id });
                      reload();
                    })
                  }
                >
                  <Button variant="outline" disabled={busy} data-testid="resolve">
                    <CircleCheck />
                    Resolve incident
                  </Button>
                </Confirm>
              )
            }
          >
            {record.title}
          </Title>
          <Notice>{actionError}</Notice>
          {offline && <Notice>Updates paused. Reconnecting…</Notice>}
        </div>
        <Findings record={record} />
      </div>
      <div className={cn("min-w-0 space-y-4 lg:sticky lg:top-20 lg:col-start-2 lg:row-start-1 lg:row-span-2", onCall && "max-lg:-order-1")}>
        {onCall ? (
          <CallPanel call={call} suggestions={suggestions} />
        ) : (
          <>
            <Notice>{error}</Notice>
            {showCall && record.onPhone ? (
              <Panel className="space-y-2">
                <h2 className="flex items-center gap-2 text-lg font-semibold tracking-tight">
                  <Phone className="size-5 text-emerald-600" />
                  {record.current} is on the call
                </h2>
                <p className="leading-6 text-muted-foreground">Follow the call in the live transcript.</p>
              </Panel>
            ) : showCall ? (
              <Panel className="grid gap-3">
                <Headphones className="mb-2 size-6 text-primary" />
                <h2 className="text-lg font-semibold tracking-tight">
                  {handoff ? "Take the next call as Priya" : record.current ? record.current + " is on the call" : "Take the call"}
                </h2>
                <p className="mb-2 leading-6 text-muted-foreground">
                  {handoff ? "Hear the briefing from the other side." : "Ask what changed, run a check or hand off to a teammate."}
                </p>
                <Button data-testid="browser" onClick={call.start} disabled={call.busy}>
                  <Headphones />
                  {call.busy ? "Connecting…" : "Talk in the browser"}
                </Button>
                {data.team && data.phone && (
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={() =>
                      run(async () => {
                        const r = await api<{ called: string | null }>("workspace/callback", { id });
                        if (!r.called) call.fail("We couldn’t place another call.");
                      })
                    }
                  >
                    <Phone />
                    Call me back
                  </Button>
                )}
              </Panel>
            ) : (
              <Panel className="grid gap-4">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-base font-semibold">Summary</h2>
                  <Copy testId="copy-summary" value={record.summary}>
                    Copy summary
                  </Copy>
                </div>
                <p data-testid="summary" className="leading-6">
                  {record.summary}
                </p>
                {!data.team && (
                  <Button variant="outline" asChild>
                    <a href="#sample">
                      Start another call <ArrowRight />
                    </a>
                  </Button>
                )}
              </Panel>
            )}
          </>
        )}
      </div>
      <div className="min-w-0 lg:col-start-1">
        <Activity record={record} copy={onCall || !!showCall} />
      </div>
    </div>
  );
}
