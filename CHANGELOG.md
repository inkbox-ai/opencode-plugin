# Changelog

## 0.2.37 (unreleased)

Require Inkbox SDK 0.7.67 for consistent SMS consent errors and model selection.

## 0.2.36 (unreleased)

- Keep the original reply address for reminders scheduled from a direct email. Let subagents use the active parent turn’s model while keeping concurrent sessions separate.

## 0.2.35 (unreleased)

- Choose sender-only delivery for final email replies with `inkbox_reply_current`. The default remains reply-all.
- A direct reply to the current email counts as the final answer. Use a separate send for progress updates.
- Retry a corrected email after a confirmed rejection. An uncertain send still suppresses automatic follow-ups.

## 0.2.34 (unreleased)

### Added

- Keep hosted conversation history separate from the live request and support scoped replies in isolated turns.

### Fixed

- Recheck the current caller after an acknowledgement conflict so a busy replay key cannot silently drop an incoming task.

- Bound the policy handshake to five seconds, retry a dropped connection once and log successful recovery.

## 0.2.33 (unreleased)

### Added

- Add `INKBOX_REMOTE_TOOLS_EXCLUDE`, a comma-separated list of remote Inkbox tool names to hide. `inkbox_remote_tools` leaves listed tools out, and `inkbox_remote_call` and the contact compatibility tools refuse them. Unset or empty keeps the full catalog.
- When `INKBOX_HOSTED_MODE=1`, list `inkbox_schedule_create`, `inkbox_schedules_list`, `inkbox_schedule_update` and `inkbox_schedule_delete` as tools, so the agent can manage its own schedules without looking them up through `inkbox_remote_tools`.

### Changed

- When Inkbox refuses a model call for an account reason (`included_credits_unavailable`, `included_credits_exhausted`, `spending_limit_reached`, `model_capacity_reserved`, `customer_model_key_rejected` or `customer_credits_exhausted`), reply to the sender once with the matching message from the Inkbox SDK, saying the agent can't reply and what its owner needs to do. An inbound A2A task fails with that message instead of the generic reason. The turn and any hosted delivery still settle as failed, with `model_auth_failed` for a rejected key and `model_quota_exceeded` for every other reason. Other model failures are unchanged, and error text is never sent.
- Require Inkbox SDK 0.7.54.

### Fixed

- Inbound calls now honor the inbound allowlist. When `allowedInboundContactIds` or `allowedUsers` is in effect, an inbound call from a caller it does not admit is refused before the call is answered or a realtime bridge opens, and a caller with no number is refused. Post-call work for a Voice AI call from such a caller is skipped. Outbound calls, and deployments without an allowlist or with `allowAllUsers` (and no contact allowlist), are unchanged. Thanks to Jay Joshi for the report that led to this fix.

## 0.2.32 (unreleased)

- Handle `computer.created`, `computer.started`, `computer.stopped`, `computer.paused`, `computer.resumed`, `computer.failed` and `computer.deleted` events, delivered by a webhook subscription or as a hosted agent trigger. Each computer has its own capture session, keyed on `data.computer_id`, so repeat events for one computer share history and never join a contact's conversation. The turn names the event, computer ID, state and failure category; the agent's text reply is not sent anywhere. A redelivered computer event with the same `id` is not run again. Webhook subscriptions are unchanged.
- An event capture turn (computer, A2A update, external event or delivery-failure recovery) that arrives while the gateway is shutting down is refused instead of silently dropped, so a hosted delivery stays retryable rather than being reported completed with no turn.

## 0.2.31 (unreleased)

- Report a hosted delivery whose turn ended because the model provider refused or could not serve it as failed with a code (`model_quota_exceeded`, `model_auth_failed` or `model_unavailable`) instead of uncertain. The turn's failure code is kept in the gateway journal across restarts. Failures that cannot be classified are reported as before.

## 0.2.30 (unreleased)

- Fail an inbound A2A task with a short generic reason when the agent run fails. Previously the task stayed working with progress updates continuing. Error details are not sent to the caller. Explicit outcomes, cancellation, `[SILENT]`, and ambiguous reply fencing are unchanged.
- Retry that generic failure up to three times if sending it fails, stopping if the gateway shuts down or the task is cancelled during the wait, and only send it when the current run's turn failed, not an older failed turn for the same message.
- Explain both ways to provide `INKBOX_OPENCODE_VAULT_KEY` in the credential and troubleshooting skills, the README, and the "Vault is locked" error: a Secret in the identity's Env vars tab for agents hosted by Inkbox, or a shell export otherwise.

## 0.2.29 (unreleased)

- Wait for Slack voice-note transcripts the same way as MMS, iMessage, and WhatsApp audio, keyed by the received event's `data.message_id`; the Slack subscription now includes `message.transcription_finished`.

## 0.2.28 (unreleased)

### Added
- `INKBOX_DELIVERY_MODE=local`: the gateway listens on 127.0.0.1 only, opens no tunnel, and registers no webhook URL. Signature verification is unchanged.
- Handle `inbound.received` events in local delivery mode. Each verified event is saved to a local queue and acknowledged; work resumes after a restart. Queued events, running scripts and turns, and script retry waits keep the hosted agent awake; pending failure reports do not. Events are deduplicated by `delivery_id`, so a replay runs again. `agent` sources run one turn per event in an `inbound:<source id>` session. Each event that reaches the agent is written to `~/.inkbox/inbound/events/<delivery_id>/`, so a replay never overwrites the files of an earlier delivery: `body` holds the decoded request body (or the script output) and `request.json` the event and delivery IDs, method, query, headers, raw content type and other event metadata. The directory is owner-only and deleted after 7 days by a sweep that runs at startup and hourly. The prompt gives the directory, the signature status, the received time, the media type (without parameters) and the request body size, and always labels the body or script output as untrusted data: a UTF-8 body of up to 4 KiB is shown inline, while a larger or binary one is left in the file and the prompt points to it. If the files cannot be written, the prompt says so and shows the first 64 KiB of a text body instead. A turn still running 30 minutes after it starts is stopped, and reported once the stop has settled; time waiting behind earlier turns does not count. `script` sources run the command with the event on stdin (120-second timeout, at most 4 scripts at once): empty output finishes the event, other output (first 64 KiB) becomes an agent turn, and a failing script runs at most 5 times (retries after 10 s, 30 s, 2 min and 10 min). A script run counts toward the limit before it starts, so a restart never adds a sixth run. An agent turn runs at most once: after a restart the plugin waits for the session queue to finish the same turn instead of starting another, a failed or interrupted turn is reported, never repeated, and a failed turn on script output does not run the script again. A base64 body that decodes to UTF-8 is treated as text. Queue records are synced to disk before an event is acknowledged. The queue holds at most 100 unfinished events and 64 MiB; a new event beyond that is answered with 503 and not acknowledged, so the sender retries it. With `admitVerified`, the 503 is returned before admission, and an admitted event is always queued. A record that cannot be read at startup is kept and retried; only a record that is not valid is discarded. A script that keeps failing or a failed agent turn is reported to Inkbox with the `delivery_id` and the last 2,000 characters of error output; the report is retried with capped backoff while the plugin runs and on every start until a 2xx, a 409 (stale delivery) or any other 4xx except 408 and 429.
- Require `@inkbox/sdk` 0.7.41 or later. In local delivery mode a malformed event is answered with 400 and not acknowledged; outside it these events are acknowledged and ignored.

## 0.2.27 (unreleased)

- Keep reaction outcomes unconfirmed when the response has no receipt ID, including when response parsing tolerates missing fields.
- Exercise the newest supported V2 host in loader checks without silently expanding the declared host-version range.

- Wait for voice-note transcription completion before waking the agent, with a 60-second wait and one bounded message poll before the original-attachment fallback.
- Register transcription completion notifications automatically and label transcripts separately from sender text.

## 0.2.26

### Changed
- Require Inkbox SDK 0.7.39 for durable messaging and remote tool handling.
- Keep remote tool discovery available across long sessions with bounded catalog eviction.
- Retire completed delivery receipts after fourteen days while retaining unresolved outcomes and duplicate protection.
- Exclude settled failures from running work.

## 0.2.25

- Preserve durable admission response bodies and route retries through the admission callback.

## 0.2.24

- Make managed diagnostics use a recent runtime health report instead of terminal signing-key or ordinary webhook settings. Keep standalone checks and report unavailable runtime evidence.

## 0.2.23

- Accept empty MCP continuation input requests through the pinned SDK revision.

- Keep contact and terminal-reply MCP arguments within the advertised schema while retaining durable operation identity and retry receipts.

## 0.2.22

- Retry incomplete live-test call cleanup and verify calls have ended between tests.

## 0.2.21

- Deduplicate incoming message and call-completion retries by event ID even when each delivery has a new request ID.

## 0.2.20 (unreleased)

- Discover and execute current remote tools with complete schemas, native approvals, stable call identity and structured results.
- Omit absent titles and attachment names from V2 tool results so structured remote responses reach the model.
- Route contact aliases through canonical remote tools for claimed identities while preserving admin and unclaimed setup.
- Add explicit final replies for incoming email and direct SMS with durable acceptance and uncertain-outcome protection.
- Retain native background ownership through producer completion, including source-bound follow-up turns and cancellation.
- Expose gateway admission and completion tracking for embedders, including queued bursts and background work.
- Require OpenCode V1 1.17.18 or newer for asynchronous plugin approval; retain the V2 2.0.26–2.0.x contract.
- Require SDK 0.7.38 and use a frozen pnpm source dependency until that SDK release is available.
- Wait briefly for native plugin registration before declaring readiness, without retrying prompt submissions.
- Keep attachment filename sanitization linear for long punctuation sequences.

## 0.2.19 (unreleased)

- Show source-keyed inline reply context with quoted author, text, and attachment metadata; keep optional quote lookup failures nonblocking and preserve incoming conversation order.
- Require the published SDK 0.7.29 for current WhatsApp features.
- Support existing inbound-first WhatsApp groups, native mentions, and sponsored Companion context through native conversation sessions.
- Resolve mention display names in groups and direct messages; retain current-message attention rules and group-scoped permissions for media, reactions, and quoted replies.

- Send new WhatsApp replies as plain chat messages unless a quote is explicitly requested; preserve retained quoted sends during recovery.
- Preserve image and audio attachment types when media downloads use generic headers, including captionless messages.

- Preserve WhatsApp source reply ownership across conversation-ID casing without rewriting retained request payloads; keep uncertain quoted sends fenced and recovery guidance accurate.

- Keep an older WhatsApp reaction from becoming new context after a newer revision for the same sender and message, including after a restart.
- Reject a quoted send with an invalid message id or idempotency key before recording it, so a corrected request can still be sent.
- Keep permission prompts distinct by request while preserving retained delivery keys across restart.
- Scope Stop and Cancel to the requesting conversation and sender; other group commands honor mention mode. Rejected session changes receive an explicit response.
- Preserve incoming text when an attachment is unavailable, and reject oversized replies before delivery.

- Add approved dedicated direct WhatsApp with signed ingress, durable native final replies, original-source permissions, owned media, and stable send recovery.
- Add fifteen WhatsApp tools for direct sends, explicit quoted replies, paginated threads, named/custom reactions and exact reaction receipts; retain, fresh effective-limit reporting, local mark-read, and status-only callbacks without model wakeups.
- Require published SDK 0.7.26 in current-feature and packed native V1/V2 host checks, retaining a historical compatibility lane.

## 0.2.18 (unreleased)

- Updates the SDK to 0.7.19.
- Prevents duplicate automatic email replies after a successful threaded tool send, including recovered turns.
- Fixes V2 diagnostics before the gateway's first startup and preserves completed tool output from V2 history.
- Selects the channel agent during noninteractive setup while preserving custom agent choices.
- Adds an OpenCode V2 entrypoint while retaining the existing V1 entrypoint and minimum supported version.
- Adds V2 gateway sessions, shared-service connections, and native tool approvals.
- Updates generated wrappers for the installed OpenCode version and preserves custom wrappers for manual migration.
- Updates the development source-map dependency to its patched release.

## 0.2.17 (unreleased)

- Delivers actual local Slack attachments with exact native tool/source ownership and durable unknown-outcome protection.
- Adds Slack mrkdwn guidance and code-preserving common-format repairs only for Slack replies.
- Coalesces safe tool progress into optional native task streams or one edited source-bound message; never duplicates uncertain creates.
- Verifies Stop followed by a new message, including restart at the confirmed execution-fence boundary.
- Uses the published SDK 0.7.15 baseline with a compatible range for optional streaming upgrades.

## 0.2.16 (unreleased)

- Adds opt-in Slack setup, six identity-owned tools, signed inbound routing, and channel-wide Companion context with exact source-thread replies.
- Uses inline eyes only for top-level replies and native working/awaiting-input status in Slack subthreads, including approval and shutdown cleanup.
- Ignores unengaged Slack channel chatter, preserves bounded sender-profile context, honors canonical home-workspace allowlists, and marks failed inline replies with an X.
- Verifies native iMessage source/backend support before send checkpoints or uploads; doctor reports read-only channel capability and webhook readiness without claiming delivery.
- Adds opt-in native iMessage replies, durable source admission, bounded first-source bursts, serialized follow-ups, bounded thread reads, and observed-send deduplication.
- Preserves explicitly requested sends to other iMessage recipients or conversations without borrowing the current reply target or suppressing its answer; stale source turns remain fenced.
- Preserves unknown submission/send outcomes without replay. Native execution must be positively fenced before later work can proceed; diagnostics separate liveness from queue readiness.
- Keeps crossed send outcomes inspectable after Stop and retains unsent saved answers across shutdown or feature changes during final reply preparation.
- Releases definite pre-submission failures for later valid work, retains proactive iMessage failures as quiet context, and keeps reactions and compatible message bursts in their native conversation queue.
- Serializes remote approval prompts, preserves control and fresh-message routing, and binds shared-route responses to the prompted author.
- Allocates native prompt IDs at durable submission, after prior native messages, while keeping receipt IDs and uncertain submissions stable across restart.
- Handles current and legacy native permission events and retires owned, unsubmitted approval prompts during shutdown without conflicting with in-flight responses.
- Retains late native permission requests across shutdown and reconciles pending asks only after exact turn ownership is reclaimed, without aborting or replaying accepted work.
- Runs packed native messaging, permission-lifecycle, and cross-process source-owner contracts against both the minimum supported OpenCode 1.15.0 and the latest host.
- Keeps Vault tools optional: metadata remains locked-safe, individual credentials and grants are refreshed, login TOTP seeds are redacted, and the generic credential read requires exact-name enablement.
- Requires published `@inkbox/sdk` 0.7.14. Migrate the default Vault key environment variable to `INKBOX_OPENCODE_VAULT_KEY`; a custom `vault.keyEnvVar` remains supported.

## 0.2.15 (unreleased)

- Adds Companion mode for sponsored email, MMS, and iMessage groups with isolated conversation sessions and one complete initialization input.
- Persists pending history loading and live messages before acknowledging delivery. Uncertain host submissions and sends pause the conversation instead of being replayed.
- Keeps group reply audiences and local sponsor admission checks. Historical commands and group replies cannot answer remote tool approvals.
- Requires published `@inkbox/sdk` 0.7.7. Companion mode remains opt-in through identity settings.

- Adds Safe/Relaxed Companion response modes, optional explicit mentions, current To addressing for email, and wizard settings.
- Keeps quiet context across restarts without a model turn; live-first history never invokes a historical sponsor separately.
- Isolates ordinary group/reaction sessions, binds approvals and replies to the originating sender/route, and uses canonical email reply-all.
- Recovers transient host startup and send-preparation failures without losing sessions or regenerating completed replies.
- Clears buffered context on session reset, reconciles accepted context after restart, and resolves incomplete email approvals without waiting behind the paused host turn.
- Restores ordinary reply-length recovery, bounds permanent preparation retries, and preserves same-contact direct-message approval answers across channels while binding shared-group approvals to their sender.

## Unreleased

- Updates Vitest and pins its Vite runtime to patched releases.
- Stabilizes hosted voice checks by waiting for a quiet greeting and verifying the caller request on both call legs.
- Updates transitive HTTP and development dependencies to patched versions.
- Runs live test files sequentially to avoid interference between channel checks.
- Adds negotiated 16 kHz PCM call audio with streaming resampling and legacy call compatibility.
- Uses the published, pinned SDK in CI and gives periodic progress delivery time to finish before the live task ends.
- Retries connection failures during live identity discovery without repeating task submissions.

## 0.2.9 (unreleased)

- Adds a resumable, non-interactive `inkbox-opencode bootstrap` command for existing identities, hosted Voice AI, explicit signing-key rotation, and background gateway startup.
- Adds explicit Inkbox Voice AI, OpenAI Realtime API, and Inkbox TTS/STT phone-call stacks to setup.
- Routes hosted calls through Voice AI and reconciles `call.ended` commitments in the OpenCode session.
- Guards hosted post-call SMS with an exact-target durable journal and a bounded correction policy.
- Uses `@inkbox/sdk` 0.5.9 and disables voicemail detection throughout live call CI.

## 0.2.7 (unreleased)

- Adds safely framed matched-contact memories to inbound email, SMS, iMessage,
  reaction, and voice context. Disable them with `gateway.contactMemories` or
  `INKBOX_CONTACT_MEMORIES_ENABLED=false`.

## 0.1.1 (unreleased)

- iMessage groups now match the rest of the plugin fleet: a group is one shared
  context, so the conversation keys the chat rather than the sender and every
  participant lands in the same session. The frame carries the participant list
  and `reply_mode=conversation_id` alongside the existing reply-only-when-
  addressed policy. `to` accepts 1-8 recipients; opening a group requires a
  dedicated outbound iMessage line.
- Setup now restarts a background gateway that is already running instead of
  reporting success and leaving it on the previous `.env`. The boot-autostart
  path already forced a service restart for this reason; the background path
  now matches it.
- Setup closes on a status banner naming the Inkbox identity and the health
  command when a gateway ends up live, instead of a sign-off that reads the
  same whether or not anything is running.
- Setup confirms the gateway is actually up before saying so. `startDaemon`
  returns as soon as it has spawned, so a gateway that failed to bind still
  reported success; the wizard now polls for liveness and points at the log
  instead of printing the banner over a process that is gone.
- Adds identity-bound A2A 1.0 client tools plus durable inbound task serving:
  context-scoped sessions, restart catch-up, task-addressed cancellation, and
  explicit complete/ask/fail intents. Outbound calls and replies use the
  existing approval and recipient-allowlist controls.
- Adds paginated task and message history with direction, participant,
  lifecycle, context, role, keyword, and timestamp filters.
- The plugin uses exactly `@inkbox/sdk` 0.5.9.

## 0.1.0 (unreleased)

Initial release.

- Requires `@inkbox/sdk` 0.5.6 or newer.
- 56 `inkbox_*` tools across A2A, email, SMS/MMS, iMessage, calls, contacts,
  notes, contact rules, note access grants, encrypted vault, and diagnostics. 35 are
  enabled by default; the rest are opt-in via the `tools.enable` plugin option
  (`inkbox_doctor` reports what is off and how to enable it).
- Outbound sends and calls gate through opencode's native permission prompts,
  with a recipient allowlist and configurable approval modes for unattended
  runs.
- Credentials resolve from plugin options, `INKBOX_*` environment variables,
  or `~/.inkbox/config`.
- 12 bundled skills covering email triage, SMS/iMessage response etiquette,
  outbound calling, contact management, notes, credential use, and
  troubleshooting.
- Optional inbound gateway (off by default): receives email, SMS, iMessage,
  and calls to the agent's identity and turns each into an opencode session
  that replies on the same channel. Contact-keyed sessions, signature
  verification and dedup, per-contact permission relaying, control commands,
  inbound/outbound media, delivery-failure recovery, and external webhook
  providers. Voice answers calls via Inkbox speech or an OpenAI Realtime
  raw-audio bridge with in-call actions. Runs as a sidecar
  (`inkbox-opencode`) or inside `opencode serve`.
- Local-file media on `inkbox_send_email` (`attachmentPaths`),
  `inkbox_send_sms`/`inkbox_send_imessage` (`mediaPaths`); `inkbox_place_call`
  carries a call purpose and opening message.
- Realtime voice follow-ups recover from completed calls even when the media
  socket stays open, using the persisted call transcript to execute promised
  post-call work.
