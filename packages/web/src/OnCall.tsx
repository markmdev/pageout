import { useState } from "react";
import { motion } from "motion/react";
import { ArrowDown, ArrowUp, CalendarClock, CheckCircle2, Clock, Contact, PhoneCall, Trash2, UserPlus } from "lucide-react";
import { api, type Member } from "./api";
import { Button } from "./components/ui/button";
import { Input } from "./components/ui/input";
import { Avatar, Confirm, Copy, Field, Jump, Notice, Panel, Title, useAction, type PageProps } from "./Controls";
import { browserHref } from "./Dial";
import { cn } from "./components/ui/utils";

function activeCover(team: PageProps["data"]["team"]) {
  return team?.cover && team.cover_until && Date.parse(team.cover_until) > Date.now()
    ? { person: team.cover, until: team.cover_until }
    : undefined;
}

function dateValue(at: string | null) {
  if (!at) return "";
  const d = new Date(at);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
export function OnCall({ data, members, reload }: PageProps & { members: Member[] }) {
  const { team } = data;
  const [draftOrder, setOrder] = useState<string[]>();
  const [draftCover, setCover] = useState<{ person: string; until: string }>();
  const roster = new Map(members.map((m) => [m.id, m]));
  const order = draftOrder
    ? [...draftOrder.flatMap((id) => roster.get(id) ?? []), ...members.filter((m) => !draftOrder.includes(m.id))]
    : members;
  const active = activeCover(team);
  const cover = draftCover ?? { person: active?.person ?? "", until: dateValue(active?.until ?? null) };
  const coveredBy = roster.has(cover.person) ? cover.person : "";
  const [invite, setInvite] = useState("");
  const [saved, save] = useState(false);
  const { busy, run, error } = useAction();
  const current = data.order?.map((id) => members.find((m) => m.id === id)!).filter(Boolean) ?? members;
  const person = current[0];
  const move = (from: number, to: number) => {
    const next = order.slice();
    next.splice(to, 0, next.splice(from, 1)[0]!);
    setOrder(next.map((m) => m.id));
    save(false);
  };
  return (
    <>
      <Title
        description={
          team ? "Choose who gets the first call and who picks up next." : "When a call goes unanswered, PageOut tries the next person."
        }
        actions={
          team ? (
            <Button
              data-testid="invite"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  const { invite } = await api<{ invite: string }>("workspace/invite", {});
                  setInvite(location.origin + "/app#join/" + invite);
                })
              }
            >
              <UserPlus />
              Add someone
            </Button>
          ) : data.phone ? (
            <Jump href="#create">Create a workspace</Jump>
          ) : (
            <Jump href={browserHref}>Try a browser call</Jump>
          )
        }
      >
        On call
      </Title>
      {invite && (
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-accent p-4 text-accent-foreground">
          <p>Share this link with one teammate. It expires in 24 hours.</p>
          <Copy value={invite} testId="copy-invite">
            Copy link
          </Copy>
        </div>
      )}
      {person && (
        <section className="relative isolate mb-6 flex flex-wrap items-center justify-between gap-4 overflow-hidden rounded-xl border bg-night p-6 text-white sm:px-7">
          <img src="/nightfall.webp" alt="" className="absolute inset-0 -z-10 size-full object-cover object-[50%_83%] opacity-50" />
          <div className="flex items-center gap-4">
            <Avatar className="size-12 text-base" name={person.name} />
            <div>
              <h2 className="mb-1 text-[19px] font-semibold tracking-tight">
                <span data-testid="on-duty">{person.name}</span> is on call
              </h2>
              <p className="flex items-center gap-2 text-[13px] text-indigo-100">
                <CalendarClock />
                {active?.person === person.id
                  ? "Cover until " + new Date(active.until).toLocaleString()
                  : team?.rotation
                    ? "Weekly rotation"
                    : team
                      ? "Fixed call order"
                      : "Rotates every Monday at 09:00"}
              </p>
            </div>
          </div>
          {current[1] && (
            <p className="flex items-center gap-2 text-[13px] text-indigo-50">
              <PhoneCall />
              Next up <strong>{current[1].name}</strong>
            </p>
          )}
        </section>
      )}
      <Notice className="sticky top-16 z-10 mb-4">{error}</Notice>
      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1.7fr)_minmax(240px,1fr)]">
        <form
          className="min-w-0 space-y-5"
          onChange={() => save(false)}
          onSubmit={(e) => {
            e.preventDefault();
            const form = new FormData(e.currentTarget);
            const iso = (k: string) => (form.get(k) ? new Date(String(form.get(k))).toISOString() : null);
            void run(async () => {
              const period = draftCover ? { person: coveredBy, until: iso("until") } : activeCover(team);
              await api("workspace/schedule", {
                order: order.map((m) => m.id),
                ring: Number(form.get("ring")),
                rotation: iso("rotation"),
                cover: period?.person ?? "",
                until: period?.person ? period.until : null,
              });
              setOrder(undefined);
              setCover(undefined);
              reload();
              save(true);
            });
          }}
        >
          <Panel className="p-0 sm:p-0">
            <h2 className="border-b px-5 py-4 font-semibold">Call order</h2>
            <ol className="divide-y">
              {order.map((m, i) => (
                <motion.li
                  layout="position"
                  key={m.id}
                  transition={{ duration: 0.18 }}
                  className="flex items-center gap-3 px-4 py-4 sm:px-5"
                >
                  <span className="w-4 text-xs tabular-nums text-muted-foreground">{i + 1}</span>
                  <Avatar name={m.name} />
                  <strong className="mr-auto min-w-0 font-medium">{m.name}</strong>
                  {team ? (
                    <div className="flex items-center gap-0.5">
                      {data.memberId !== m.id && (
                        <Confirm
                          title={"Remove " + m.name + "?"}
                          body="They’ll lose workspace access and stop receiving pages. Unused invites will expire."
                          action="Remove"
                          onConfirm={() =>
                            run(async () => {
                              await api("workspace/remove", { kind: "member", id: m.id });
                              setInvite("");
                              reload();
                            })
                          }
                        >
                          <Button
                            type="button"
                            disabled={busy}
                            variant="ghost"
                            size="icon-sm"
                            className="text-destructive"
                            aria-label={"Remove " + m.name}
                            data-testid="remove-member"
                          >
                            <Trash2 />
                          </Button>
                        </Confirm>
                      )}
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="ghost"
                        data-testid="move-up"
                        aria-label={"Move " + m.name + " up"}
                        onClick={() => move(i, i - 1)}
                        disabled={busy || !i}
                      >
                        <ArrowUp />
                      </Button>
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="ghost"
                        data-testid="move-down"
                        aria-label={"Move " + m.name + " down"}
                        onClick={() => move(i, i + 1)}
                        disabled={busy || i === order.length - 1}
                      >
                        <ArrowDown />
                      </Button>
                    </div>
                  ) : (
                    <span
                      className={cn(
                        "rounded-full px-2.5 py-1 text-xs font-medium",
                        i === 0 ? "bg-emerald-50 text-emerald-800" : "bg-muted text-muted-foreground",
                      )}
                    >
                      {i === 0 ? "On call" : i === 1 ? "Next" : "Backup"}
                    </span>
                  )}
                </motion.li>
              ))}
            </ol>
            {!team && (
              <p className="flex items-center gap-2 border-t px-5 py-4 text-[13px] text-muted-foreground">
                <Clock />
                Ring each person for 30 seconds
              </p>
            )}
          </Panel>
          {team && (
            <Panel>
              <h2 className="mb-4 font-semibold">Schedule</h2>
              <fieldset disabled={busy} className="grid min-w-0 gap-4 sm:grid-cols-2">
                <Field label="Ring time (seconds)">
                  <Input type="number" name="ring" min={10} max={60} defaultValue={team.ring} required />
                </Field>
                <Field label="First weekly rotation (local time)">
                  <Input type="datetime-local" name="rotation" defaultValue={dateValue(team.rotation)} />
                </Field>
                <Field label="Cover for the first person">
                  <select
                    className="h-9 min-w-0 rounded-lg border border-input px-2 shadow-xs"
                    name="cover"
                    value={coveredBy}
                    onChange={(event) => setCover({ person: event.target.value, until: event.target.value ? cover.until : "" })}
                  >
                    <option value="">No cover</option>
                    {members.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Cover until">
                  <Input
                    type="datetime-local"
                    name="until"
                    value={cover.until}
                    onChange={(event) => setCover({ person: coveredBy, until: event.target.value })}
                  />
                </Field>
              </fieldset>
              <div className="mt-6 flex items-center gap-3">
                <Button disabled={busy} data-testid="save-schedule">
                  Save schedule
                </Button>
                {saved && (
                  <span role="status" className="flex items-center gap-1 text-[13px] text-emerald-700">
                    <CheckCircle2 />
                    Saved
                  </span>
                )}
              </div>
            </Panel>
          )}
        </form>
        {data.phone && (
          <Panel>
            <Contact className="mb-4 size-6 text-primary" />
            <h2 className="font-semibold">Make sure it wakes you</h2>
            <p className="my-3 text-[13px] leading-5 text-muted-foreground">
              On iPhone, save PageOut, edit the contact and turn on Emergency Bypass under Ringtone.
            </p>
            <Button variant="outline" asChild>
              <a href="/api/contact.vcf">Save contact</a>
            </Button>
          </Panel>
        )}
      </div>
    </>
  );
}
