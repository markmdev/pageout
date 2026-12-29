import { useCall } from "./shared-hooks/useCall.ts";
import { ArrowRight, CircleCheck, Grid3X3, Headphones, Mic, MicOff, Phone, PhoneOff, Send } from "lucide-react";
import { Back, Copy, type PageProps } from "./Controls.tsx";
import { Wave } from "./Home.tsx";
import { api, clock, problem } from "./api.ts";
export function IncidentPage({ data, initial, auto, reload }: PageProps & { initial?: string; auto: boolean }) {
  const {
    id,
    record,
    error,
    offline,
    connected,
    feed,
    busy,
    pad,
    toggle,
    mute,
    muteCall,
    voice,
    local,
    stage,
    start,
    act,
    remain,
    lines,
    log,
    speak,
    onCall,
    fail,
  } = useCall({
    data,
    initial,
    auto,
    reload,
  });
  const service = data.services?.find((s) => s.id === data.incidents.find((i) => i.id === id)?.serviceId);
  const closed = record?.stage === "resolved" || record?.stage === "handed_off";
  const showCall =
    (!closed || (!data.team && record?.handoff && record.stage !== "handed_off")) && !data.incidents.find((i) => i.id === id)?.superseded;
  const suggestions = data.team
    ? ["What changed?", ...(service?.requests.map((r) => r.name) ?? []), "Hand off"]
    : ["What changed?", "Is it the database?", "Roll it back.", "Hand off"];
  return (
    <>
      <Back />
      <div className="pagehead">
        <h1>{record?.title ?? "Opening call…"}</h1>
        <small>{id}</small>
        {id && record && data.team && !closed && (
          <button
            data-testid="resolve"
            onClick={async () => {
              if (!confirm("Mark " + id + " resolved? This stops paging and cancels pending approvals.")) return;
              try {
                await api("workspace/resolve", { id });
                reload();
              } catch (error) {
                fail(problem(error));
              }
            }}
          >
            <CircleCheck />
            Resolve incident
          </button>
        )}
      </div>
      {!id && error && (
        <>
          <p role="alert">{error}</p>
          <button onClick={stage}>Try again</button>
        </>
      )}
      {offline && <p role="alert">Updates paused. Reconnecting…</p>}
      {id && (
        <div className="recordGrid">
          <article className="record">
            {record && (
              <>
                <div
                  data-testid="state"
                  data-stage={record.stage}
                  data-recovered={record.recovered && !offline}
                  className={"status " + (closed ? "good" : "")}
                >
                  {closed ? <CircleCheck /> : <span className="dot" />}
                  {offline ? "Updating…" : record.status}
                </div>
                {record.recovered && (
                  <>
                    <h2>{record.service} is back</h2>
                    {record.after && (
                      <p>
                        {record.after.errors} of {record.after.requests} orders failed after the rollback.
                      </p>
                    )}
                  </>
                )}
                {record.before && (
                  <>
                    <h3>{record.recovered ? "Before the fix" : "What’s happening"}</h3>
                    <p>
                      {record.before.errors} of {record.before.requests} orders failed.
                    </p>
                  </>
                )}
                {record.released && (
                  <>
                    <h3>What changed</h3>
                    <p>Version {record.released} was the latest release when the alert arrived.</p>
                  </>
                )}
                {record.finding && (
                  <>
                    <h3>What PageOut found</h3>
                    <p>{record.finding}</p>
                  </>
                )}
                {record.stage === "verifying" && (
                  <div className="checking">
                    <b>Checking {record.service}</b>
                    <progress value={record.count} max="3" />
                    {record.count} of 3 passed
                  </div>
                )}
                {record.stage === "verify_failed" && <p>Recovery isn’t confirmed. Ask PageOut to check again or hand off.</p>}
                {record.stage === "apply_failed" && <p>Check the service before trying another fix.</p>}
                <div className="group">Timeline · UTC {!closed && <Copy value={record.summary}>Copy summary</Copy>}</div>
                {record.timeline.map((r, i) => (
                  <div className="event" key={i}>
                    <time>{clock(r.at)}</time>
                    {r.text}
                  </div>
                ))}
                {record.transcript.length > 0 && (
                  <>
                    <div className="group">Transcript</div>
                    {record.transcript.map((line, i) => (
                      <div className="speech" key={i}>
                        <b>{line.actor}</b> {line.text}
                      </div>
                    ))}
                  </>
                )}
              </>
            )}
          </article>
          <div className="callbox">
            {onCall ? (
              <>
                <div className="calling">
                  <Wave />
                  <b>PageOut</b>
                  <div className="callbuttons">
                    <button
                      aria-pressed={mute}
                      onClick={() => {
                        voice.current?.mute?.(!mute);
                        muteCall(!mute);
                      }}
                    >
                      {mute ? <MicOff /> : <Mic />}
                      {mute ? "Unmute" : "Mute"}
                    </button>
                    <button data-testid="keypad" aria-pressed={pad} onClick={() => toggle(!pad)}>
                      <Grid3X3 />
                      Keypad
                    </button>
                    <button data-testid="hangup" onClick={() => act("hangup")}>
                      <PhoneOff />
                      Hang up
                    </button>
                  </div>
                </div>
                {!connected && <small role="status">Reconnecting live updates…</small>}
                {record?.pending && (
                  <div className="pending">
                    <b>{record.pending.name}</b>
                    <p>{record.pending.rejected ? "That didn’t match. Nothing changed. " : ""}Key in the code you heard, then press #.</p>
                    Expires in {Math.floor(remain / 60)}:{String(remain % 60).padStart(2, "0")}
                  </div>
                )}
                <div ref={log} className="livelog" data-testid="live">
                  {lines.slice(-5).map((l) => (
                    <div key={l.id}>
                      <b>{l.kind === "caller" ? "You" : "PageOut"}</b> {l.text}
                    </div>
                  ))}
                </div>
                {pad ? (
                  <>
                    <div className="keyline">{"•".repeat(feed.entry.length)}</div>
                    <div className="keypad">
                      {[..."123456789*0#"].map((d) => (
                        <button key={d} data-key={d} onClick={() => act("dtmf", { digits: d })}>
                          {d}
                        </button>
                      ))}
                    </div>
                  </>
                ) : (
                  <>
                    <small>Try asking</small>
                    <div className="prompts">
                      {suggestions.map((q, i) =>
                        local ? (
                          <button disabled={mute} data-prompt={i} onClick={() => speak(q)} key={q}>
                            {q}
                          </button>
                        ) : (
                          <span key={q}>“{q}”</span>
                        ),
                      )}
                    </div>
                    {local && (
                      <form
                        className="local"
                        onSubmit={(e) => {
                          e.preventDefault();
                          speak(String(new FormData(e.currentTarget).get("line")));
                          e.currentTarget.reset();
                        }}
                      >
                        <input name="line" aria-label="Your question" placeholder="Ask PageOut…" disabled={mute} required />
                        <button aria-label="Send" disabled={mute}>
                          <Send />
                        </button>
                      </form>
                    )}
                  </>
                )}
              </>
            ) : record && showCall ? (
              <>
                <h3>
                  {record.handoff && !data.team
                    ? "Take the next call as Priya"
                    : record.current
                      ? record.current + " is on the call"
                      : "Take the call"}
                </h3>
                <p>
                  {record.handoff && !data.team
                    ? "Hear the briefing from the other side."
                    : "Ask what changed, run a check or hand off to a teammate."}
                </p>
                <button className="dark" data-testid="browser" onClick={start} disabled={busy}>
                  <Headphones />
                  {busy ? "Connecting…" : "Talk in the browser"}
                </button>
                {data.team && data.phone && (
                  <button
                    onClick={async () => {
                      try {
                        const r = await api<{ called: string | null }>("workspace/callback", { id });
                        if (!r.called) fail("We couldn’t place another call.");
                      } catch (e) {
                        fail(problem(e));
                      }
                    }}
                  >
                    <Phone />
                    Call me back
                  </button>
                )}
              </>
            ) : record ? (
              <>
                <h3>Summary</h3>
                <p data-testid="summary">{record.summary}</p>
                <Copy value={record.summary}>Copy summary</Copy>
                {!data.team && (
                  <a href="#sample">
                    Start another call <ArrowRight />
                  </a>
                )}
              </>
            ) : null}
            {error && <div role="alert">{error}</div>}
          </div>
        </div>
      )}
    </>
  );
}
