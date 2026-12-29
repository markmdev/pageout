import { useState } from "react";
import {
  Activity,
  ArrowUpRight,
  Check,
  ChevronRight,
  ChevronsUpDown,
  Headphones,
  Layers3,
  LogIn,
  LogOut,
  Menu,
  PanelLeft,
  Plus,
  Users,
} from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { Button } from "./components/ui/button";
import { cn } from "./components/ui/utils";
import { Dialog, DialogContent, DialogTrigger, DialogTitle } from "./components/ui/dialog";
import { api, type Workspace } from "./api";
import { Brand, Back, Avatar, Notice, Panel, Title, useAction, type PageProps } from "./Controls";
import { Sample } from "./Dial";
import { sampleMembers, samples } from "./samples";
import { Archive, Incidents } from "./Incidents";
import { Services } from "./Services";
import { OnCall } from "./OnCall";
import { IncidentPage } from "./Incident";

const sections = [
  ["incidents", "Incidents", Activity],
  ["services", "Services", Layers3],
  ["on-call", "On call", Users],
] as const;
const item = "flex items-center gap-2 rounded-md p-2 text-sm outline-none data-highlighted:bg-muted data-disabled:opacity-50";
function Switcher({ data }: { data: Workspace }) {
  const { team, phone } = data;
  const { error, run, busy } = useAction();
  return (
    <div>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger
          data-testid="workspace"
          className="flex w-full items-center gap-2.5 rounded-lg border bg-white p-2 text-left text-[13px] font-medium shadow-panel hover:bg-muted"
        >
          <span className="grid size-6 shrink-0 place-items-center rounded-md bg-indigo-100 font-semibold text-indigo-800">
            {team?.name[0] ?? "S"}
          </span>
          <span className="truncate">{team?.name ?? "Sample workspace"}</span>
          <ChevronsUpDown className="ml-auto text-muted-foreground" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            align="start"
            sideOffset={6}
            className="z-60 max-h-(--radix-dropdown-menu-content-available-height) w-60 overflow-y-auto rounded-xl border bg-white p-1.5 shadow-lg data-[state=open]:animate-in data-[state=open]:fade-in-0"
          >
            <DropdownMenu.Item asChild className={item}>
              <a href="/app?sample=1">Sample workspace{!team && <Check className="ml-auto" />}</a>
            </DropdownMenu.Item>
            {!team && data.member && (
              <DropdownMenu.Item asChild className={item}>
                <a href="/app">My workspace</a>
              </DropdownMenu.Item>
            )}
            {data.teams?.map((t) => (
              <DropdownMenu.Item
                key={t.id}
                className={item}
                disabled={busy}
                onSelect={() =>
                  run(async () => {
                    await api("workspace/switch", { team: t.id });
                    location.assign("/app");
                  })
                }
              >
                <span className="wrap-anywhere">{t.name}</span>
                {t.id === team?.id && <Check className="ml-auto" />}
              </DropdownMenu.Item>
            ))}
            {phone && (
              <>
                <DropdownMenu.Separator className="my-1 border-t" />
                <DropdownMenu.Item className={item} asChild>
                  <a href="/app#create">
                    <Plus />
                    Create a workspace
                  </a>
                </DropdownMenu.Item>
                <DropdownMenu.Item className={item} asChild>
                  <a href="/app#signin">
                    <LogIn />
                    Sign in
                  </a>
                </DropdownMenu.Item>
              </>
            )}
            {data.member && (
              <DropdownMenu.Item
                className={item}
                disabled={busy}
                onSelect={() =>
                  run(async () => {
                    await api("workspace/logout", {});
                    location.assign("/app");
                  })
                }
              >
                <LogOut />
                Sign out
              </DropdownMenu.Item>
            )}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
      <Notice>{error}</Notice>
    </div>
  );
}
function Navigation({ data, section, close }: { data: Workspace; section: string; close?: () => void }) {
  const people = data.members ?? sampleMembers;
  const current = people.find((m) => m.id === data.order?.[0]) ?? people[0];
  const count = data.incidents.filter((i) => !i.resolvedAt && !i.superseded).length;
  return (
    <div className="flex h-full flex-col overflow-y-auto bg-[#f7f8fb] px-4 pb-4">
      <div className="flex h-16 shrink-0 items-center pl-1">
        <Brand small />
      </div>
      <div className="mt-1 mb-7">
        <Switcher data={data} />
      </div>
      <nav className="grid gap-1">
        {sections.map(([key, label, Icon]) => (
          <a
            key={key}
            href={"#" + key}
            onClick={close}
            aria-current={section === key ? "page" : undefined}
            className="flex items-center gap-3 rounded-lg px-3 py-2.5 font-medium text-[#53596c] transition-colors hover:bg-slate-200/50 aria-[current]:bg-[#e9e9ff] aria-[current]:text-[#443bca]"
          >
            <Icon className="size-[17px]" />
            {label}
            {key === "incidents" && count > 0 && <span className="ml-auto rounded bg-white px-1.5 text-xs leading-5">{count}</span>}
          </a>
        ))}
      </nav>
      <div className="mt-auto grid gap-2 pt-10">
        {current && (
          <a
            href="#on-call"
            onClick={close}
            className="flex items-center gap-2.5 rounded-xl border bg-white p-3 shadow-panel hover:border-indigo-200"
          >
            <div className="relative">
              <Avatar name={current.name} />
              <span className="absolute right-0 bottom-0 size-2.5 rounded-full border-2 border-white bg-emerald-500" />
            </div>
            <div className="min-w-0">
              <span className="text-xs text-muted-foreground">On call now</span>
              <strong className="block truncate text-[13px] font-semibold">{current.name}</strong>
            </div>
            <ChevronRight className="ml-auto text-muted-foreground" />
          </a>
        )}
        {!data.team && data.phone && (
          <a className="mt-2 flex items-center gap-2 px-2 py-1 text-[13px] text-muted-foreground hover:text-primary" href="/app#create">
            <Plus />
            Create a workspace
          </a>
        )}
        <a href="/privacy" className="flex items-center gap-2 px-2 py-1 text-[13px] text-muted-foreground hover:text-primary">
          Privacy
          <ArrowUpRight className="size-3" />
        </a>
      </div>
    </div>
  );
}
export default function WorkspaceView({
  data,
  section,
  id,
  hash,
  error,
  reload,
}: PageProps & { section?: string; id?: string; hash: string; error: string }) {
  const [open, show] = useState(false),
    [hidden, hide] = useState(false);
  const [active, label, Icon] = sections.find(([key]) => key === section) ?? sections[0];
  const shared = { data, reload };
  const members = data.members ?? sampleMembers;
  return (
    <div className="min-h-dvh text-sm tracking-[-.012em]">
      {!hidden && (
        <aside className="fixed inset-y-0 hidden w-[232px] border-r lg:block">
          <Navigation data={data} section={active} />
        </aside>
      )}
      <div className={cn(!hidden && "lg:pl-[232px]")}>
        <header className="sticky top-0 z-30 flex h-14 items-center gap-2 border-b bg-white/95 px-3 text-[13px] font-medium backdrop-blur-md sm:px-6">
          <Button
            size="icon-sm"
            variant="ghost"
            className="hidden text-muted-foreground lg:inline-flex"
            aria-label="Toggle sidebar"
            aria-expanded={!hidden}
            onClick={() => hide(!hidden)}
          >
            <PanelLeft />
          </Button>
          <Dialog open={open} onOpenChange={show}>
            <DialogTrigger asChild>
              <Button size="icon" variant="ghost" className="lg:hidden" data-testid="open-navigation" aria-label="Open navigation">
                <Menu className="size-5" />
              </Button>
            </DialogTrigger>
            <DialogContent
              aria-describedby={undefined}
              className="inset-y-0 left-0 flex h-dvh w-[280px] translate-0 flex-col gap-0 rounded-none border-none p-0 text-sm"
            >
              <DialogTitle className="sr-only">Navigation</DialogTitle>
              <Navigation data={data} section={active} close={() => show(false)} />
            </DialogContent>
          </Dialog>
          <span className="mx-2 hidden h-4 border-l sm:block" />
          <a className="hidden max-w-[25vw] truncate text-muted-foreground sm:block" href="#incidents">
            {data.team?.name ?? "Sample workspace"}
          </a>
          <ChevronRight className="hidden size-3.5 text-slate-400 sm:block" />
          <a href={"#" + active} className="flex items-center gap-2">
            <Icon className="text-muted-foreground" />
            {label}
          </a>
          <div className="ml-auto flex items-center gap-2">
            {data.member ? (
              <Avatar name={data.member} />
            ) : data.phone ? (
              <Button size="sm" variant="outline" asChild>
                <a href="/app#signin">
                  <LogIn />
                  Sign in
                </a>
              </Button>
            ) : (
              <span className="text-xs text-muted-foreground sm:hidden">Sample workspace</span>
            )}
          </div>
        </header>
        <main className="mx-auto max-w-[1216px] px-4 py-6 sm:px-8 sm:py-9 xl:px-12">
          <Notice className="mb-4">
            {error && (
              <>
                {error}{" "}
                <button className="font-semibold" onClick={reload}>
                  Retry
                </button>
              </>
            )}
          </Notice>
          {section === "services" ? (
            <Services {...shared} id={id} services={data.services ?? samples} />
          ) : section === "on-call" ? (
            <OnCall key={members.map((m) => m.id).join()} members={members} {...shared} />
          ) : ["create", "signin", "join", "sample"].includes(section ?? "") ? (
            <div className="mx-auto max-w-lg">
              <Back />
              <Panel>
                <Headphones className="mb-6 size-7 text-primary" />
                <Title description="We’ll break checkout in the sample workspace and walk you through the fix.">
                  {data.phone ? "Where should we call you?" : "Take a sample call"}
                </Title>
                <Sample phone={data.phone} />
              </Panel>
            </div>
          ) : section === "archive" ? (
            <Archive index={Number(id)} />
          ) : section === "browser" || section === "incident" ? (
            <IncidentPage key={hash} {...shared} initial={id} auto={section === "browser"} />
          ) : (
            <Incidents data={data} />
          )}
        </main>
      </div>
    </div>
  );
}
