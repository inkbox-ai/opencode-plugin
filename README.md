<h1>Inkbox for opencode</h1>

<img src="assets/opencode_with_phone.png" alt="opencode, now with a phone" width="200" align="left">

<p>
  <br><br>
  <b>Give your <a href="https://opencode.ai">opencode</a> agent its own <a href="https://inkbox.ai">Inkbox</a> identity:</b><br>
  a mailbox, a dedicated phone number for SMS/MMS and voice, iMessage,<br>
  contacts, notes, and an encrypted credential vault — as native opencode tools.
</p>

<p>
  <code>Email</code> · <code>SMS / MMS</code> · <code>iMessage</code> · <code>Calls</code> · <code>Contacts</code> · <code>Notes</code> · <code>Vault</code>
</p>

<br clear="left">

## Prerequisites

- **Supported hosts:** OpenCode 1.17.18–1.x or 2.0.26–2.0.x. Verified on 1.17.18, 1.18.35, 1.19.0, and 2.0.26. V1 and V2 use separate plugin entrypoints; the installer selects the installed host version. V2 loader checks cover the minimum supported release and the newest release within the package’s declared V2 range.
- **opencode installed and logged in.** The plugin loads into real opencode
  sessions and the gateway drives an `opencode serve` — install it
  ([opencode.ai](https://opencode.ai)) and authenticate a model provider.
  `inkbox-opencode doctor` checks for it.

  ```bash
  curl -fsSL https://opencode.ai/install | bash
  ```
- **Node.js 20+ for V1, Node.js 22+ for the V2 gateway, and git.** The installer builds the plugin from source.
- **macOS or Linux.** Boot persistence uses a systemd user unit on Linux and
  a launchd agent on macOS.
- **An Inkbox agent** — nothing to set up in advance; the setup wizard
  self-signs up for you (or takes an existing API key).

## Get started — one command

This builds the plugin, wires it into your global opencode config, puts
`inkbox-opencode` on your PATH, and runs the setup wizard:

```bash
curl -fsSL https://raw.githubusercontent.com/inkbox-ai/opencode-plugin/main/install.sh | bash
```

That's the whole setup. The clone lives in `~/.inkbox-opencode/app`; the
plugin is installed into your **global opencode config** (`~/.config/opencode`)
with a one-file wrapper. The wizard creates a fresh Inkbox agent via
self-signup (or takes an existing API key), enables iMessage, provisions a
dedicated phone number, waits for your START opt-in, configures the phone call
voice stack, mints the webhook signing key, picks the agent's working
directory, and offers to **keep the gateway running on every boot**. When it
finishes, text, email, or call your agent and it answers.

Re-running is safe — it updates in place (`--no-setup` installs only;
`--start` launches the background gateway when done). From a local checkout,
run `./install.sh` instead; it uses the checkout in place. Rerun the wizard
anytime with `inkbox-opencode setup` (`setup --print` for the static
checklist), and check the wiring with `inkbox-opencode doctor`.

### Upgrading to OpenCode V2

Rerun `./install.sh --no-setup` from the checkout after upgrading OpenCode.
The installer backs up and updates its generated wrapper. Custom wrappers and
their options are preserved; migrate them using the V2 example below. Check
project-local wrappers too, then run `inkbox-opencode doctor`.

V2 uses OpenCode's authenticated shared service. Configure the same Inkbox
identity and channel settings for the service and gateway. Tool selection and
outbound approval options remain in the plugin wrapper. Environment variables loaded
by the gateway do not change an already-running service's environment. Update
the service's launch environment or use the shared `~/.inkbox/config` credential
file, and restart OpenCode when configuration changes require it.

For an explicitly selected V2 server, set `OPENCODE_SERVER_URL` and
`INKBOX_OPENCODE_SERVER_PASSWORD` in both the plugin and gateway environments.
`INKBOX_OPENCODE_SERVER_USERNAME` defaults to `opencode`. These settings also
apply to standalone V2 servers. Stopping the gateway leaves an attached shared
service running.

Set `INKBOX_GATEWAY_MODEL=provider/model` to pin the gateway model. An interactive
session's model selection does not configure the default for new gateway sessions.

The gateway and plugin must share the same accessible `INKBOX_OPENCODE_HOME`
directory (default `~/.inkbox-opencode`), including when using an explicit server.

Finish outstanding conversations and stop the gateway before switching host versions. If doctor or
startup reports unfinished work from another host, reconnect that host and
resolve the work first. Rerun the installer after switching back to V1 as well.
If using boot autostart, rerun `inkbox-opencode autostart install` after changing
host versions to update the service definition.

### Bootstrap an existing identity without prompts

An agent can complete setup non-interactively after a human assigns it an
existing identity handle, API base URL, and credential.

First, download the installer once, inspect that exact file, and then run the
same file without opening the setup wizard. The trap removes the temporary
copy whether inspection or installation succeeds or fails:

```bash
installer="$(mktemp)"
cleanup() { rm -f "$installer"; }
trap cleanup EXIT
curl -fsSL https://raw.githubusercontent.com/inkbox-ai/opencode-plugin/main/install.sh -o "$installer" &&
  cat "$installer" &&
  bash "$installer" --no-setup
install_status=$?
cleanup
trap - EXIT
test "$install_status" -eq 0
```

Keep the credential out of command history, source control, and project
instructions. Read it without echoing, expose it only to the bootstrap process,
and remove the transient shell value immediately afterward:

```bash
read -rsp 'Inkbox API key: ' INKBOX_API_KEY && printf '\n'
export INKBOX_API_KEY
inkbox-opencode bootstrap --identity '<handle>' --base-url '<url>' --project-dir "$PWD" \
  --voice-ai --rotate-signing-key --start-gateway || bootstrap_status=$?
unset INKBOX_API_KEY
printf 'Bootstrap exit status: %s\n' "${bootstrap_status:-0}"
```

Replace the quoted placeholders with the assigned values. `bootstrap` validates
the exact identity rather than creating another one, scopes down an admin key
before saving it, preserves existing Voice AI settings, and starts or restarts
the detached gateway. Signing-key replacement is explicit because it transfers
verified webhook delivery away from gateways using the previous key. The command
prints a secret-redacted JSON result and is safe to resume.
By default, the resulting agent-scoped credential is stored in the plugin's
local `~/.inkbox-opencode/.env` profile with owner-only permissions, not in the
project.

- On `"status": "requires_human"`, show the human each entry in
  `humanActions`. After they complete the requested action, rerun the same
  bootstrap command with the same identity; do not create or select a different
  identity.
- On `"status": "error"`, report the redacted `error`, run
  `inkbox-opencode doctor`, correct the reported configuration, credential, or
  connectivity problem, and retry the same bootstrap command. If the credential
  was not saved before the failure, supply it again through the same private
  mechanism.
- On `"status": "configured"`, verify the completed installation with:

  ```bash
  inkbox-opencode doctor
  ```

### Manual install (per-project, or no installer)

The plugin is distributed as source — clone and build it, then load it from a
local wrapper:

```bash
git clone https://github.com/inkbox-ai/opencode-plugin.git ~/.inkbox-opencode/app
cd ~/.inkbox-opencode/app
pnpm install --frozen-lockfile && pnpm build
```

Then, from your opencode project, install the packed build and add a one-file
plugin wrapper:

```bash
archive=$(cd ~/.inkbox-opencode/app && npm pack --silent | tail -1)
sdk_archive=$(cd ~/.inkbox-opencode/app && sdk_dir=$(node --input-type=module -e 'import {dirname} from "node:path"; import {fileURLToPath} from "node:url"; process.stdout.write(dirname(dirname(fileURLToPath(import.meta.resolve("@inkbox/sdk")))));') && npm pack --ignore-scripts "$sdk_dir" --silent | tail -1)
npm install "$HOME/.inkbox-opencode/app/$sdk_archive" "$HOME/.inkbox-opencode/app/$archive"
mkdir -p .opencode/plugins
```

Create `.opencode/plugins/inkbox.ts`; for global installation use
`~/.config/opencode/plugins/inkbox.ts` and install the tarball from
`~/.config/opencode` instead. Configure only one wrapper or package
entry for each location.

**OpenCode V2:** options go inside `options` in this wrapper:

```ts
import InkboxPlugin from "@inkbox/opencode-plugin/v2";

export default {
  ...InkboxPlugin,
  setup: (ctx: Parameters<typeof InkboxPlugin.setup>[0]) => InkboxPlugin.setup({
    ...ctx,
    options: { ...ctx.options, tools: { enable: ["inkbox_place_call"] } },
  }),
};
```

**OpenCode V1:** options go inside the second argument below. Later examples
using `InkboxPlugin(input, { ... })` show this V1 form; on V2 place the same
option object in `options` above.

```ts
import InkboxPlugin from "@inkbox/opencode-plugin";

export default async (input: any) => InkboxPlugin(input, {
  // options go here — see the examples throughout this README
});
```

Credentials come from environment variables (recommended — keys stay out of
committed files):

```bash
export INKBOX_API_KEY=sk-ink-...        # agent-scoped API key
export INKBOX_IDENTITY=your-agent       # agent handle
```

Get both at [inkbox.ai/console](https://inkbox.ai/console). They also fall back
to `~/.inkbox/config` (the same `key = value` file the Inkbox CLI and SDKs
read), or pass them as wrapper options:

```ts
export default async (input: any) => InkboxPlugin(input, {
  apiKey: process.env.INKBOX_API_KEY,
  identity: "your-agent",
});
```

Sanity-check the setup by asking the agent to run `inkbox_doctor` — it reports
config, API reachability, key scope, the resolved identity, and which tool
groups are enabled.

## Tools

Three remote discovery, call and final-reply tools are available alongside the local catalog.
See [remote tool behavior](REMOTE_TOOLS.md) for approval, refresh and recovery semantics.

In the local catalog, 50 tools are enabled by default; 22 more are opt-in (see
[Enabling more tools](#enabling-more-tools)). Names are stable — treat renames
as breaking.

| Group | Enabled by default | Opt-in |
|---|---|---|
| `a2a` | `inkbox_a2a_call`, `inkbox_a2a_check`, `inkbox_a2a_reply`, `inkbox_list_a2a_tasks`, `inkbox_list_a2a_messages`, `inkbox_a2a_complete`, `inkbox_a2a_ask_caller`, `inkbox_a2a_fail` | — |
| `email` | `inkbox_send_email`, `inkbox_list_unread_emails`, `inkbox_list_emails`, `inkbox_get_email`, `inkbox_get_email_thread` | `inkbox_forward_email`, `inkbox_mark_emails_read` |
| `sms` | `inkbox_send_sms`, `inkbox_list_text_conversations`, `inkbox_get_text_conversation` | `inkbox_list_texts`, `inkbox_get_text`, `inkbox_mark_text_read`, `inkbox_mark_text_conversation_read` |
| `imessage` | `inkbox_send_imessage`, `inkbox_list_imessage_conversations`, `inkbox_get_imessage_conversation` | `inkbox_imessage_triage_number`, `inkbox_list_imessage_assignments`, `inkbox_send_imessage_reaction`, `inkbox_mark_imessage_conversation_read` |
| `whatsapp` | `inkbox_send_whatsapp`, `inkbox_list_whatsapp_conversations`, `inkbox_get_whatsapp_conversation`, `inkbox_list_whatsapp_messages`, `inkbox_get_whatsapp_message`, `inkbox_upload_whatsapp_media`, `inkbox_get_whatsapp_media`, `inkbox_mark_whatsapp_read`, `inkbox_get_whatsapp_status`, `inkbox_lookup_whatsapp_send`, `inkbox_get_whatsapp_thread`, `inkbox_get_whatsapp_conversation_thread`, `inkbox_send_whatsapp_reaction`, `inkbox_get_whatsapp_reaction`, `inkbox_remove_whatsapp_reaction` | — |
| `calls` | `inkbox_list_calls`, `inkbox_list_call_transcripts` | `inkbox_place_call` |
| `contacts` | `inkbox_lookup_contact`, `inkbox_get_contact`, `inkbox_list_contacts`, `inkbox_create_contact`, `inkbox_update_contact`, `inkbox_delete_contact` | — |
| `notes` | `inkbox_list_notes`, `inkbox_get_note`, `inkbox_create_note` | `inkbox_update_note`, `inkbox_delete_note` |
| `contact-rules` | `inkbox_list_mail_contact_rules`, `inkbox_list_phone_contact_rules`, `inkbox_list_imessage_contact_rules` (read-only: rule changes are console-only) | — |
| `access` | — | `inkbox_list_note_access`, `inkbox_grant_note_access`, `inkbox_revoke_note_access` |
| `vault` | — | `inkbox_credentials_list`, and by exact name only: `inkbox_credentials_get_login`, `inkbox_credentials_get_api_key`, `inkbox_credentials_get_ssh_key`, `inkbox_credentials_get_secret`, `inkbox_totp_code` |
| `diagnostics` | `inkbox_whoami`, `inkbox_doctor` | — |

### Dedicated WhatsApp

WhatsApp is available after approval for identities that already have a dedicated iMessage number. Use **Request Access** in the Inkbox console; plugin configuration cannot enable or provision the channel. `inkbox_get_whatsapp_status` reads current readiness and, when supported, effective independent limits/usage. No local product-availability flag is required.

Signed direct and group messages enter the native durable session queue. Groups must already exist and have received an inbound message before the agent can reply; the plugin does not create groups or manage participants. Group names are display labels, while routing uses the stable conversation ID. Each group has its own session, separate from direct messages and other groups.

New ordinary final answers reply automatically as plain WhatsApp chat messages; do not also send that same answer with a tool. Active-source tools default to that conversation without adding a quote, while explicit different destinations remain separate outreach. Quote selectively when referring to an older message, distinguishing multiple requests, or identifying a specific attachment. Saved plain intents and caller-supplied recovery keys never acquire a new quote. An uncertain or rejected quoted send never creates a plain replacement. Contacts retain the existing shared contact session, while permission answers, Stop, and text bursts retain the exact channel, conversation, and author. Status callbacks never wake the model. Use one E.164 recipient string or an existing conversation ID; recipient arrays and comma-separated lists are rejected. Use explicit replyToMessageId with conversationId for quoted replies and the thread-read tools for history. Named/custom reaction tools require a stable idempotency key; queued or uncertain receipts are not applied. Peer reactions stay in their original conversation as context. Remote read receipts and WhatsApp calls are not exposed. Group membership and destination permissions are checked again before sending; a Companion grant never substitutes for another destination's ordinary policy.

Tools: `inkbox_send_whatsapp`, `inkbox_list_whatsapp_conversations`, `inkbox_get_whatsapp_conversation`, `inkbox_list_whatsapp_messages`, `inkbox_get_whatsapp_message`, `inkbox_upload_whatsapp_media`, `inkbox_get_whatsapp_media`, `inkbox_mark_whatsapp_read`, `inkbox_get_whatsapp_status`, `inkbox_lookup_whatsapp_send`, `inkbox_get_whatsapp_thread`, `inkbox_get_whatsapp_conversation_thread`, `inkbox_send_whatsapp_reaction`, `inkbox_get_whatsapp_reaction`, and `inkbox_remove_whatsapp_reaction`. Text has a 4,000-character protocol ceiling and each message supports one owned attachment within a 20 MiB ceiling; effective server limits may be lower. Upload a local file with host approval, retain its media ID, then send that ID. Incoming download access is renewed by ID, not copied from an expired webhook URL. Mark-read updates local inbox state only.

Completed answers and stable logical-send keys are checkpointed before delivery. Explicit sends return their key and media ID. After an ambiguous result, retain both and inspect `inkbox_lookup_whatsapp_send`; do not upload again or send a new copy. A confirmed send with unknown delivery is not a failed send.

WhatsApp requires Inkbox SDK 0.7.29 or newer for direct messages, group metadata, structured mentions, and Companion support. Normal replies are plain chat messages; use an explicit `replyToMessageId` only when a quoted reply makes the conversation clearer. Incoming images and audio are downloaded by owned media ID into local files the agent can inspect. Inline replies identify the quoted message, author, text excerpt, and attachment metadata in ordinary and Companion conversations. A missing or temporarily unavailable quote is labeled explicitly without hiding the current message or changing its permissions.

Native WhatsApp mentions are resolved in both groups and direct messages: mentions of the agent display its handle, other mentions use a visible contact name when available, then the known phone number. Unresolved identifiers never become invented phone numbers, and contact notes are not included in mention metadata. Original mention metadata remains available as context. Only the current message can satisfy mention mode; quoted/history mentions and rendered contact names cannot wake the agent.

WhatsApp groups use the Auto/Mention setting described under [Companion mode](#companion-mode); sponsored conversations also use Safe/Relaxed response mode. Auto mode lets the agent decide whether a reply is useful; mention mode requires a current native mention of the agent or its typed handle. Reactions, owned media, and explicitly quoted replies retain their original group and authorization checks.

### Enabling more tools

opencode sends every registered tool's spec to the model on each turn, so the
default surface is deliberately lean. Enable more by exact name or by group,
then restart opencode:

```ts
export default async (input: any) => InkboxPlugin(input, {
  tools: { enable: ["inkbox_place_call", "inkbox_forward_email"] },
});
```

- `tools.enable` / `tools.disable` accept tool names, group names, or `"all"`.
  The more specific entry wins (name over group over `"all"`); at equal
  specificity, disable wins.
- **Vault plaintext reads are stricter**: `inkbox_credentials_get_login`,
  `inkbox_credentials_get_api_key`, `inkbox_credentials_get_ssh_key`, and
  `inkbox_totp_code` must be enabled by exact name — `"vault"` or `"all"`
  never turns them on. Vault tools also need the unlock key in
  `INKBOX_OPENCODE_VAULT_KEY` (override the variable name with the `vault.keyEnvVar`
  option). On an agent hosted by Inkbox, save it as a Secret in the identity's
  Env vars tab; a shell export does not reach the agent.
- `inkbox_doctor` lists everything that's currently disabled, so the agent can
  tell you what to enable instead of silently lacking a capability.

## Outbound safety

Sends, calls, and A2A writes are gated before anything leaves:

- **Approval prompts** (default): `inkbox_send_email`, `inkbox_send_sms`,
  `inkbox_send_imessage`, `inkbox_forward_email`, `inkbox_place_call`,
  `inkbox_a2a_call`, and `inkbox_a2a_reply`
  request approval through opencode's native permission system. Approve once,
  or persist an allow rule from the prompt. OpenCode `allow` rules can approve
  without a prompt; configure explicit `ask` rules when prompts are required.
- **Recipient allowlist**: set `outbound.allowedRecipients` (exact email
  addresses / E.164 numbers) and anything else is rejected regardless of
  approval mode.
- **Unattended runs**: prompts time out after 5 minutes
  (`outbound.askTimeoutMs`) with a clear error instead of hanging forever. For
  headless use, either pre-allow the tools in opencode's `permission` config,
  or set `outbound.approval` to `"allowlist"` (allowlist only — requires a
  non-empty `allowedRecipients`) or `"auto"`.

```ts
export default async (input: any) => InkboxPlugin(input, {
  outbound: {
    approval: "allowlist",
    allowedRecipients: ["ceo@example.com", "+15551234567"],
  },
});
```

## Skills

The repo bundles skills that teach the agent Inkbox etiquette — email
triage, SMS/iMessage response patterns, outbound calling, contact and
credential hygiene, troubleshooting. Point opencode at the clone's `skills/`
directory with one config line:

```json
{
  "skills": { "paths": ["$HOME/.inkbox-opencode/app/skills"] }
}
```

(Or copy the `skills/` directory into `.opencode/skills/` to vendor it. Skills
already installed under `.claude/skills/` are picked up by opencode's Claude
Code compatibility loading.)

## The identity model

An Inkbox identity gives the agent:

- **A mailbox** — a real email address; send, receive, reply with threading.
- **A dedicated phone number** — SMS/MMS and voice on the same line. New
  numbers take ~10–15 minutes to propagate to carriers; SMS to US numbers
  requires the recipient to opt in (text START) per carrier rules.
- **iMessage** — the agent does not get its own iMessage number. People
  connect to the agent through the shared Inkbox iMessage line, and each
  connected person gets a dedicated thread. It's recipient-first by design:
  no cold outreach; someone messages the agent first, then the agent can
  reply (and react, and even call) over that connection.

### Two calling lines

Outbound calls can originate from either line, chosen with `origination` on
`inkbox_place_call`:

- `dedicated_number` — the agent's own number, the same line SMS uses. Can
  call anyone.
- `shared_imessage_number` — call a person over the shared iMessage line they
  already message the agent on. Only works for people connected over
  iMessage; the underlying number is never surfaced.

When `origination` is omitted the plugin uses whichever line exists, and
prefers the dedicated number when both do. OpenAI Realtime and Inkbox TTS/STT
calls require an audio bridge: pass `clientWebsocketUrl` per call or set the
`callWebsocketUrl` option (env `INKBOX_CALL_WEBSOCKET_URL`). Inkbox Voice AI
handles media itself and receives the call's required `purpose` as its task brief.
Hosted outbound calls do not send a per-call authority override: Inkbox applies
the saved Voice AI default. The wizard changes that server-side default only
with an admin credential and records `INKBOX_VOICE_AI_AUTHORITY_MODE` as a local
mirror so `doctor` can report configuration drift.

## Configuration reference

| Option | Env var | Purpose |
|---|---|---|
| `apiKey` | `INKBOX_API_KEY` | Agent-scoped API key (required) |
| `identity` | `INKBOX_IDENTITY` (also `INKBOX_AGENT_IDENTITY`, `INKBOX_AGENT_HANDLE`) | Agent handle (required) |
| `baseUrl` | `INKBOX_BASE_URL` | API base URL override |
| `signingKey` | `INKBOX_SIGNING_KEY` | Webhook signature key (future inbound use) |
| `callWebsocketUrl` | `INKBOX_CALL_WEBSOCKET_URL` | Audio bridge used by OpenAI Realtime and Inkbox TTS/STT calls |
| `phoneVoiceStack` | `INKBOX_VOICE_STACK` | `inkbox_voice_ai`, `openai_realtime`, or `inkbox_tts_stt` |
| `voiceAiAuthorityMode` | `INKBOX_VOICE_AI_AUTHORITY_MODE` | Local mirror of saved Voice AI authority: `contact_scoped` or `yolo` |
| `voicemailDetection` | `INKBOX_VOICEMAIL_DETECTION` | Optional explicit `enabled` / `disabled`; omission uses the Inkbox API default |
| `vault.keyEnvVar` | — (default `INKBOX_OPENCODE_VAULT_KEY`) | Which env var holds the vault unlock key |
| `tools.enable` / `tools.disable` | — | Tool gating (names, groups, `"all"`) |
| `outbound.approval` | — | `"ask"` (default) / `"allowlist"` / `"auto"` |
| `outbound.allowedRecipients` | — | Exact-match recipient allowlist |
| `outbound.askTimeoutMs` | — | Approval prompt timeout (default 300000) |
| — | `INKBOX_REMOTE_TOOLS_EXCLUDE` | Comma-separated remote Inkbox tool names to hide. `inkbox_remote_tools` leaves them out, and `inkbox_remote_call` refuses them. Unset or empty keeps the full catalog |

`apiKey`, `identity`, `baseUrl`, and `signingKey` resolve in order: plugin
option → env var → `~/.inkbox/config`.


### Voice-note transcription

Incoming MMS, iMessage, and WhatsApp audio keeps its original attachment and caption. When a transcript is pending, the plugin waits up to 60 seconds for a completion notification, then reads the message once if needed. That fallback read is bounded to 10 seconds. A completed transcript reaches the agent as explicitly labeled voice-note context, not as an ordinary typed message.

If transcription fails, is skipped, or remains unavailable after the wait and read, the original message follows the usual attachment-handling path. Completion notifications do not create a second turn. The plugin subscribes to `message.transcription_finished` once per identity. The event’s `data.channel` and `data.message_id` identify the original message; the plugin resumes that message in its original session. Pending messages retain their original deadline across restarts.

Slack audio follows the same wait, read, and label: the received event's `data.message_id` matches the completion, results arrive on `data.event.files[].transcription`, and when Slack is enabled the single `message.transcription_finished` subscription is the Slack webhook subscription, because Slack completions are delivered only alongside the Slack message events.

## Inbound gateway (email/text/calls come to the agent)

Beyond outbound tools, the plugin can run an **inbound gateway**: a long-lived
process that receives email, SMS, iMessage, and phone calls to the agent's
identity and turns each into an opencode session that replies on the same
channel. It is off by default.

```
you (phone)  ── SMS / iMessage / email / call ──▶  Inkbox  ──▶  tunnel  ──▶  gateway
                                                                               │
                                                                               ▼
                                                                     opencode session
                                                                     (Inkbox tools, in
                                                                      your project dir)
```

Two ways to run it:

- **Sidecar (recommended)** — a self-contained companion process:

  ```bash
  inkbox-opencode run
  # or manage it as a daemon:
  inkbox-opencode start | status | stop
  ```

  The sidecar needs an opencode server and finds one on its own: an explicit
  `gateway.serverUrl` / `OPENCODE_SERVER_URL` must answer. V2 discovers or starts
  the shared authenticated service and leaves it running when the gateway stops.
  V1 otherwise attaches to a server already on `http://127.0.0.1:4096`, and failing that it
  launches its own managed `opencode serve` (port `4097` by default; tune with
  `gateway.serve.{bin,port}` or `INKBOX_OPENCODE_BIN` /
  `INKBOX_GATEWAY_SERVE_PORT`). A managed server is stopped with the gateway,
  and its death takes the gateway down so a service manager restarts the pair.

- **In-plugin** — set `gateway.mode` to `"plugin"` and run inside
  `opencode serve` itself. This needs the Inkbox tunnel to work under the host
  runtime (or a reachable `gateway.publicUrl`); the sidecar avoids that
  requirement.

Enable it and point sessions at a working directory:

```ts
export default async (input: any) => InkboxPlugin(input, {
  gateway: {
    enabled: true,
    projectDirectory: "/path/to/agent/workspace",
    voice: { enabled: true, realtime: { enabled: true } },
  },
});
```

The gateway needs a webhook signing key (`INKBOX_SIGNING_KEY`) to verify
inbound events. What it does:

- **Email / SMS / iMessage** arrive as sessions keyed per contact (one person,
  one ongoing conversation across channels); replies go back on the channel the
  message came in on, threaded for email. Delivery failures wake the agent to
  retry or switch channels, except native iMessage delivery failures, which are
  retained as quiet context without an automatic retry.
- **Contact memories** from verified inbound events are included as optional
  background context by default. Set `gateway.contactMemories: false` or
  `INKBOX_CONTACT_MEMORIES_ENABLED=false` to omit them from every channel.
- **Permission prompts** raised inside a gateway session are relayed to the
  contact on their channel ("reply 1 to allow once, 2 to always allow, 3 to
  decline") and time out to a decline.
- **A2A worker tasks** acknowledge pickup immediately and send a short,
  nonterminal progress update about every three minutes until they settle. Set
  `gateway.a2aProgressIntervalSeconds` or
  `INKBOX_A2A_PROGRESS_INTERVAL_SECONDS`; use `0` to disable periodic updates.
  Progress stays in task history and does not start a separate requester turn.
  Serving inbound tasks requires `@inkbox/sdk` 0.7.63 or later with caller
  guards and stable progress message IDs. If you receive tasks, keep your
  existing plugin installed until the compatible SDK is available.
- **Computer events** (`computer.created`, `started`, `stopped`, `paused`,
  `resumed`, `failed`, `deleted`) for the identity's computers, from a webhook
  subscription or a hosted agent trigger, run in one session per computer,
  keyed by `computer_id`, never in a contact's conversation. The turn names the
  event, computer ID, state and failure category; the reply is not delivered.
  The gateway does not subscribe to these events itself.
- **Control commands** (whole-message): `/clear`, `/stop`, `/status`,
  `/health`, `/resume`, `/usage`.
- **Voice** (on by default with the gateway): setup offers Inkbox Voice AI,
  OpenAI Realtime API, and Inkbox TTS/STT. Voice AI handles the live call and
  notifies OpenCode after it ends; the two local stacks keep the call attached
  to the OpenCode gateway. Realtime uses `INKBOX_REALTIME_API_KEY` (or
  `OPENAI_API_KEY` as the backstop) and runs the call as a live raw-audio
  conversation with in-call actions. Call media negotiates mono 16-bit PCM at
  16 kHz, with streaming conversion to and from the realtime connection’s
  24 kHz PCM. Older call streams retain 8 kHz compatibility. Otherwise Inkbox handles speech-to-text
  and text-to-speech. Opt out with `INKBOX_VOICE_ENABLED=false` (stop answering)
  or `INKBOX_REALTIME_ENABLED=false` (force Inkbox STT/TTS).
  `inkbox_place_call` dials out with a purpose loaded into the call.

Run `inkbox-opencode doctor` to check gateway readiness (API reachability,
identity, signing key, opencode server, tunnel/public URL).

Gateway shutdown preserves accepted native work. Permission requests observed
during shutdown are durably declined only while their exact turn owner is still
current. On reconnect or restart, the gateway reads native pending permissions
and recovers only requests tied to a reclaimed turn's actual assistant parent
and original reply route; unrelated sessions are left alone. Responses whose
outcome is uncertain are retained, never blindly posted again. Readiness stays
unconfirmed until the new attachment's native permission inventory succeeds.

### Companion mode

Companion mode supports sponsored email, MMS, dedicated-line iMessage groups, Slack conversations, and WhatsApp groups. WhatsApp Companion requires SDK 0.7.29 or newer. Enable Companion mode in the identity settings. A qualifying sender must have an explicit inbound and outbound allow rule; installing the plugin does not enable Companion mode or add contact permissions.

The sponsor's qualifying group message loads all available authorized history into one input. Ordinary tracked messages and activated conversations use separate sessions, isolated from private contact conversations. Replies retain the group conversation and, for email, its approved audience and stored parent. MMS chats with identical participant sets are one logical conversation.

The sponsor must pass your gateway's local sender/contact allowlists. Contact blocks, consent requirements, and host tool approvals still apply. Historical commands and answers never execute. Only the prompted sender can answer an ordinary approval. Companion approval answers must come from the sender whose turn raised the prompt; local commands remain sponsor-only. Both must pass the current-message response gates. In mention mode, use `@agent allow` or `@agent /stop`.

The complete framed input is limited to 8 MiB. Oversized or unavailable initialization pauses the conversation without sending a partial input. The private gateway `state.json` journal retains the turn ID, host message ID, reply target, and failure state. A restart resumes pending hydration and reconciles known host submissions. If acceptance is uncertain, the turn and later group messages remain paused for operator investigation; webhook retries do not resubmit it. Do not delete the journal to retry an uncertain turn. Non-transport preparation failures stop retrying after five retries; transient transport failures keep a capped backoff. Consumed ordinary quiet context is bounded, while Companion source receipts and history anchors remain durable to prevent duplicate work.

`INKBOX_GROUP_REPLY_MODE=auto|mention` defaults to `auto`. Mention mode requires a whole `@agent` or `@your-handle` in the current message, or a native WhatsApp mention of the agent. For Companion email, the agent's mailbox in the current To recipients also counts; Cc/Bcc and quoted headers do not. In mention mode, unaddressed group messages are saved as context without running the model or interrupting a reply.

`INKBOX_COMPANION_RESPONSE_MODE=safe|relaxed` defaults to `safe`. Safe mode wakes only on the current message's `sender_access="direct"`; sponsored or unknown access stays context-only. Relaxed allows any delivered participant to wake the agent, subject to the independent mention setting. Direct means receipt-time contact-rule admission, not permanent trust or permission to run tools. Both settings are available in the setup wizard.

Group SMS, iMessage, and WhatsApp use one session per conversation, including reactions; separate groups and direct messages stay separate. Automatic email replies use the SDK's stored-message reply-all operation, preserving To/Cc and threading. A complete model answer is journaled before delivery. Transient pre-submission or send-preparation failures retry with capped backoff without regenerating a completed answer. Signed live receipts retain the saved initialization and sponsor reply anchor. WhatsApp grants and current group membership are rechecked before turns and sends; authorization for one group does not extend to another group or private messages.

### Keep it running (boot autostart)

Like the claude-code and codex bridges, the gateway can install itself as a
boot/login service so the agent stays reachable without a shell:

```bash
inkbox-opencode autostart install
inkbox-opencode autostart status | uninstall
```

On Linux this writes and enables a **systemd user unit**
(`~/.config/systemd/user/inkbox-opencode.service`); on macOS, a **launchd
agent** (`~/Library/LaunchAgents/ai.inkbox.opencode.plist`). The service runs
`inkbox-opencode run` from the directory you installed in, launching its own
managed `opencode serve` — one service is the whole always-on stack.

Install-time details:

- `INKBOX_*` and `OPENAI_API_KEY` from the installing shell are snapshotted to
  `~/.inkbox-opencode/.env` (chmod 600) and loaded by the service; real
  environment variables and `~/.inkbox/config` still win/backstop. A `./.env`
  in the working directory layers underneath (see `.env.example`), filling any
  vars the snapshot doesn't set.
- A fork-based `inkbox-opencode start` daemon is stopped first so two gateways
  never fight over the tunnel.
- To keep a Linux service alive while logged out, enable lingering once:
  `sudo loginctl enable-linger $USER`.
- `inkbox-opencode status` reports both the background daemon and the boot
  service; `inkbox-opencode uninstall` removes the service and local state.

One identity gets one tunnel: don't run an always-on gateway on the same
identity your CI live suites use, or they will contend for it.

## Hosted conversation context

On compatible hosted installations, OpenCode V2 can use recent conversation history and contact notes as read-only background for the current turn. The incoming message remains a separate request. The plugin does not import the background into your saved chat. If you disable contact memories, those memories are omitted.

An isolated turn can use only the tools available for that delivery. For an incoming agent task, it can read that task and send a worker reply. It cannot start a new task.

Conversation deliveries require an Inkbox SDK with the `@inkbox/sdk/conversation` entry point. On managed hosts, deploy the conversation-context API before upgrading this plugin. Incoming A2A turns refresh their authorization through that endpoint even when the original event has no conversation history.

## Development

```bash
pnpm install --frozen-lockfile
pnpm typecheck      # tsc
pnpm test           # vitest (unit + contract)
pnpm lint           # biome
pnpm build          # emits dist/
bash scripts/smoke-loader.sh   # packs the tarball and loads it through a real opencode
```

The contract tests under `tests/contract/` pin the opencode plugin API surface
this package depends on; CI runs them against `@opencode-ai/plugin@latest`
twice daily to catch upstream drift.

When a PR bumps the package version, prefix its title with the new semantic version
in backticks, followed by a colon and space: `` `0.0.0`: PR title ``.

Inbound delivery (email/texts arriving as opencode sessions) is being
validated for a future release — see `docs/gateway-spike.md` for the current
findings.


### Slack and native iMessage replies (0.2.17)

Slack is off by default. Run `inkbox-opencode setup` to enable it, select the app's provisioning workspace, provide or renew App Configuration credentials through masked input, open the browser installation link, and wait for the matching workspace connection. Setup is bounded and can be resumed; an unknown app-creation outcome is never blindly repeated. For an already connected identity, set `INKBOX_SLACK_ENABLED=true` or `gateway.slackEnabled: true` and restart.

The eight Slack tools are `inkbox_slack_list_connections`, `inkbox_slack_list_conversations`, `inkbox_slack_list_messages`, `inkbox_slack_search`, `inkbox_slack_send_message`, `inkbox_slack_upload_file`, `inkbox_slack_get_operation`, and `inkbox_slack_get_action`. Search covers retained message text, not all workspace history or files; follow `nextCursor` even when a page is empty. Reuse the same idempotency key for a send retry and inspect unknown actions before doing anything else.

Ordinary Slack channel traffic starts a session only when addressed; later messages in that engaged thread can continue it. Unmentioned traffic in unrelated threads does not wake the agent or display activity. DMs and group DMs do not require a prior session.

Slack Companion context spans the channel within one identity, installation, and activation. Replies and approvals remain bound to the current native thread; a null thread stays top-level. The existing Safe/Relaxed and Auto/Mention settings apply. Quiet context makes no model/tool/activity calls. Local Slack allowlists may use a bare actor ID or the installation-workspace `WORKSPACE_ID:ACTOR_ID`; Companion also recognizes the canonical home-workspace author. Matching sender-profile fields provide bounded context, never additional authority.

Generated files can be delivered with `inkbox_slack_upload_file`: provide an actual local `filePath` (1 byte–10 MiB), connection/conversation, and idempotency key. The plugin reads the bytes itself and retains the active source thread. It checkpoints the native tool call before upload, never replays an unknown outcome, and returns the real operation status/file ID. Inspect uncertain outcomes with `inkbox_slack_get_operation`; text saying “attached” is not delivery.

Slack turns receive Slack-specific mrkdwn guidance; simple Markdown links/bold are repaired outside code. Progress is coalesced into native task updates when optional SDK streaming methods and backend capability are available; otherwise a single source-bound message is edited in place. The published SDK 0.7.15 is the supported baseline (`^0.7.15` permits later compatible upgrades). Inline DMs stay inline. Unknown progress creations are not retried or replaced, and progress failure never blocks the final answer. Progress uses bounded generic tool labels, never arguments, file paths, raw results, or delegation IDs. The progress journal requires a local filesystem with hard-link support; do not share the same plugin state directory between containers with separate PID namespaces.

Verified native Stop acknowledges abort and confirms idle before releasing the queue; a later source can run after Stop or restart without replaying the old turn. An unverified stop or unknown crossed send remains fenced/inspectable rather than being guessed safe.

Top-level inline replies show eyes while working or awaiting approval; a failed reply clears eyes and adds an X. Native thread replies use Slack's working/awaiting-input/ready indicator, never eyes. Indicators are best-effort and cannot prove visible client behavior: verify the actual Slack UI during acceptance.

Set `INKBOX_IMESSAGE_THREADED_REPLIES=true` (or `gateway.imessageThreadedReplies`) to target known-source replies natively. Compatible fragments share a 750 ms quiet window capped at 2 seconds and reply to the first source. Different senders, explicit thread contexts, media, and Companion receipts are separate. Follow-ups queue without interrupting the active native turn. `inkbox_get_imessage_thread` and `inkbox_get_imessage_conversation_thread` provide bounded chronological reads; opaque thread IDs are not message IDs.

Before a targeted send or its local media upload, the bridge verifies the admitted source conversation and reads at most one native thread item. Unsupported endpoints fail explicitly; fetched history is not injected into Companion context. Safe read failures retain the completed reply for retry without another model turn.

An explicitly requested send to another recipient or conversation is independent: it uses the normal outbound approval and allowlist rules, does not inherit a native reply target, and does not suppress the answer to the current request. The originating turn must still be active before uploads and sends; Stop or disabling native replies prevents effects that have not crossed their send checkpoint. Stop cannot retract an in-flight send: its accepted or unknown result remains inspectable, including after restart. Shutdown or disabling a channel during safe reply preparation retains the saved answer without another model turn.

The bridge owns automatic and source-correlated tool reply targets and allows only API-controlled same-conversation fallback. Proactive turns do not inherit an earlier target. Native messages and reactions share the conversation session; reactions do not inherit a native reply source or interrupt active work. Delivery failures, including unmatched proactive sends, are retained as quiet context for later input, never automatic resend requests. Durable records checkpoint admission, model output, and send attempts. An uncertain send is retained without plain resend or model replay; it is not proof of failure or of visible phone delivery. Check the receiving phone for native UI acceptance.

Approval prompts serialize per conversation. Only explicit approval tokens answer them; Stop and fresh instructions are not swallowed. Shared-channel replies require the prompted author and exact native route. `/health`, the CLI doctor, and `inkbox_doctor` expose pending/unconfirmed/blocked counts separately from process liveness. Never delete the durable journal to clear an uncertainty warning.

**Vault migration:** export `INKBOX_OPENCODE_VAULT_KEY` for lazy optional unlocking (on an agent hosted by Inkbox, save it as a Secret in the identity's Env vars tab instead). Existing custom `vault.keyEnvVar` settings still work. If you retain `INKBOX_VAULT_KEY` or a Vault key in the SDK's global config, the SDK may unlock eagerly; remove that global setting when migrating to the plugin-local variable. Locked metadata listing continues to work. Individual plaintext/TOTP reads recheck the configured identity's grants and refresh the secret; login payloads expose `has_totp`, never the TOTP seed. Existing typed tool names remain supported; `inkbox_credentials_get_secret` adds key-pair/other reads and must be enabled by its exact name.

Doctor distinguishes disabled channels, missing SDK capabilities, disconnected Slack workspaces, incomplete active webhook coverage, and unverified native backend support. An available source permits a bounded read-only native endpoint probe; absent source or tunnel URL remains explicitly unverified. These checks never send messages or modify subscriptions.

### Managed diagnostics

When `INKBOX_HOSTED_MODE=1`, doctor reads the secret-free report named by
`INKBOX_DIAGNOSTICS_FILE`. Reports must match the identity and harness, belong to
this user, have private file permissions, and be no more than 60 seconds old.
Missing, stale, or unhealthy reports do not establish readiness. With
`INKBOX_DIAGNOSTIC_CONTEXT=terminal`, the signing key is checked in the runtime
report; the key itself is not needed in the terminal. Runtime processes still
require their own signing key. Managed delivery does not require ordinary webhook
subscriptions. Standalone diagnostics are unchanged. These checks do not send
messages or prove end-to-end delivery.
