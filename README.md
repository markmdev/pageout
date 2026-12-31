# PageOut

PageOut phones the engineer on call, explains what broke, answers questions and runs a saved fix when they key in a code. Then it checks whether the service recovered.

[Hosted app](https://pageout.onrender.com) · [CI](https://github.com/markmdev/pageout/actions/workflows/ci.yml)

![PageOut and a sample call about checkout](docs/pageout.png)

The [hosted app](https://pageout.onrender.com) runs `main`. Dial **+1 775-264-7889** and press **1**, or choose **Talk in the browser**. We haven’t yet measured live phone calls or Claude Haiku 5.5 performance on the hosted app.

## Try it

To have PageOut call you, select **Call my phone**, then enter the four digits shown on screen. That first code verifies your number. The same call continues into checkout.

Ask “What changed?”, “Is it the database?” and “Roll it back.” PageOut reads a new code. Enter it on the keypad followed by #. You can interrupt, ask it to repeat or say “hand off”. When the checks finish, copy the summary from the incident.

## What happens on a team

1. An Alertmanager webhook opens one incident per firing fingerprint for the selected service.
2. PageOut checks health and calls the scheduled responder. It tries the next person on voicemail, silence or a missed call.
3. The responder can ask about the runbook and releases or say the name of a saved read-only check.
4. A saved fix requires a code on the same live call. The model has no way to supply that code.
5. PageOut closes the incident after verified recovery or a matching Alertmanager resolution. A teammate can also choose **Resolve incident** or say “I fixed it” on the call. A returning alert can page again.
6. Saying “hand off” starts another phone call with the recent findings and actions. The team keeps the timeline, masked transcript and summary.

## How Twilio powers it

| Voice feature | Use |
| --- | --- |
| [Calls API](https://www.twilio.com/docs/voice/api/call-resource) | Outbound alerts, escalation, handoff and number verification. Completion callbacks and a deadline sweep handle missed calls. |
| [Answering machine detection](https://www.twilio.com/docs/voice/answering-machine-detection) | Synchronous detection stops voicemail from taking the page. A person still has to respond. |
| [Gather](https://www.twilio.com/docs/voice/twiml/gather) | Press 9 to stop sample and verification calls. On a team page, speak or press 1 to answer. |
| [Voice JavaScript SDK](https://www.twilio.com/docs/voice/sdks/javascript/twiliocall) | Browser audio, mute, hangup and keypad. A short-lived token reserves capacity for one call. |
| [Conversation Relay](https://www.twilio.com/docs/voice/twiml/connect/conversationrelay) | Real-time speech and interruption events, partial prompts, turn detection and DTMF. Signed WebSocket upgrades and signed webhooks bind the session to an admitted call. |

The browser transport has prior live use. The new outbound, inbound and voicemail flows have local signed-webhook and WebSocket coverage with a mock Calls API. Carrier behavior, recognition accuracy and physical keypad delivery remain unmeasured.

## Architecture

```mermaid
flowchart LR
  A[Alertmanager or deploy job] -->|HTTPS and Bearer token| P[PageOut]
  P -->|Calls API| T[Twilio Voice]
  T <--> C[Phone or browser]
  T <-->|Conversation Relay| P
  P <-->|Read-only context and streaming replies| L[Claude Haiku 5.5]
  P <-->|Incidents, schedules, calls and approvals| D[(PostgreSQL)]
  P -->|Saved GET or approved POST| S[Team service]
  P -->|Independent checks| H[Health endpoint]
```

The Node 24 TypeScript server owns authorization, call state, customer requests and recovery. The React and Vite client reads incident records and follows live events. PostgreSQL holds each proposal and the incident history across restarts. The sample uses a real checkout service, traffic generator and separate HTTP load generator. A sample begins only when a caller requests it. A database job holds a products-table lock after the bad release. The sample rollback switches to the previous release, stops the blocker and warms checkout connections.

## Turn-taking and interruptions

Conversation Relay uses `interruptible="any"`, `reportInputDuringAgentSpeech="any"`, `partialPrompts`, `turnDetection` and `dtmfDetection`. A final prompt starts work. Interruptions cancel streaming and invalidate queued speech. The server requests speaker and token playback events and waits for quiet before ending a handoff. Partial model replies can remain in conversation history. The transcript reflects text exchanged with Twilio, without a guarantee that every word reached the listener. There is no measured ear-to-ear latency or audio interruption time.

## Model

The default is [claude-haiku-5-5](https://platform.claude.com/docs/en/models/haiku-5-5/migration-guide), with thinking disabled, a 420-token reply limit and at most four steps. The server reserves budget in Postgres before sending a request. Without a model key, on early upstream failure or when budget runs out, deterministic responses are available. An explicit refusal gets a short spoken fallback.

The sample tools read locks, read incident status, prepare a proposal, retry verification or prepare a handoff. Customer questions use a reference-only request with no tools. The server matches named checks and fixes separately. Saved keys, phone fields and keypad input are excluded from model context. Filtering free text is imperfect. Keep credentials and personal information out of notes and speech.

## Approval

Each four-digit code expires after 60 seconds. A row lock binds consumption to the proposal, incident, call, role and session. Three wrong codes cancel it. A new call clears an outstanding proposal. Removing or replacing a fix cancels its pending approvals. The new action needs a fresh proposal and keypad confirmation. An approved fix must finish running before it can be edited.

Spoken numbers, a spoken “yes”, a caller-ID claim, a request to bypass approval and HTTP approval cannot run a fix. Replaying a consumed code has no effect. The saved POST receives an idempotency key. A code confirms a decision by someone holding the phone. It cannot prove the identity of that person.

## Checking recovery

PageOut checks a service’s health when the group arrives and again immediately before requesting a fix. An accepted request can start asynchronous work. PageOut waits ten seconds between checks and looks for three consecutive successes within five attempts. Set `PAGEOUT_RECOVERY_INTERVAL_MS` to change the delay (minimum one second). A passing or unavailable pre-fix check leaves recovery unconfirmed even if every later check succeeds. Choose a URL that reflects the failure your users experience.

For checkout, three consecutive 10-second windows must each contain at least 100 requests, fewer than 1% errors, p99 below 150 ms and the expected release before and after the window. The production thresholds are unchanged. Some isolated logic tests use shorter windows and a higher latency threshold to avoid testing runner load.

| Date | Host and model | Observation |
| --- | --- | --- |
| 29 Dec 2026 | Local macOS, PostgreSQL 17.6, Chromium, simulated voice, no model | 81 of 150 failed before rollback. After one keypad approval, 0 of 450 failed. The three p99s were 2.7, 4.8 and 4.6 ms. |
| 29 Dec 2026 | Render and Neon, prior Haiku 4.5 deployment | 3 of 4 passed. One missed at 198 ms. |
| 20 Dec 2026 | Render and Neon, Haiku 4.5, INC-418 | 81 of 110 failed before and 0 of 330 after. Window p99s were 101, 6.5 and 6.3 ms. Approval to rollback took 455 ms, recovery took 31.8 seconds. |
| Dec 2026 | Render and Neon, earlier build, per-run model use unconfirmed | INC-409 through 415 missed in 7 of 7 runs, with worst p99s from 204 to 3,129 ms. INC-416 and 417 both passed at 103 and 102 ms. |
| Dec 2026 | Local, earlier build, per-run model use unconfirmed | 5 of 5 passed, worst p99 20 ms. |

The prior hosted total was 6 passes in 14 runs. Connection warm-up has local evidence only. The December 20 call used five model requests with 6,104 input and 249 output tokens and median server first-token latency of 409 ms. Those measurements belong to Haiku 4.5. No results here establish hosted recovery with the new build.

## When things fail

- With `applicationReconnect`, a dropped socket can rejoin the same live session without extending the code deadline. A new call requires a new approval.
- Voicemail and silence advance the call order. A connected browser call takes ownership of the team page and stops outstanding phone attempts. A single page runs for up to three rounds. A multi-alert notification creates distinct incidents and shares a single round of calls, with one attempt per responder. If the lead clears while ringing, that same call and the remaining order follow the next open alert. Picking up any alert in the group in a browser stops the phone rotation. Call caps can stop the sequence earlier.
- A lost fix response is ambiguous. PageOut leaves the incident open and avoids automatic replay. Check the service before intervening.
- An interrupted verification is marked incomplete on restart. A failed verification can be retried on the call without repeating the fix.
- If the service or Twilio is unavailable, escalation can fail. Keep another route for critical alerts.

## Security and privacy

Phone verification, passwordless sign-in and invitations use one voice challenge. Invitations are single-use and expire in a day. Members share read and write access within their workspace. The session cookie is HTTP-only and same-site. Sign-in is only as safe as control of the phone number.

Use the service-specific address and token from Services. The same Bearer token authorizes its release log. For example, set the token through your secret manager and add a receiver to [Alertmanager](https://prometheus.io/docs/alerting/latest/configuration/).

```yaml
receivers:
  - name: pageout
    webhook_configs:
      - url: https://your-host.example/api/hooks/SERVICE_ID/alerts
        http_config:
          authorization:
            type: Bearer
            credentials_file: /run/secrets/pageout
```

The signed sample intake still checks a timestamped HMAC. Customer requests require public HTTPS on port 443, with no embedded credentials, query string or redirects. Every request validates all DNS answers and pins a validated address for the TLS connection. Use a read-only GET for checks and a JSON POST for fixes. Credentials, payloads and member phone numbers are encrypted with AES-256-GCM using a key derived from the installation secret. Keep `ALERT_HMAC_SECRET` stable. Replacing it without migrating stored credentials will invalidate them.

Outbound calls are limited to standard US and Canadian numbers. Use a trusted reverse proxy that sets the forwarded address and protocol.

PageOut stores transcript text and incident events, not audio. Sample and verification calls retain a keyed digest of the number for limits and opt-outs. A verified team page is exempt from that opt-out. The service stores team information until administrative removal. Read [Privacy](https://pageout.onrender.com/privacy) in the running app.

## Cost

| Setting | Default | What it limits |
| --- | --- | --- |
| `PAGEOUT_DAILY_PHONE_USD` | $3 | Outbound calls over a rolling 24 hours. **Call my phone** and verification calls share one allowance. Team pages have a separate allowance of the same size. |
| `PAGEOUT_PUBLIC_POOL_USD` | $6.51 | Active reservations plus charges settled in the past 24 hours for browser samples, dial-ins and **Call my phone** samples that connect to Conversation Relay. |
| `PAGEOUT_PUBLIC_CONCURRENCY` | 2 | Simultaneous public call reservations, including unused browser tokens until they expire. The sample checkout itself runs one incident at a time. |

PageOut reserves the estimated maximum cost before dialing. Busy, failed and unanswered calls release unused funds. Voicemail keeps a short call estimate. Every outbound attempt counts toward the 24-hour limits of six per number (`PAGEOUT_CALLS_PER_NUMBER`) and twelve per visitor (`PAGEOUT_CALLS_PER_VISITOR`). Team pages count separately from sample and verification calls for both limits. Provider charges and taxes may differ. Team calls use the reserved pool for voice admission. Model requests have their own cap.

Estimated US rates in December 2026 from [Twilio Voice pricing](https://www.twilio.com/en-us/voice/pricing/us) are $0.014 per outbound minute, $0.0085 inbound, $0.004 browser and $0.07 for Conversation Relay. Answering machine detection adds $0.0075 per call. Three outbound minutes with Relay and detection cost about $0.26 before model use and taxes. [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing) for Haiku 5.5 is $0.10 per million input tokens through 100,000 prompt tokens and $0.50 per million output tokens. Accounting keeps fractional microdollars.

The Free and Team plans are free during early access. The advertised Team price is $20 per person on call per month. Billing is not enabled.

## Run it

Use Node 24.2 or newer and Docker Compose. Use a disposable database. Local startup and test commands recreate the schema and generate two million sample orders.

```sh
npm ci
npm run setup
npm run db:up
npm start
```

Open [the local app](http://127.0.0.1:4100/). With empty provider settings you can type into the local voice simulator and use the keypad without an account. Team sign-in needs a phone-enabled installation. The tests exercise it locally with a mock provider.

For Twilio, configure the account SID, auth token, API key SID and secret, TwiML application SID and public HTTPS origin using the names in `.env.example`. Set the TwiML application's voice URL to POST `/twilio/voice/sdk`. The browser works without a number. For PSTN, set `TWILIO_PHONE_NUMBER` to an owned E.164 number and set its incoming voice webhook to POST `/twilio/voice`. The Calls API receives callback URLs per call. Allow WebSocket upgrades on `/relay`. Optional model access uses `ANTHROPIC_API_KEY`. Check for old explicit model and pricing overrides on upgrades.

Use an always-on server for paging. For the existing hosted stack, build with `npm ci --include=dev && npm run build` and run `npm run start:hosted`. Configure separate database URLs for the database owner, checkout and PageOut roles. **Set `RESET_IF_EMPTY=1` for the seeded installation or `SKIP_DB_RESET=1` for an initialized database before starting.** Back up first. Startup adds workspace tables, isolates checkout records that predate visitor IDs and replaces the all-time fingerprint constraint with a unique index on open incidents.

**Fix forward after migration.** The previous server needs the old constraint to ingest alerts. Do not start it against the migrated database. To revert, restore the matching pre-upgrade backup and server together. Before restarting, transfer prior reserved-line settings to `PAGEOUT_RESERVED_NUMBERS`, `PAGEOUT_RESERVED_POOL_USD` and `PAGEOUT_RESERVED_CONCURRENCY`. Check explicit model and pricing overrides against the defaults above. Without `TWILIO_PHONE_NUMBER` the browser sample stays available and phone signup stays hidden.

## Tests

Stop the running stack first. Tests use generated services, local PostgreSQL, a mock Calls API, signed webhooks, real WebSockets and an Anthropic stream stub.

```sh
npm run typecheck
npm run build
npm test
npx playwright install chromium
npm run e2e
```

The suites check grouped alerts, retries, workspace isolation, voicemail, opt-out, handoff, the outbound and inbound phone paths, approval privacy, once-only execution, outage handling and recovery. Playwright operates the built app. No provider account is used by CI.

## Development history

Repository history begins December 17, 2026. The checkout service, live voice transport, approval and recovery workflow, team paging, workspace and web app were built during December.

## Limits

The customer request flow has been tested with generated fixtures. Live PSTN, the latest model, always-on hosting, end-to-end voice timing and customer production environments still require validation. An installation runs one shared sample checkout at a time. English is the supported call language.

## License

[MIT](LICENSE)
