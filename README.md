# PageOut

[![CI](https://github.com/markmdev/pageout/actions/workflows/ci.yml/badge.svg)](https://github.com/markmdev/pageout/actions/workflows/ci.yml)

PageOut answers the page by phone. When checkout starts failing, the on-call picks up a call, interrupts the briefing mid-sentence, asks for the Postgres locks, and approves one rollback on the phone keypad. An independent probe then proves the recovery from outside, and the next responder gets the verified briefing on a fresh call.

Built for the Twilio Voice AI Hackathon on Twilio Conversation Relay and the Twilio Voice JS SDK.

## What is real

- **The fault.** `checkout-service` release `v2.14.2-bad` ships a reconciler that takes a table lock in Postgres. Real checkouts time out behind it and return 503.
- **The diagnosis.** The bridge reads `pg_stat_activity`, `pg_locks` and `pg_blocking_pids()` live when the caller asks.
- **The one allowed change.** An allowlisted, idempotent `rollback_checkout`. It applies only after an out-of-band keypad confirmation: a 4-digit code keyed on the live call, bound to that call and that proposal, single use, expiring after 60 seconds. Spoken digits, a spoken yes while a code is pending, caller ID, a prompt injection and an HTTP POST from the web page are all refused and logged. `*` clears the digits keyed so far.
- **The verification.** A separate probe service sends real `POST /checkout` requests at a fixed rate with no caching and reads `GET /version` before and after each window. Recovery needs three clean 10-second windows.
- **Call control.** Twilio signatures on every webhook and on the WebSocket upgrade, spend reserved in Postgres before a call is answered, `<Reject/>` as the first verb when there is no room, and a hard call time limit.

Keypad confirmation is a signal on one call for one proposal. It is not identity and not a second factor.

## Two transports

| | Local Sandbox Bridge | Twilio |
|---|---|---|
| When | No `TWILIO_*` values set | Six required Voice SDK values set (`TWILIO_PHONE_NUMBER` optional for PSTN dial-in) |
| Voice | Simulated: typed Conversation Relay frames over a real WebSocket, signed TwiML webhooks, no audio | Conversation Relay over the phone network or the Voice JS SDK |
| Cost | $0 | Twilio usage |

The page always shows which one is running. A half-filled Twilio configuration refuses to start. On Twilio the keypad code is spoken to the caller only: the page and its event stream get bullets for the code and for every keyed digit.

### How a call reaches the bridge on Twilio

The hosted demo takes browser calls only. It has no phone number, so the page shows none.

1. **Call from this browser** asks the bridge for a short-lived token. The bridge reserves the call's spend before it mints one, and the [Twilio Voice JS SDK](https://www.twilio.com/docs/voice/sdks/javascript) places a real call to a TwiML App.
2. Twilio posts a signed webhook to `/twilio/voice/sdk`. The bridge binds the reservation to that one CallSid and answers with `<Connect><ConversationRelay>`.
3. Speech, interruptions and keypad DTMF arrive on the signed Conversation Relay WebSocket. The page's keypad sends real DTMF on that call with the SDK's `sendDigits`.

Conversation Relay is the voice integration. The Voice JS SDK is only the way in, the route [Twilio's tutorial](https://www.twilio.com/en-us/blog/developers/tutorials/product/voice-ai-conversationrelay-twilio-voice-sdk) uses to reach Conversation Relay without a phone number. Setting `TWILIO_PHONE_NUMBER` adds PSTN dial-in through `/twilio/voice` into the same Conversation Relay session code, and the page then shows the number under the call button.

## The planner

| | Deterministic router | Language model |
|---|---|---|
| When | `ANTHROPIC_API_KEY` empty (the default) | `ANTHROPIC_API_KEY` set |
| Turns | Fixed rules in code | Claude Haiku 4.5 (`claude-haiku-4-5-20251001`) by default, streamed, cut off by an interrupt |
| Cost | $0 | Real tokens, under a hard `PAGEOUT_LLM_CAP_USD` cap (default $10) kept in Postgres |

The model is optional and never holds the approval. Before it is called, code refuses prompt injection, spoken digits, a spoken yes and caller-ID claims. It gets five tools, all read or propose: `inspect_locks`, `get_incident_status`, `propose_rollback`, `reverify_recovery`, `prepare_handoff`. None can confirm or execute a rollback, and the keypad code is spoken by the server and never sent to the model. At the cap, or if the model API fails, the turn falls back to the deterministic router. Receipts show which planner ran, the model, the host that served it, its time to first token, tokens and spend.

`PAGEOUT_LLM_MODEL` picks another model; set `PAGEOUT_LLM_INPUT_USD_PER_MTOK` and `PAGEOUT_LLM_OUTPUT_USD_PER_MTOK` to its prices so the cap stays honest.

## Run it locally

Needs Node 24.2 or newer and Docker.

```sh
npm install
npm run setup     # writes .env with fresh local secrets
npm run db:up     # Postgres 16 on 127.0.0.1:55432
npm start         # builds the page, starts four services, stages the fault
```

Open http://127.0.0.1:4100/. Click **Call from this browser**, then walk it:

1. **Barge in** while the bridge is still talking. It stops and checks the locks.
2. Say **“OK, roll back.”** The hazard-striped card shows the one proposal and its countdown, and the keypad appears.
3. Try the refusals: say the digits, say yes, key a wrong code. Nothing changes.
4. Key the code, then `#`. The release switches and three probe windows run.
5. Hand off, then **Call in as Secondary Responder** for the briefing.
6. Open **Receipts** for the probe numbers, the approvals your run refused, latency and spend reservations. It stays reachable during a call: the call bar there keeps **Hang up** and the way back.

The bridge shows each piece when it matters: the keypad at proposal time, the probe windows once verification starts. **Inspect** opens the raw Postgres locks, the keypad binding, call admission, Relay notes and the incident ledger at any point.

**Restage the fault** opens a new incident so the walk can be repeated. `npm run db:down` removes the database.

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
npm run e2e       # headless walk of the whole incident, then outages and overlapping calls on a stack it breaks itself, at desktop and phone size
npm run verify    # scripted end-to-end run; rewrites the recorded receipt
```

GitHub Actions runs `npm run typecheck`, `npm run build` and `npm test` on every push to `main` and every pull request, against the same Postgres container that `compose.yaml` starts locally. The test count on the Receipts page comes from that suite.

`npm test`, `npm run e2e` and `npm run verify` reset the database, so stop `npm start` first. `npm run verify` needs a clean stack: `npm run stack:clean -w @pageout/server`.

## Layout

```
packages/server   checkout service, probe, storefront traffic, the bridge, the local call simulator
packages/web      the Incident Bridge page and the Receipts page (React, TypeScript, Vite)
```

## Not proven yet

- PSTN phone-network audio and a physical phone handset keypad. The live hosted demo and its recorded verification run (`INC-418`) run real WebRTC browser audio, Twilio speech-to-text/text-to-speech, Conversation Relay WebSockets, live Claude Haiku 4.5 tool calling on `api.anthropic.com`, and real DTMF via the Twilio Voice JS SDK, not over a carrier phone number.
- Caller-heard latency.
- Scope is one isolated checkout service and one Postgres. No customer systems, no claim of production safety.

MIT licensed.
