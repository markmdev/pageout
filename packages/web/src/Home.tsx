import { usePreview, useDial } from "./shared-hooks/workspace.ts";
import { useState, type ReactNode } from "react";
import {
  ArrowRight,
  ArrowUpRight,
  AudioLines,
  BatteryFull,
  Check,
  CircleCheck,
  Grid3X3,
  Headphones,
  LockKeyhole,
  MicOff,
  Phone,
  PhoneCall,
  PhoneMissed,
  Plus,
  Radio,
  Signal,
  Volume2,
  Wifi,
} from "lucide-react";
import { api, problem, type Workspace } from "./api.ts";

export function Brand() {
  return (
    <a className="brand" href="/">
      <img src="/favicon.svg" width="32" height="32" alt="" />
      PageOut
    </a>
  );
}
export function Wave() {
  return (
    <span className="wave" aria-hidden>
      {Array.from({ length: 39 }, (_, i) => (
        <i key={i} style={{ height: 4 + Math.pow(Math.sin(i * 0.42), 2) * (13 + 25 * Math.sin(i * 0.21) ** 2), animationDelay: -i * 0.179 + "s" }} />
      ))}
    </span>
  );
}
function Footer() {
  return (
    <footer className="shell">
      <Brand />
      <a href="/privacy">Privacy</a>
    </footer>
  );
}
function Header() {
  return (
    <header className="shell">
      <Brand />
      <nav>
        <a href="/#how">How it works</a>
        <a href="/#setup">Setup</a>
        <a href="/#price">Price</a>
      </nav>
      <a className="btn light" href="/app">
        Open app <ArrowUpRight />
      </a>
    </header>
  );
}

export function Sample({ phone, compact = false }: { phone?: string | null; compact?: boolean }) {
  const [number, setNumber] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [dial, setDial] = useState<{ code: string; id: string; incidentId: string } | null>(null);
  useDial(dial, () => setDial(null), setError);
  const browser = (
    <a className={"btn " + (phone ? "outline" : "primary")} href="/app?sample=1#browser">
      <Headphones />
      Talk in the browser
    </a>
  );
  return (
    <div className={"sample " + (compact ? "compact" : "")}>
      {dial ? (
        <div className="confirm" role="status">
          When you answer, key in <b>{dial.code.split("").join(" ")}</b>
        </div>
      ) : (
        phone && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              setError("");
              try {
                setDial(await api("workspace/call", { purpose: "sample", phone: number }));
              } catch (e) {
                setError(problem(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            <label>
              <Phone />
              <input
                autoComplete="tel"
                type="tel"
                aria-label="Your phone number"
                value={number}
                placeholder="Your phone number"
                onChange={(e) => setNumber(e.target.value)}
                required
              />
            </label>
            <button className="primary" disabled={busy}>
              {busy ? "Calling…" : "Call my phone"}
              <ArrowRight />
            </button>
          </form>
        )
      )}
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        {browser}
        {!phone && !compact && (
          <a href="/app" className="more">
            Explore the app <ArrowRight />
          </a>
        )}
      </div>
      {!compact && <small>Try a three-minute call about a broken checkout.</small>}
      {phone && <small>By pressing Call my phone, you agree to a sample call using an AI voice. We use your number only for this call.</small>}
    </div>
  );
}

function Preview() {
  const step = usePreview();
  return (
    <div className={"preview step" + step} aria-label="Sample checkout call">
      <svg className="ripples" viewBox="0 0 640 610" aria-hidden>
        {Array.from({ length: 26 }, (_, i) => (
          <ellipse key={i} cx="333" cy="298" rx={132 + i * 11} ry={133 + i * 8} transform="rotate(-36 333 298)" fill="none" stroke="currentColor" opacity={0.55 - i * 0.019} />
        ))}
      </svg>
      <div className="device">
        <div className="system">
          <b>3:01</b>
          <i />
          <Signal />
          <Wifi />
          <BatteryFull />
        </div>
        <div className="portrait">
          <AudioLines />
        </div>
        <b>PageOut</b>
        <span>0:{["24", "42", "58"][step]}</span>
        <Wave />
        <div className="controls">
          <div>
            <MicOff />
            Mute
          </div>
          <div>
            <Grid3X3 />
            Keypad
          </div>
          <div>
            <Volume2 />
            Audio
          </div>
        </div>
        <div className="redphone">
          <Phone />
        </div>
        <i className="homebar" />
      </div>
      <div className="livecard">
        <div className="cardtop">
          <img src="/favicon.svg" alt="" width="24" />
          Checkout <span className={step === 2 ? "positive" : "negative"}>{step === 2 ? "Recovered" : "Open"}</span>
        </div>
        <small>Failed orders</small>
        <strong>
          {step === 2 ? "0" : "81"} <span>of {step === 2 ? "330" : "110"}</span>
        </strong>
        <div className="bars">
          {Array.from({ length: 48 }, (_, i) => (
            <i
              key={i}
              style={{
                height: i < 7 || (step === 2 && i > 25) ? 3 : 10 + Math.abs(Math.sin(i * 0.33)) * 22 + Math.abs(Math.sin(i * 1.17)) * 25,
              }}
            />
          ))}
        </div>
        <div className="caption" key={step}>
          {step === 0 ? (
            <>
              <Radio />
              Errors started after 2.14.2
            </>
          ) : step === 1 ? (
            <>
              <LockKeyhole />
              Waiting for the code
            </>
          ) : (
            <>
              <CircleCheck />
              Three checks passed
            </>
          )}
        </div>
      </div>
      <div className="quote" key={step}>
        <AudioLines />
        {["“Checkout is failing. Want me to roll it back?”", "“Key in the code, then pound. You’ve got a minute.”", "“Checkout’s back. Every order went through.”"][step]}
      </div>
    </div>
  );
}

const questions = [
  ["Do we have to replace our current pager?", "No. Send PageOut alerts for one service and leave everything else running while you try it."],
  ["What can it change?", "Only the fixes you’ve saved. Each fix needs a new code. PageOut can’t write commands."],
  ["What if it gets something wrong?", "Ask which check or runbook it used. It can’t start a fix on its own, whatever anyone says on the call."],
  ["What if nobody answers?", "PageOut tries your on-call list up to three times, subject to call limits. The incident stays open and shows who was called and when."],
  ["Will it ring if my phone is on silent?", "Save PageOut as a contact and let it through. On iPhone, edit the contact, tap Ringtone and turn on Emergency Bypass."],
  ["What if the line is noisy?", "Interrupt or ask PageOut to repeat itself. Approval always happens on the keypad."],
  ["What does the AI model see?", "The alert, your runbook, check results and the conversation. Phone numbers, approval codes and saved keys stay out of the model request."],
  ["Do you record calls?", "We keep a written transcript with the incident. We don’t keep the audio."],
  ["Which countries can it call?", "The US and Canada. You can also take a call in the browser."],
  ["Which languages does it speak?", "English."],
];
const qa = [
  ["Did something just ship?", "The release log shows version 2.14.2 went out just before the first errors. Before that, checkout was on 2.14.1."],
  ["Is it the database?", "I just checked. A job that came with 2.14.2 is locking the products table. Three orders are waiting behind it."],
  ["Will rolling back lose any orders?", "The runbook doesn’t say, and I don’t have a check for that. Want me to call Priya?"],
];
const steps = [
  ["Send it your alerts", "Paste the address and token into Alertmanager, or post from a script."],
  ["Add the runbook", "Paste the one you have and add your health check and release log."],
  ["Add a fix", "Point PageOut at the rollback your team already uses."],
  ["Say who’s on call", "Invite your teammates, set the order and send a test page."],
];
function Feature({ title, body, children }: { title: string; body: string; children: ReactNode }) {
  return (
    <article className="feature">
      <div>
        <h2>{title}</h2>
        <p>{body}</p>
      </div>
      <div className="example">{children}</div>
    </article>
  );
}

export function Home({ data }: { data?: Workspace }) {
  const start = data?.phone ? "/app#create" : "/app?sample=1#browser";
  return (
    <main className="site">
      <div className="night">
        <Header />
        <section className="hero shell">
          <div className="pitch">
            <h1>
              Answer the page.
              <br />
              <em>Fix it on the call.</em>
            </h1>
            <p>
              PageOut phones whoever’s on call, tells them what broke and what changed, and answers their questions. When they key in the code,
              it runs the fix your team already approved.
            </p>
            <Sample phone={data?.phone} />
          </div>
          <Preview />
        </section>
      </div>
      <div className="shell">
        <section id="how" className="section">
          <h2>
            Press 4 to acknowledge.
            <br />
            Then what?
          </h2>
          <p>
            Most pages read out an alert name and hang up. You still have to find the laptop and work out what changed. PageOut has already
            looked by the time you say hello.
          </p>
          <div className="two">
            <article>
              <PhoneMissed />
              The usual page<blockquote>“Critical alert. Checkout error rate. Press 4 to acknowledge. Press 6 to resolve.”</blockquote>
            </article>
            <article className="night">
              <AudioLines />
              PageOut
              <blockquote>
                “Hi Sam, it’s PageOut. Checkout is failing. 81 of the last 110 orders got an error, starting right after version 2.14.2 went out.
                Ask me anything, or say ‘roll back’.”
              </blockquote>
            </article>
          </div>
        </section>
        <section className="section conversation">
          <h2>Ask what you’d ask a teammate</h2>
          <p>Interrupt whenever you like. PageOut answers from your runbook, release log and live checks.</p>
          {qa.map(([q, a]) => (
            <div key={q}>
              <strong>{q}</strong>
              <span>
                <AudioLines />
                {a}
              </span>
            </div>
          ))}
        </section>
        <Feature
          title="Nothing runs until you key in the code"
          body="PageOut reads you four digits for one specific fix. Key them in within a minute and it runs, once. Saying “yes” doesn’t count."
        >
          <span>
            <LockKeyhole />
            Roll checkout back to 2.14.1
          </span>
          <div className="digits">
            <b>•</b>
            <b>•</b>
            <b>•</b>
            <b />
          </div>
          <small>Key in the code, then #. Expires in 0:42</small>
        </Feature>
        <Feature
          title="Then it checks that the fix worked"
          body="PageOut tests the service from outside, three times in a row. You’ll hear that orders are going through, or that the incident is still open."
        >
          <span>
            Before <b>81 of 110 orders failed</b>
          </span>
          <span>
            After <b>0 of 330 orders failed</b>
          </span>
          <span className="good">
            <CircleCheck />
            Checkout is back
          </span>
        </Feature>
        <Feature
          title="If you don’t pick up, it calls the next person"
          body="You choose the order and how long each phone rings. Voicemail doesn’t count. Say “hand off” mid-call and PageOut tells the next person what you found and tried."
        >
          <span>
            <i className="avatar">S</i> Sam{" "}
            <b>
              <PhoneMissed />
              Didn’t answer
            </b>
          </span>
          <span>
            <i className="avatar">P</i> Priya{" "}
            <b className="good">
              <PhoneCall />
              On the call
            </b>
          </span>
        </Feature>
        <Feature
          title="It’s all written down by morning"
          body="Each incident keeps what was said, what was checked, who approved the fix and when the service came back. Copy the summary for your team and go back to bed."
        >
          <span>
            03:00 <b>Alert received</b>
          </span>
          <span>
            03:03 <b>Priya approved the rollback</b>
          </span>
          <span>
            03:04{" "}
            <b className="good">
              <Check />
              Three checks passed
            </b>
          </span>
        </Feature>
        <section className="section" id="setup">
          <h2>Start with one service</h2>
          <div className="four">
            {steps.map(([q, a], i) => (
              <article key={q}>
                <i>{i + 1}</i>
                <h3>{q}</h3>
                <p>{a}</p>
              </article>
            ))}
          </div>
          <a className="btn dark" href={start}>
            {data?.phone ? "Create a workspace" : "Try a browser call"} <ArrowRight />
          </a>
        </section>
        <section className="section" id="price">
          <h2>Pay for the people who carry the pager</h2>
          <p>Both plans are free during early access. We’ll tell you before that changes.</p>
          <div className="two prices">
            {["Free", "Team"].map((p, i) => (
              <article key={p}>
                <h3>{p}</h3>
                <strong>{i ? "$20" : "$0"}</strong>
                {i ? " per person on call, per month" : ""}
                <p>
                  {i
                    ? "Unlimited services and 60 call minutes per person, shared across the team. Extra minutes are $0.15."
                    : "One service, two people on call and 30 call minutes a month."}
                </p>
                <a className="btn dark" href={start}>
                  {!data?.phone ? "Try a browser call" : i ? "Create a workspace" : "Start free"} <ArrowRight />
                </a>
              </article>
            ))}
          </div>
        </section>
        <section className="section faq">
          <h2>Questions</h2>
          <div>
            {questions.map(([q, a]) => (
              <details key={q}>
                <summary>
                  {q}
                  <Plus />
                </summary>
                <p>{a}</p>
              </details>
            ))}
          </div>
        </section>
      </div>
      <div className="night">
        <section className="shell section end">
          <h2>Take the call before you need it</h2>
          <Sample phone={data?.phone} />
        </section>
        <Footer />
      </div>
    </main>
  );
}
export function Privacy() {
  return (
    <main className="site">
      <div className="night">
        <Header />
      </div>
      <section className="privacy section shell">
        <h1>Privacy</h1>
        <h3>Sample calls</h3>
        <p>
          We use your number to place the call you request. PageOut keeps a scrambled identifier for call limits. Press 9 at the start of a call
          and we keep that identifier to prevent further calls.
        </p>
        <h3>Workspaces</h3>
        <p>
          We store your team’s names, encrypted phone numbers, services, runbooks and incidents. People you invite can read and change workspace
          data. Invite links work once and expire after a day. We use a first-party cookie to keep you signed in.
        </p>
        <h3>Calls</h3>
        <p>
          We keep a written transcript with the incident. We don’t keep the audio. Approval codes are masked in the record. Keep private
          information out of your runbook and spoken questions.
        </p>
        <h3>Contact and deletion</h3>
        <p>
          To leave a workspace, ask a teammate to remove you under On call. This deletes your membership and ends your access. Incident records
          stay with the team. For a copy or deletion of a record, contact the person who runs your PageOut installation and give them the
          incident number.
        </p>
        <h3>Who else handles this</h3>
        <p>
          Twilio carries calls and turns speech into text and back. Anthropic’s Claude model uses alert details, notes, check results and
          conversation text to answer questions. Saved credentials are encrypted and used only when contacting the address you set.
        </p>
      </section>
      <Footer />
    </main>
  );
}
