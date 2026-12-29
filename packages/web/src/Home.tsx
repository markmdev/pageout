import {
  ArrowRight,
  ArrowUpRight,
  AudioLines,
  BellRing,
  BookOpen,
  CalendarClock,
  CheckCircle2,
  FileText,
  LockKeyhole,
  PhoneForwarded,
  Radio,
  ShieldCheck,
  Users,
  Wrench,
} from "lucide-react";
import { Accordion, AccordionItem, AccordionTrigger, AccordionContent } from "./components/ui/accordion";
import { Button } from "./components/ui/button";
import { Brand, Notice } from "./Controls";
import { Sample, browserHref } from "./Dial";
import { Showcase } from "./Showcase";
import { cn } from "./components/ui/utils";
import type { Workspace } from "./api";
const questions = [
  [
    "Do we have to replace our current pager?",
    "No. Send PageOut alerts for one service and leave everything else running while you try it.",
  ],
  ["What can it change?", "Only the fixes you’ve saved. Each fix needs a new code. PageOut can’t write commands."],
  [
    "What if it gets something wrong?",
    "Ask which check or runbook it used. It can’t start a fix on its own, whatever anyone says on the call.",
  ],
  [
    "What if nobody answers?",
    "PageOut tries your on-call list up to three times, subject to call limits. The incident stays open and shows who was called and when.",
  ],
  [
    "Will it ring if my phone is on silent?",
    "Save PageOut as a contact and let it through. On iPhone, edit the contact, tap Ringtone and turn on Emergency Bypass.",
  ],
  ["What if the line is noisy?", "Interrupt or ask PageOut to repeat itself. Approval always happens on the keypad."],
  [
    "What information is used to answer questions?",
    "The alert, your runbook, check results and the conversation. Phone numbers, approval codes and saved keys are filtered out.",
  ],
  ["Do you record calls?", "We keep a written transcript with the incident. We don’t keep the audio."],
  ["Which countries can it call?", "The US and Canada. You can also take a call in the browser."],
  ["Which languages does it speak?", "English."],
];
const qa = [
  [
    "Did something just ship?",
    "The alert points to version 2.14.2. The rollback target is version 2.14.1. Checkout reports version 2.14.2 right now.",
  ],
  ["Is it the database?", "Yes. A background job from release version 2.14.2 locked the products table, so orders can’t go through."],
  ["Will rolling back lose any orders?", "The runbook doesn’t say, and I don’t have a check for that. Want me to hand off?"],
];
const steps = [
  ["Send it your alerts", "Paste the address and token into Alertmanager, or post from a script."],
  ["Add the runbook", "Paste the one you have and add your health check and release log."],
  ["Add a fix", "Point PageOut at the rollback your team already uses."],
  ["Say who’s on call", "Invite your teammates, set the order and send a test page."],
];
const shell = "mx-auto w-full max-w-[1272px] px-5 sm:px-10 lg:px-14";
const heading = "font-display text-[34px] font-bold leading-[1.13] tracking-[-.05em] text-balance sm:text-[46px]";
const intro = "mt-5 max-w-lg text-[17px] leading-7 text-muted-foreground";
function scrollToSection(section: HTMLElement | null) {
  if (section && location.hash === "#" + section.id) section.scrollIntoView();
}
function Header() {
  return (
    <header className={cn(shell, "flex h-19 items-center justify-between gap-6 text-white sm:h-22")}>
      <Brand />
      <nav className="hidden gap-9 text-sm font-medium text-indigo-50/85 md:flex">
        {[
          ["how", "How it works"],
          ["setup", "Setup"],
          ["pricing", "Pricing"],
          ["questions", "FAQ"],
        ].map(([id, title]) => (
          <a key={id} href={"/#" + id} className="hover:text-white">
            {title}
          </a>
        ))}
      </nav>
      <Button variant="outline" className="border-white/25 bg-white/10 hover:bg-white/20 hover:text-white" asChild>
        <a href="/app">
          Open app <ArrowUpRight />
        </a>
      </Button>
    </header>
  );
}
function Footer() {
  return (
    <footer className="bg-night text-white">
      <div className={cn(shell, "flex items-center justify-between py-8")}>
        <Brand small />
        <a className="text-sm text-indigo-100 hover:underline" href="/privacy">
          Privacy
        </a>
      </div>
    </footer>
  );
}
const details = [
  [
    LockKeyhole,
    "Key in the code to run the fix",
    "PageOut reads four digits for one saved fix. Enter them on the keypad within a minute. A voice in the background saying “yes” can’t change production.",
  ],
  [
    CheckCircle2,
    "Stay on for the result",
    "PageOut checks the service from outside. You’ll hear whether it passed three checks in a row or the incident is still open.",
  ],
  [
    PhoneForwarded,
    "Bring in the next person",
    "If you don’t pick up, PageOut tries the next person. Say “hand off” mid-call and they’ll hear what you found and tried.",
  ],
  [
    FileText,
    "Wake up to a written record",
    "The incident keeps the conversation, checks and approvals. Copy the summary for your team and go back to bed.",
  ],
] as const;
const setupIcons = [BellRing, BookOpen, Wrench, Users];
export function Home({ data, error }: { data?: Workspace; error: string }) {
  const start = data?.phone ? "/app#create" : browserHref;
  return (
    <>
      <main>
        <div className="relative isolate overflow-hidden bg-night text-white">
          <img
            src="/nightfall.webp"
            alt=""
            fetchPriority="high"
            className="absolute inset-0 -z-20 size-full object-cover object-[72%_bottom]"
          />
          <div className="absolute inset-0 -z-10 bg-linear-to-b from-night/90 via-night/50 to-transparent lg:bg-linear-to-r lg:from-[#06091c]/95 lg:via-[#080d26]/62 lg:to-transparent" />
          <Header />
          <div
            className={cn(
              shell,
              "grid items-center gap-8 pt-6 pb-16 sm:pt-14 lg:min-h-[min(840px,calc(100svh-88px))] lg:grid-cols-[1.13fr_1fr] lg:gap-6 lg:pt-10 lg:pb-24",
            )}
          >
            <div className="mx-auto w-full max-w-[590px] lg:mx-0">
              <p className="mb-6 inline-flex items-center gap-2 text-sm font-medium tracking-tight text-indigo-200">
                <AudioLines className="size-[18px]" />
                Voice incident response
              </p>
              <h1 className="font-display text-[clamp(2.35rem,10.7vw,4.6rem)] leading-[1.09] font-bold tracking-[-.059em] lg:text-[clamp(3.2rem,5vw,4.55rem)]">
                Answer the page.
                <br />
                <span className="text-[#bebcff]">Fix it on the call.</span>
              </h1>
              <p className="mt-5 mb-6 max-w-[475px] sm:mt-6 sm:mb-8 text-[17px] leading-[1.6] tracking-[-.012em] text-indigo-50/90 sm:text-[19px]">
                PageOut calls the engineer on duty, explains what broke and answers questions. Key in a code to run the fix your team
                already approved.
              </p>
              <Sample dark phone={data?.phone} />
              <Notice className="mt-3 max-w-md">{error}</Notice>
            </div>
            <Showcase />
          </div>
        </div>
        <section ref={scrollToSection} id="how" className={cn(shell, "py-20 sm:py-28")}>
          <div className="grid items-center gap-10 lg:grid-cols-[.85fr_1fr] lg:gap-20">
            <div>
              <h2 className={heading}>
                Press 4 to acknowledge.
                <br />
                Then what?
              </h2>
              <p className={intro}>
                You still have to find your laptop and work out what changed. With PageOut, you can ask while it checks the impact.
              </p>
              <p className={intro}>
                Ask what you’d ask a teammate. Interrupt whenever you like. Answers come from your runbook, release log and live checks.
              </p>
            </div>
            <div className="grid gap-6 rounded-[24px] bg-[#f3f4fc] p-5 sm:p-8">
              {qa.map(([q, a]) => (
                <div key={q} className="grid justify-items-end gap-3 text-sm leading-6">
                  <strong className="w-fit rounded-2xl rounded-br-sm bg-white px-4 py-2 font-medium shadow-panel">{q}</strong>
                  <p className="flex items-start gap-3 justify-self-start pr-4 text-slate-700">
                    <img src="/favicon.svg" alt="PageOut" className="size-6" />
                    {a}
                  </p>
                </div>
              ))}
            </div>
          </div>
          <div className="mt-16 grid gap-8 border-t pt-12 sm:grid-cols-2 lg:grid-cols-4">
            {details.map(([Icon, title, body]) => (
              <article key={title}>
                <Icon className="mb-5 size-6 text-primary" />
                <h3 className="text-lg font-semibold tracking-tight">{title}</h3>
                <p className="mt-2 text-[15px] leading-6 text-muted-foreground">{body}</p>
              </article>
            ))}
          </div>
        </section>
        <section ref={scrollToSection} id="setup" className="bg-[#f5f6fb]">
          <div className={cn(shell, "grid gap-12 py-20 lg:grid-cols-2 lg:py-24")}>
            <div>
              <h2 className={heading}>Start with one service</h2>
              <p className={intro}>Keep your current pager running while you try PageOut on one alert.</p>
              <Button size="lg" className="mt-7" asChild>
                <a href={start}>
                  {data?.phone ? "Create a workspace" : "Try a browser call"}
                  <ArrowRight />
                </a>
              </Button>
            </div>
            <ol className="grid gap-7">
              {steps.map(([title, body], i) => {
                const Icon = setupIcons[i]!;
                return (
                  <li key={title} className="flex gap-4">
                    <div className="grid size-11 shrink-0 place-items-center rounded-xl border bg-white text-primary shadow-panel">
                      <Icon className="size-5" />
                    </div>
                    <div>
                      <h3 className="font-semibold tracking-tight">{title}</h3>
                      <p className="mt-1 text-[15px] leading-6 text-muted-foreground">{body}</p>
                    </div>
                  </li>
                );
              })}
            </ol>
          </div>
        </section>
        <section ref={scrollToSection} id="pricing" className={cn(shell, "py-20 sm:py-24")}>
          <h2 ref={scrollToSection} id="price" className={cn(heading, "mx-auto max-w-[620px] text-center")}>
            Pay for the people who carry the pager
          </h2>
          <p className={cn(intro, "mx-auto text-center")}>Both plans are free during early access. We’ll tell you before that changes.</p>
          <div className="mx-auto mt-10 grid max-w-3xl gap-5 md:grid-cols-2">
            {["Free", "Team"].map((name, i) => (
              <article key={name} className={cn("flex flex-col gap-5 rounded-2xl border p-7 shadow-panel", i && "bg-night text-white")}>
                <h3 className="font-semibold">{name}</h3>
                <div className="flex items-baseline gap-2">
                  <strong className="text-[40px] font-semibold tracking-[-.05em]">{i ? "$20" : "$0"}</strong>
                  {i === 1 && <span className="text-xs">per person on call, per month</span>}
                </div>
                <p className={cn("mb-2 grow text-sm leading-6", i ? "text-indigo-100" : "text-muted-foreground")}>
                  {i
                    ? "Unlimited services and 60 call minutes per person, shared across the team. Extra minutes are $0.15."
                    : "One service, two people on call and 30 call minutes a month."}
                </p>
                <Button asChild size="lg" variant={i ? "default" : "outline"}>
                  <a href={start}>
                    {!data?.phone ? "Try a browser call" : i ? "Create a workspace" : "Start free"}
                    <ArrowRight />
                  </a>
                </Button>
              </article>
            ))}
          </div>
        </section>
        <section ref={scrollToSection} id="questions" className={cn(shell, "grid gap-10 border-t py-16 lg:grid-cols-[.65fr_1fr] lg:py-24")}>
          <h2 ref={scrollToSection} id="faq" className={heading}>
            Questions
          </h2>
          <Accordion type="single" collapsible>
            {questions.map(([q, a]) => (
              <AccordionItem key={q} value={q!}>
                <AccordionTrigger className="py-5 text-[16px] tracking-tight">{q}</AccordionTrigger>
                <AccordionContent className="text-[15px] leading-6 text-muted-foreground">{a}</AccordionContent>
              </AccordionItem>
            ))}
          </Accordion>
        </section>
        <section className="relative isolate overflow-hidden bg-night text-white">
          <img src="/nightfall.webp" alt="" loading="lazy" className="absolute inset-0 -z-20 size-full object-cover object-[50%_78%]" />
          <div className="absolute inset-0 -z-10 bg-linear-to-r from-night/95 via-night/70 to-night/25" />
          <div className={cn(shell, "py-20 sm:py-24")}>
            <h2 className={cn(heading, "max-w-[530px]")}>Take the call before you need it</h2>
            <p className="mt-4 mb-8 text-indigo-100">Try a three-minute call about a broken checkout.</p>
            <Button size="lg" className="bg-white text-night hover:bg-indigo-100" asChild>
              <a href={data?.phone ? "/app?sample=1#sample" : browserHref}>
                {data?.phone ? "Take a sample call" : "Talk in the browser"} <ArrowRight />
              </a>
            </Button>
          </div>
        </section>
      </main>
      <Footer />
    </>
  );
}
const policies = [
  [
    Radio,
    "Sample and verification calls",
    "We use your number for the call you request and keep a scrambled identifier to enforce daily limits. Press 9 to stop future sample and verification calls. We use that identifier to remember your choice. Your team can still page you on a verified number.",
  ],
  [
    Users,
    "Workspaces",
    "We store your team’s names, encrypted phone numbers, services, runbooks and incidents. People you invite can read and change workspace data. Invite links work once and expire after a day. We use a first-party cookie to keep you signed in.",
  ],
  [
    AudioLines,
    "Calls",
    "We keep a written transcript with the incident. We don’t keep the audio. Approval codes are masked in the record. Keep private information out of your runbook and spoken questions.",
  ],
  [
    ShieldCheck,
    "Who else handles this",
    "Twilio carries calls and turns speech into text and back. Anthropic’s Claude model uses alert details, notes, check results and conversation text to answer questions. Saved credentials are encrypted and used only when contacting the address you set.",
  ],
  [
    CalendarClock,
    "Contact and deletion",
    <>
      To leave a workspace, ask a teammate to remove you under On call. Incident records stay with the team. If you’re the only member or
      need a copy or deletion of a record, email{" "}
      <a className="text-primary underline underline-offset-2" href="mailto:mark@nowotarski.dev">
        mark@nowotarski.dev
      </a>
      . Include the incident number for record requests.
    </>,
  ],
] as const;
export function Privacy() {
  return (
    <>
      <div className="bg-night">
        <Header />
      </div>
      <main className="mx-auto max-w-3xl px-6 py-14 sm:py-20">
        <h1 className={heading}>Privacy</h1>
        <div className="mt-9 divide-y border-t">
          {policies.map(([Icon, title, body]) => (
            <section key={title} className="flex gap-4 py-7">
              <Icon className="mt-1 size-5 text-primary" />
              <div>
                <h2 className="mb-2 text-lg font-semibold tracking-tight">{title}</h2>
                <p className="text-[15px] leading-7 text-muted-foreground">{body}</p>
              </div>
            </section>
          ))}
        </div>
      </main>
      <Footer />
    </>
  );
}
