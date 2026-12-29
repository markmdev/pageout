# PageOut

[![CI](https://github.com/markmdev/pageout/actions/workflows/ci.yml/badge.svg)](https://github.com/markmdev/pageout/actions/workflows/ci.yml)

PageOut gives the on-call responder a briefing for the incident they open. They can ask about attached runbook notes or Alertmanager data, acknowledge the alert and hand it off. The included checkout sandbox also supports a lock diagnosis and one keypad-approved rollback, followed by independent verification.

Built for the Twilio Voice AI Hackathon with Twilio Conversation Relay and the Voice JavaScript SDK.

## Run locally

Use Node 24.2 or newer and Docker. The default setup uses typed calls, local Postgres and fixed rules. It needs no provider accounts and costs $0.

```sh
npm ci
npm run setup     # generates local secrets in .env once
npm run db:up     # Postgres 16 on 127.0.0.1:55432
npm start         # builds the page, resets the sandbox and stages checkout
```

Open [PageOut](http://127.0.0.1:4100/). On desktop, **Incidents** keeps the queue beside the selected incident. On a phone, choose a row and use **← Incidents** to return. Each row has its own URL, call and incident ledger. Stop the stack with Ctrl+C. `npm run db:down` removes the local database.

## Connect an alert source

**Ask about your own alert.** Paste runbook notes, a v4 webhook payload with one firing alert, or an Alertmanager API array with one active alert on the first screen, then choose **Open incident** and **Answer the page**. Use sample data without secrets. The server stores the notes with the incident. When a model is configured, questions can send the notes, service, summary, severity and conversation to that model. It has no tools on this call. The local rules router can read a short excerpt.

For example, paste the following and ask which region to check. You can also ask about the escalation path in your notes. Say “Hand off” when you want to leave the briefing for the next responder.

```json
{"version":"4","alerts":[{"status":"firing","labels":{"service":"Media worker","alertname":"QueueHigh","severity":"sev2","region":"eu-west-2"},"annotations":{"summary":"Video processing is delayed","description":"Check the oldest job before restarting the queue."}}]}
```

**Send a one-line alert.** Open **Connect alert source**, enter a service name, a one-line summary and a severity, then choose **Send test alert**. PageOut signs the alert on the server and opens it in this browser. Choose **Answer the page**, then **Acknowledged.** and **Hand off.** in the local simulator. The alert stays open. Choose **Take the handoff** and let the briefing finish. The alert then moves to **History** as **Handed off**. Recovery is still unknown.

- Test alerts belong to the sending browser’s cookie. Each browser can have five open at once. A slot opens when the secondary responder takes a handoff and hears the full briefing.
- Sending a test alert makes no call. A test alert never runs checks or changes a service, even if you enter `checkout-service`.
- For automation, `POST /api/alerts/test` accepts JSON such as `{"serviceName":"media-worker","summary":"Video queue stalled","severity":"sev2"}`. You can also send `{"context":"Queue stalled\nCheck the oldest job."}` or pass the payload as a JSON string in `context`. The limit is 8,000 characters. Keep the response cookie for subsequent requests. Valid severities are `sev1` through `sev5`.

**Use a signed webhook on your own deployment.** Open **Connect alert source** and copy the command under **Webhook intake**. Set `ALERT_HMAC_SECRET` in the sender’s environment to the same secret used by your server. Keep it out of browser code. The example uses curl and OpenSSL.

1. Send one firing alert per Alertmanager v4 payload to `POST /api/alerts/ingest`. PageOut reads the first alert. Supply a fingerprint, `labels.alertname`, `labels.service` and an optional `annotations.summary`.
2. Compute the lowercase hex HMAC-SHA256 of the Unix timestamp in seconds, a literal dot and the exact request body. Set `x-pageout-signature` to `t=<seconds>,v1=<hex>`. The server accepts timestamps within five minutes.
3. A new fingerprint returns HTTP 201 and an incident ID. Repeating it returns HTTP 200 with the same ID. Webhook incidents appear in the shared queue. Only the shared `checkout-service` uses the sandbox runbook.

## Walk through checkout

1. Open the failing checkout incident (INC-419 on a fresh setup with the included recording) and select **Answer the page**.
2. **Barge in** during the briefing to check the Postgres locks. Ask for a rollback. A proposal and its countdown appear alongside the keypad.
3. Try a spoken approval or a wrong code. The release stays put. Key the code from the call, then press `#`. Use `*` to clear an entry.
4. Watch the release switch and the three probe windows complete. After recovery, hand off and choose **Take the handoff** for a fresh call. **Open a new incident** stages the fault again.

**Inspect** shows the locks, proposal binding, voice budget, Relay events and incident ledger. **Receipts** opens on the selected incident once it has had a call or a rollback. Before then, it opens on the recorded proof if available. Choose the tab with the live incident ID to follow its measurements, refused approvals, call reservations and planner usage. During a call you can return from Receipts or hang up there.

Open **INC-418** under **History** to read the stored before-and-after counts, call events and handoff without starting a call. Its receipt describes that run only. When a new checkout fault starts, prior runs retain their own verification results in History, including any missed windows.

## What the sandbox measures

Release `v2.14.2` holds a Postgres table lock. Checkouts waiting behind it time out with HTTP 503. On request the bridge reads `pg_stat_activity`, `pg_locks` and `pg_blocking_pids()` to identify the blocker.

A rollback proposal expires after 60 seconds. A four-digit code entered on the same live call can approve `rollback_checkout` once. The bridge refuses and logs spoken digits, spoken approval, caller-ID claims, prompt injection and HTTP approval attempts. The code binds the proposal to a call. It does not authenticate the caller.

A separate probe sends uncached `POST /checkout` requests at a fixed rate and checks `GET /version` before and after each window. By default recovery requires three passing 10-second windows with at least 100 requests each, under 1% errors, p99 below 150 ms and the expected release at both ends. An interrupted probe leaves recovery unverified.

## Two transports

| | Local Sandbox Bridge | Twilio |
|---|---|---|
| When | No `TWILIO_*` values set | Six required Voice SDK values set (`TWILIO_PHONE_NUMBER` optional for PSTN dial-in) |
| Voice | Simulated: typed Conversation Relay frames over a real WebSocket, signed TwiML webhooks, no audio | Conversation Relay over the phone network or the Voice JS SDK |
| Cost | $0 | Twilio usage |

The pickup button identifies the call type. A half-filled Twilio configuration refuses to start. On Twilio the caller hears the code. The page and its event stream receive bullets for the code and each keyed digit.

### How a call reaches the bridge on Twilio

Browser calls work without a phone number.

1. **Answer the page** asks the bridge for a short-lived token. The bridge reserves the call's spend before it mints one, and the [Twilio Voice JS SDK](https://www.twilio.com/docs/voice/sdks/javascript) places a real call to a TwiML App.
2. Twilio posts a signed webhook to `/twilio/voice/sdk`. The bridge binds the reservation to that one CallSid and answers with `<Connect><ConversationRelay>`.
3. Speech, interruptions and keypad DTMF arrive on the signed Conversation Relay WebSocket. The page's keypad sends real DTMF on that call with the SDK's `sendDigits`.

See [Conversation Relay](https://www.twilio.com/docs/voice/twiml/connect/conversationrelay) and the [Voice SDK call API](https://www.twilio.com/docs/voice/sdks/javascript/twiliocall). Browser calls bind to the selected incident. An optional PSTN number routes inbound calls to the latest shared checkout incident.

## Call planner

| | Deterministic router | Language model |
|---|---|---|
| When | `ANTHROPIC_API_KEY` empty (the default) | `ANTHROPIC_API_KEY` set |
| Turns | Fixed rules in code | Claude Haiku 4.5 (`claude-haiku-4-5-20251001`) by default, streamed, cut off by an interrupt |
| Cost | $0 | Real tokens, under the `PAGEOUT_LLM_CAP_USD` cap kept in Postgres |

Alerts without attached notes use fixed rules for acknowledgment and handoff. For checkout, the model can call `inspect_locks`, `get_incident_status`, `propose_rollback`, `reverify_recovery` and `prepare_handoff`. The bridge handles refusals before contacting the model and keeps the keypad code out of the model’s input. Only the keypad can approve the change.

If the model fails or the budget runs out, the bridge uses the rules router. **Receipts** separates the configured model from its actual request count, token usage, latency and spend. To change models, set `PAGEOUT_LLM_MODEL` and update `PAGEOUT_LLM_INPUT_USD_PER_MTOK` and `PAGEOUT_LLM_OUTPUT_USD_PER_MTOK` to match.

## Run on Render Free with Neon Postgres 18

Use a dedicated sandbox database in the same region as the web service. Build with `npm ci --include=dev && npm run build`, start with `npm run start:hosted`, and check `/api/config`. Set `BRIDGE_HOST=0.0.0.0` on Render only. The bridge takes Render's `PORT` and the other three services stay on loopback.

Set `DATABASE_ADMIN_URL`, `CHECKOUT_DATABASE_URL` and `BRIDGE_DATABASE_URL` to direct Neon connections for the database owner, `checkout_app` and `pageout_app`. Supply separate random secrets for `CHECKOUT_ADMIN_SECRET` and `ALERT_HMAC_SECRET`. Set `RESET_IF_EMPTY=1` to seed once and reuse the database on wake. Once seeded, `SKIP_DB_RESET=1` also skips the check and lets you remove the admin URL. Without either setting the stack resets the database.

Open the page and wait for the incident before calling. [Render Free can take about a minute to wake](https://render.com/docs/free#spinning-down-on-idle).

## Run on Twilio

Set the six required values in `.env` locally or in Render's environment (`TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`, `TWILIO_TWIML_APP_SID`, `PUBLIC_BASE_URL`) and optionally `TWILIO_PHONE_NUMBER` for PSTN dial-in, then point the TwiML App at `PUBLIC_BASE_URL/twilio/voice/sdk` (and the Twilio number's voice webhook at `PUBLIC_BASE_URL/twilio/voice` if configured). Use the service's public HTTPS origin on Render or an HTTPS tunnel to port 4100 locally.

## Tests

```sh
npm run typecheck
npm test          # server suite on real Postgres 16, then the page's unit tests
npx playwright install chromium
npm run e2e       # queue, alerts, calls, receipts, layout, outages and overlapping calls
npm run verify    # runs the verification script and rewrites the stored receipt
```

Run tests on a disposable database. Stop `npm start` before `npm test` or `npm run e2e`. Both reset the sandbox. For `npm run verify`, start a clean stack in a separate terminal with `npm run stack:clean -w @pageout/server`.

GitHub Actions runs typecheck, build, server and web tests, then the alert and layout Playwright specs. The test count shown in **Receipts** comes from the server suite.

## Layout

```
packages/server   checkout service, probe, storefront traffic, the bridge, the local call simulator
packages/web      incident queue, call controls and receipts (React, TypeScript, Vite)
```

## Limits

The simulator sends typed Relay frames over a WebSocket. It cannot measure audio, speech recognition or latency at the caller’s ear. The stored browser call does not establish phone network or physical keypad behavior. The checkout runbook operates on the isolated sandbox only.

MIT licensed.
