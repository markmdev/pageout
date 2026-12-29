import { useCallback, useRef, useState, type FormEvent, type KeyboardEvent, type RefObject } from "react";
import { ApiError, BridgeUnreachable, sendTestAlert, type TestAlert, type TransportKind } from "../api.ts";
import { briefingStep } from "../incidentCopy.ts";

export type ConnectIntent = "source" | "test";

type ConnectProps = { intent: ConnectIntent | null; transport: TransportKind | null; onClose(): void; onCreated(incidentId: string): void };

const SEVERITIES: TestAlert["severity"][] = ["sev1", "sev2", "sev3", "sev4", "sev5"];
const DEFAULT_SEVERITY: TestAlert["severity"] = "sev3";
const COPIED_FOR_MS = 2000;

const REFUSED: Record<string, string> = {
  open_test_limit: "You have as many test alerts open as PageOut allows. Answer one, hand it off and take the handoff, then send another.",
  invalid_service_name: "Start with a letter or number. Use letters, numbers, spaces, dots, dashes or underscores, up to 63 characters.",
  invalid_alert_json: "Paste one Alertmanager alert with labels and a name or summary. Use a v4 webhook payload or an API array.",
  single_alert_required: "Paste one firing alert at a time, without truncated alerts.",
  not_firing: "Choose an alert that is currently firing.",
  invalid_context: "Use up to 8,000 characters of plain text or Alertmanager JSON.",
  invalid_summary: "Keep the summary to one line of 200 characters or fewer.",
};

function sendFailure(failure: unknown): string {
  if (failure instanceof BridgeUnreachable) return "PageOut could not be reached. Check your connection and send it again.";
  if (failure instanceof ApiError) return REFUSED[failure.code] ?? `The test alert was not accepted (${failure.code}). Send it again in a moment.`;
  return `The test alert was not sent${failure instanceof Error ? ` (${failure.message})` : ""}. Send it again in a moment.`;
}

const webhookCommand = (origin: string): string =>
  [
    `BODY='{"version":"4","status":"firing","alerts":[{"status":"firing","labels":{"alertname":"HighErrorRate","service":"payments-api","severity":"sev2"},"annotations":{"summary":"Card payments are timing out"},"startsAt":"2027-01-01T00:00:00Z","fingerprint":"payments-api-high-error-rate"}]}'`,
    "TS=$(date +%s)",
    `SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$ALERT_HMAC_SECRET" -r | cut -d' ' -f1)`,
    `curl -X POST ${origin}/api/alerts/ingest \\`,
    `  -H "content-type: application/json" \\`,
    `  -H "x-pageout-signature: t=$TS,v1=$SIG" \\`,
    `  -d "$BODY"`,
  ].join("\n");

export function PasteAlert({ onCreated }: { onCreated(id: string): void }) {
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft.trim() || sending) return;
    setSending(true);
    try {
      const { incidentId } = await sendTestAlert({ context: draft.trim() });
      setDraft("");
      onCreated(incidentId);
    } catch (failure) {
      setError(sendFailure(failure));
    } finally {
      setSending(false);
    }
  };
  return (
    <form className="paste" onSubmit={submit}>
      <label htmlFor="alert-context">Discuss your alert on a call</label>
      <textarea id="alert-context" rows={3} value={draft} onChange={(event) => { setDraft(event.target.value); setError(""); }}
        placeholder="Paste Alertmanager JSON or runbook notes…" aria-describedby="context-help" spellCheck={false} />
      <p id="context-help">Use sample data only. Questions can send these notes to the AI model.</p>
      {error && <p className="callnote" role="alert">{error}</p>}
      <button disabled={!draft.trim() || sending}>{sending ? "Opening…" : "Open incident"} <span aria-hidden="true">→</span></button>
    </form>
  );
}

function TestAlertForm({ onCreated, serviceRef }: { onCreated(incidentId: string): void; serviceRef: RefObject<HTMLInputElement | null> }) {
  const [sending, setSending] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (sending) return;
    const fields = new FormData(event.currentTarget);
    setSending(true);
    setRefusal(null);
    sendTestAlert({
      serviceName: String(fields.get("serviceName")).trim(),
      summary: String(fields.get("summary")).trim(),
      severity: fields.get("severity") as TestAlert["severity"],
    }).then(
      ({ incidentId }) => onCreated(incidentId),
      (failure: unknown) => {
        setSending(false);
        setRefusal(sendFailure(failure));
      },
    );
  };

  return (
    <form className="connect-form" onSubmit={submit} data-testid="test-alert-form">
      <label>
        <span>Service name</span>
        <input ref={serviceRef} name="serviceName" required maxLength={63} placeholder="payments-api" autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="off" />
      </label>
      <label>
        <span>Summary</span>
        <input name="summary" required maxLength={200} placeholder="Card payments are timing out" autoComplete="off" />
      </label>
      <fieldset>
        <legend>Severity</legend>
        <div className="connect-sev">
          {SEVERITIES.map((severity) => (
            <label key={severity}>
              <input type="radio" name="severity" value={severity} defaultChecked={severity === DEFAULT_SEVERITY} />
              <span>{severity.toUpperCase()}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <button className="connect-send" type="submit" aria-disabled={sending} data-testid="test-alert-send">
        {sending ? "Sending" : "Send test alert"}
      </button>
      {refusal ? (
        <p className="callnote" role="alert" data-testid="test-alert-refused">
          {refusal}
        </p>
      ) : (
        <p className="connect-note">It opens as an incident only this browser can see. Nothing is called until you answer it.</p>
      )}
    </form>
  );
}

function CopyCommand({ text, buttonRef }: { text: string; buttonRef: RefObject<HTMLButtonElement | null> }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef(0);
  const copy = () => {
    window.clearTimeout(timer.current);
    Promise.resolve()
      .then(() => navigator.clipboard.writeText(text))
      .then(
        () => {
          setState("copied");
          timer.current = window.setTimeout(() => setState("idle"), COPIED_FOR_MS);
        },
        () => setState("failed"),
      );
  };
  return (
    <div className="connect-copy">
      <button ref={buttonRef} onClick={copy} data-testid="copy-webhook">
        {state === "copied" ? "Copied" : "Copy"}
      </button>
      <span role="status">{state === "failed" ? "Copying was blocked. Select the command instead." : ""}</span>
    </div>
  );
}

export function Connect({ intent, transport, onClose, onCreated }: ConnectProps) {
  const open = intent !== null;
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const serviceRef = useRef<HTMLInputElement | null>(null);
  const copyRef = useRef<HTMLButtonElement | null>(null);
  const dialogKeys = (event: KeyboardEvent<HTMLDialogElement>) => {
    // WHY: the call's keypad listens on the document, so digits typed in this dialog would be keyed on the call.
    event.stopPropagation();
    if (event.key !== "Tab") return;
    const first = closeRef.current;
    const last = copyRef.current;
    if (first && last && event.target === (event.shiftKey ? first : last)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  };
  const sync = useCallback(
    (dialog: HTMLDialogElement | null) => {
      if (!dialog) return;
      if (intent !== null && !dialog.open) {
        dialog.showModal();
        if (intent === "test") serviceRef.current?.focus();
      }
      if (intent === null && dialog.open) dialog.close();
    },
    [intent],
  );
  const command = webhookCommand(location.origin);

  return (
    <dialog className="sheet connect" ref={sync} onKeyDown={dialogKeys} onClose={(event) => open && !event.currentTarget.open && onClose()} onClick={(event) => event.target === event.currentTarget && onClose()} aria-labelledby="connect-title" data-testid="connect">
      {open && (
        <div className="sheetin">
          <header className="sheethead">
            <h2 id="connect-title">Connect alert source</h2>
            <button ref={closeRef} className="close" onClick={onClose} aria-label="Close">
              <svg viewBox="0 0 14 14" aria-hidden="true">
                <path d="M2.5 2.5l9 9M11.5 2.5l-9 9" />
              </svg>
            </button>
          </header>
          <div className="sheetbody">
            <section className="connect-block" aria-labelledby="connect-test">
              <h3 id="connect-test">Send a test alert</h3>
              <TestAlertForm onCreated={onCreated} serviceRef={serviceRef} />
            </section>
            <section className="connect-block" aria-labelledby="connect-webhook">
              <h3 id="connect-webhook">
                Webhook intake <small>Self-hosted</small>
              </h3>
              <p>
                On a PageOut you host, alerts arrive by signed webhook. Sign with that deployment&rsquo;s <code>ALERT_HMAC_SECRET</code>; without the secret, send a test alert instead.
              </p>
              <dl className="connect-facts">
                <div>
                  <dt>Endpoint</dt>
                  <dd>
                    <code>POST /api/alerts/ingest</code>
                  </dd>
                </div>
                <div>
                  <dt>Body</dt>
                  <dd>Alertmanager webhook, version 4</dd>
                </div>
                <div>
                  <dt>Signature</dt>
                  <dd>
                    <code>x-pageout-signature: t=…,v1=…</code>
                  </dd>
                </div>
              </dl>
              <pre className="connect-code" tabIndex={0} aria-label="Signed webhook request" data-testid="webhook-command">
                {command}
              </pre>
              <CopyCommand text={command} buttonRef={copyRef} />
            </section>
            <section className="connect-block" aria-labelledby="connect-does">
              <h3 id="connect-does">What PageOut does</h3>
              <ol className="connect-steps">
                <li>{briefingStep(transport)}</li>
                <li>Records their acknowledgment.</li>
                <li>Hands off to the next responder.</li>
              </ol>
              <p>
                Checks and fixes come from a service runbook. <code>checkout-service</code> ships with one; any other service gets the briefing, acknowledgment and handoff.
              </p>
            </section>
          </div>
        </div>
      )}
    </dialog>
  );
}
