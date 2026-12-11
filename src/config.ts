import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isPhoneVoiceStack, type PhoneVoiceStack } from "./voice-stack.js";

export type OutboundApproval = "ask" | "allowlist" | "auto";
export type VoiceAiAuthorityMode = "contact_scoped" | "yolo";

function responseMode<T extends string>(
  value: unknown,
  allowed: T[],
  fallback: T,
  name: string,
): T {
  if (value === undefined || value === "") return fallback;
  if (typeof value === "string" && allowed.includes(value.trim().toLowerCase() as T))
    return value.trim().toLowerCase() as T;
  throw new Error(`${name} must be ${allowed.join(" or ")}.`);
}

// Options passed to InkboxPlugin(input, { ...options }) from your
// .opencode/plugins/inkbox.ts wrapper. Every credential also resolves from env
// vars, so options are never required.
export interface InkboxPluginOptions {
  apiKey?: string;
  identity?: string;
  baseUrl?: string;
  signingKey?: string;
  // WebSocket URL (wss://) Inkbox connects to for outbound-call audio.
  // Only needed for inkbox_place_call when no per-call URL is passed.
  callWebsocketUrl?: string;
  phoneVoiceStack?: PhoneVoiceStack;
  voiceAiAuthorityMode?: VoiceAiAuthorityMode;
  voicemailDetection?: "enabled" | "disabled";
  vault?: {
    keyEnvVar?: string;
  };
  tools?: {
    enable?: string[];
    disable?: string[];
  };
  outbound?: {
    allowedRecipients?: string[];
    approval?: OutboundApproval;
    askTimeoutMs?: number;
  };
  gateway?: GatewayOptions;
}

// Inbound gateway mode: a long-lived process that turns inbound Inkbox
// events (email, texts, iMessage, calls) into opencode sessions and replies
// on the channel the message arrived on. Default off.
export interface GatewayOptions {
  enabled?: boolean;
  // "sidecar" (default): the gateway runs as its own process pointed at an
  // opencode server. "plugin": run inside opencode itself (requires the
  // tunnel to work under the host runtime, or a publicUrl).
  mode?: "sidecar" | "plugin";
  // Directory gateway sessions are created against. Defaults to the
  // opencode project directory (plugin mode) or cwd (sidecar mode).
  projectDirectory?: string;
  // opencode server URL for sidecar mode (e.g. http://127.0.0.1:4096).
  serverUrl?: string;
  // Local webhook server bind.
  host?: string;
  port?: number;
  // If set, skip the Inkbox tunnel and assume webhooks arrive at this URL.
  publicUrl?: string;
  // Tunnel name override; defaults to the identity handle.
  tunnelName?: string;
  // Sender allowlist. Empty + allowAllUsers=false defers to server-side
  // contact rules (the default posture).
  allowedUsers?: string[];
  allowAllUsers?: boolean;
  // Drop inbound events whose resolved contact id is not on this list.
  allowedInboundContactIds?: string[];
  // Verify webhook signatures (default true). Disable only for local dev.
  requireSignature?: boolean;
  /** Leave webhook subscriptions untouched at boot; they must already point here. */
  skipWebhookReconcile?: boolean;
  slackEnabled?: boolean;
  imessageThreadedReplies?: boolean;
  groupReplyMode?: "auto" | "mention";
  companionResponseMode?: "safe" | "relaxed";
  // Deliver verified non-Inkbox webhooks (and unverified ones) to the agent.
  externalEvents?: boolean;
  // Outbound sends from gateway sessions never prompt interactively:
  // "allowlist" enforces outbound.allowedRecipients, "auto" sends freely.
  outboundApproval?: "allowlist" | "auto";
  // How long a relayed permission question may wait for the contact's reply.
  permissionTimeoutS?: number;
  // Where inbound media files are downloaded.
  mediaDir?: string;
  // opencode agent name used for gateway sessions (carries the channel
  // prompt); the packaged "inkbox-channel" agent definition is the default.
  agent?: string;
  // Optional model override for gateway sessions, "provider/model".
  model?: string;
  // Batch rapid-fire SMS/iMessage fragments arriving within this quiet
  // window (ms) into one merged turn. 0 (default) disables batching.
  textBatchWindowMs?: number;
  // Seconds between nonterminal progress updates for active inbound A2A
  // worker tasks. 0 disables periodic updates.
  a2aProgressIntervalSeconds?: number;
  // Include matched-contact memories supplied by verified inbound events.
  contactMemories?: boolean;
  // Extra per-turn directive text, keyed by contact id or channel name
  // (contact id wins). Injected under the frame tag on matching turns.
  channelPrompts?: Record<string, string>;
  // opencode agent override keyed by contact id or channel name (contact id
  // wins); falls back to the gateway-wide agent.
  channelAgents?: Record<string, string>;
  // Managed `opencode serve`: when no serverUrl is configured and nothing
  // answers on the default URL, the sidecar launches its own server with
  // this binary and port.
  serve?: {
    bin?: string;
    port?: number;
  };
  voice?: {
    enabled?: boolean;
    realtime?: {
      enabled?: boolean;
      model?: string;
      voice?: string;
      apiKeyEnvVar?: string;
      fallbackToInkboxSttTts?: boolean;
    };
  };
}

export interface ResolvedGatewayConfig {
  enabled: boolean;
  mode: "sidecar" | "plugin";
  projectDirectory?: string;
  serverUrl?: string;
  host: string;
  port: number;
  publicUrl?: string;
  tunnelName?: string;
  // INKBOX_DELIVERY_MODE=local: events arrive on the loopback listener only.
  localDelivery: boolean;
  allowedUsers: string[];
  allowAllUsers: boolean;
  allowedInboundContactIds: string[];
  requireSignature: boolean;
  skipWebhookReconcile: boolean;
  slackEnabled: boolean;
  imessageThreadedReplies: boolean;
  groupReplyMode: "auto" | "mention";
  companionResponseMode: "safe" | "relaxed";
  externalEvents: boolean;
  outboundApproval: "allowlist" | "auto";
  permissionTimeoutS: number;
  mediaDir?: string;
  agent?: string;
  model?: string;
  textBatchWindowMs: number;
  a2aProgressIntervalSeconds: number;
  contactMemories: boolean;
  channelPrompts: Record<string, string>;
  channelAgents: Record<string, string>;
  serve: {
    bin: string;
    port: number;
  };
  voice: {
    enabled: boolean;
    realtime: {
      enabled: boolean;
      model: string;
      voice: string;
      apiKeyEnvVar: string;
      fallbackToInkboxSttTts: boolean;
    };
  };
}

export interface ResolvedConfig {
  apiKey?: string;
  identity?: string;
  baseUrl?: string;
  signingKey?: string;
  callWebsocketUrl?: string;
  phoneVoiceStack?: PhoneVoiceStack;
  // Retained so the setup wizard can warn when a plugin option would shadow
  // a newly saved INKBOX_VOICE_STACK selection.
  phoneVoiceStackOption?: PhoneVoiceStack;
  voiceAiAuthorityMode?: VoiceAiAuthorityMode;
  voicemailDetection?: "enabled" | "disabled";
  vaultKeyEnvVar: string;
  tools: {
    enable: string[];
    disable: string[];
  };
  outbound: {
    allowedRecipients: string[];
    approval: OutboundApproval;
    askTimeoutMs: number;
  };
  remoteToolsExclude?: string[];
  gateway: ResolvedGatewayConfig;
}

export const DEFAULT_VAULT_KEY_ENV_VAR = "INKBOX_OPENCODE_VAULT_KEY";
// Approval prompts fail after this long so a headless run degrades to a clear
// error instead of hanging on a prompt nobody will answer.
export const DEFAULT_ASK_TIMEOUT_MS = 300_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => nonEmptyString(entry))
    .filter((entry): entry is string => Boolean(entry));
}

// Keep only entries whose key and value are both non-empty strings.
function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    const key = nonEmptyString(k);
    const val = nonEmptyString(v);
    if (key && val) out[key] = val;
  }
  return out;
}

// ~/.inkbox/config — `key = value` lines, the same file the Inkbox SDK and CLI
// read. Lowest-precedence credential source, after options and env vars.
function readInkboxConfigFile(): Record<string, string> {
  try {
    const file = path.join(os.homedir(), ".inkbox", "config");
    const text = fs.readFileSync(file, "utf-8");
    const out: Record<string, string> = {};
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("#") || !line.includes("=")) continue;
      const eq = line.indexOf("=");
      const key = line.slice(0, eq).trim();
      const value = line
        .slice(eq + 1)
        .trim()
        .replace(/^['"]|['"]$/g, "");
      out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

export function resolveConfig(
  options: unknown,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedConfig {
  const opts: InkboxPluginOptions = isRecord(options) ? (options as InkboxPluginOptions) : {};
  let file: Record<string, string> | undefined;
  const fromFile = (key: string): string | undefined => {
    file ??= readInkboxConfigFile();
    return nonEmptyString(file[key]);
  };

  const apiKey =
    nonEmptyString(opts.apiKey) ?? nonEmptyString(env.INKBOX_API_KEY) ?? fromFile("api_key");
  const identity =
    nonEmptyString(opts.identity) ??
    nonEmptyString(env.INKBOX_IDENTITY) ??
    nonEmptyString(env.INKBOX_AGENT_IDENTITY) ??
    nonEmptyString(env.INKBOX_AGENT_HANDLE) ??
    fromFile("identity");
  const baseUrl =
    nonEmptyString(opts.baseUrl) ?? nonEmptyString(env.INKBOX_BASE_URL) ?? fromFile("base_url");
  const signingKey =
    nonEmptyString(opts.signingKey) ??
    nonEmptyString(env.INKBOX_SIGNING_KEY) ??
    fromFile("signing_key");
  const callWebsocketUrl =
    nonEmptyString(opts.callWebsocketUrl) ?? nonEmptyString(env.INKBOX_CALL_WEBSOCKET_URL);
  const phoneVoiceStackOption = isPhoneVoiceStack(opts.phoneVoiceStack)
    ? opts.phoneVoiceStack
    : undefined;
  const configuredVoiceStack = phoneVoiceStackOption ?? env.INKBOX_VOICE_STACK;
  const configuredAuthority =
    opts.voiceAiAuthorityMode ?? nonEmptyString(env.INKBOX_VOICE_AI_AUTHORITY_MODE);
  const voiceAiAuthorityMode: VoiceAiAuthorityMode =
    configuredAuthority === "yolo" ? "yolo" : "contact_scoped";
  const gatewayOptions = isRecord(opts.gateway) ? opts.gateway : {};
  const voiceOptions = isRecord(gatewayOptions.voice) ? gatewayOptions.voice : {};
  const realtimeOptions = isRecord(voiceOptions.realtime) ? voiceOptions.realtime : {};
  const configuredRealtimeKeyEnvVar =
    nonEmptyString(realtimeOptions.apiKeyEnvVar) ?? "INKBOX_REALTIME_API_KEY";
  const legacyRealtimeKeyPresent = Boolean(
    nonEmptyString(env[configuredRealtimeKeyEnvVar]) ?? nonEmptyString(env.OPENAI_API_KEY),
  );
  const legacyRealtimeEnabled = boolEnv(env.INKBOX_REALTIME_ENABLED);
  const phoneVoiceStack = isPhoneVoiceStack(configuredVoiceStack)
    ? configuredVoiceStack
    : legacyRealtimeEnabled !== undefined
      ? legacyRealtimeEnabled
        ? "openai_realtime"
        : "inkbox_tts_stt"
      : legacyRealtimeKeyPresent
        ? "openai_realtime"
        : "inkbox_tts_stt";
  const configuredVoicemailDetection = opts.voicemailDetection ?? env.INKBOX_VOICEMAIL_DETECTION;
  const voicemailDetection =
    configuredVoicemailDetection === "enabled" || configuredVoicemailDetection === "disabled"
      ? configuredVoicemailDetection
      : undefined;

  const outbound = isRecord(opts.outbound) ? opts.outbound : {};
  const approval =
    outbound.approval === "allowlist" || outbound.approval === "auto" || outbound.approval === "ask"
      ? outbound.approval
      : "ask";
  const askTimeoutMs =
    typeof outbound.askTimeoutMs === "number" &&
    Number.isFinite(outbound.askTimeoutMs) &&
    outbound.askTimeoutMs >= 0
      ? outbound.askTimeoutMs
      : DEFAULT_ASK_TIMEOUT_MS;

  const tools = isRecord(opts.tools) ? opts.tools : {};
  const vault = isRecord(opts.vault) ? opts.vault : {};

  return {
    apiKey,
    identity,
    baseUrl,
    signingKey,
    callWebsocketUrl,
    phoneVoiceStack,
    phoneVoiceStackOption,
    voiceAiAuthorityMode,
    voicemailDetection,
    vaultKeyEnvVar: nonEmptyString(vault.keyEnvVar) ?? DEFAULT_VAULT_KEY_ENV_VAR,
    tools: {
      enable: stringArray(tools.enable),
      disable: stringArray(tools.disable),
    },
    outbound: {
      allowedRecipients: stringArray(outbound.allowedRecipients),
      approval,
      askTimeoutMs,
    },
    remoteToolsExclude: csvEnv(env.INKBOX_REMOTE_TOOLS_EXCLUDE),
    gateway: resolveGatewayConfig(opts.gateway, env, identity, phoneVoiceStack),
  };
}

function csvEnv(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function boolEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const v = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  return undefined;
}

function numeric(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return undefined;
}

// Fully-defaulted gateway config (gateway disabled). Handy for tests and for
// callers that want the resolved shape without any options set.
export function defaultGatewayConfig(): ResolvedGatewayConfig {
  return resolveGatewayConfig({}, {}, undefined);
}

export const DEFAULT_GATEWAY_PORT = 8767;
// Off the interactive default (4096) so the managed server never races a
// user-run `opencode serve` for the same bind.
export const DEFAULT_GATEWAY_SERVE_PORT = 4097;
export const DEFAULT_PERMISSION_TIMEOUT_S = 600;
export const DEFAULT_A2A_PROGRESS_INTERVAL_SECONDS = 180;
export const DEFAULT_REALTIME_MODEL = "gpt-realtime-2";
export const DEFAULT_REALTIME_VOICE = "cedar";

function resolveGatewayConfig(
  options: unknown,
  env: NodeJS.ProcessEnv,
  identity: string | undefined,
  phoneVoiceStack?: PhoneVoiceStack,
): ResolvedGatewayConfig {
  const opts: GatewayOptions = isRecord(options) ? (options as GatewayOptions) : {};
  const voice = isRecord(opts.voice) ? opts.voice : {};
  const realtime = isRecord(voice.realtime) ? voice.realtime : {};
  const serve = isRecord(opts.serve) ? opts.serve : {};
  // Realtime auto-enables when a usable key exists — the dedicated var or
  // OPENAI_API_KEY, so an operator with one set needs no second env var.
  const realtimeKeyEnvVar = nonEmptyString(realtime.apiKeyEnvVar) ?? "INKBOX_REALTIME_API_KEY";
  const realtimeKeyPresent = Boolean(
    nonEmptyString(env[realtimeKeyEnvVar]) ?? nonEmptyString(env.OPENAI_API_KEY),
  );
  const localDelivery = env.INKBOX_DELIVERY_MODE?.trim().toLowerCase() === "local";
  const envAllowedUsers = nonEmptyString(env.INKBOX_ALLOWED_USERS)
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    enabled: opts.enabled === true,
    mode: opts.mode === "plugin" ? "plugin" : "sidecar",
    projectDirectory:
      nonEmptyString(opts.projectDirectory) ?? nonEmptyString(env.INKBOX_PROJECT_DIR),
    serverUrl: nonEmptyString(opts.serverUrl) ?? nonEmptyString(env.OPENCODE_SERVER_URL),
    host: localDelivery
      ? "127.0.0.1"
      : (nonEmptyString(opts.host) ?? nonEmptyString(env.INKBOX_GATEWAY_HOST) ?? "127.0.0.1"),
    port: numeric(opts.port) ?? numeric(env.INKBOX_GATEWAY_PORT) ?? DEFAULT_GATEWAY_PORT,
    publicUrl: nonEmptyString(opts.publicUrl) ?? nonEmptyString(env.INKBOX_PUBLIC_URL),
    // Tunnels are provisioned under the bare handle, so the default strips
    // the identity's leading "@".
    tunnelName:
      nonEmptyString(opts.tunnelName) ??
      nonEmptyString(env.INKBOX_TUNNEL_NAME) ??
      identity?.replace(/^@/, ""),
    localDelivery,
    allowedUsers: stringArray(opts.allowedUsers).length
      ? stringArray(opts.allowedUsers)
      : (envAllowedUsers ?? []),
    allowAllUsers: opts.allowAllUsers ?? boolEnv(env.INKBOX_ALLOW_ALL_USERS) ?? false,
    allowedInboundContactIds: stringArray(opts.allowedInboundContactIds),
    requireSignature: opts.requireSignature ?? boolEnv(env.INKBOX_REQUIRE_SIGNATURE) ?? true,
    skipWebhookReconcile:
      opts.skipWebhookReconcile ?? boolEnv(env.INKBOX_SKIP_WEBHOOK_RECONCILE) ?? false,
    slackEnabled: opts.slackEnabled ?? boolEnv(env.INKBOX_SLACK_ENABLED) ?? false,
    imessageThreadedReplies:
      opts.imessageThreadedReplies ?? boolEnv(env.INKBOX_IMESSAGE_THREADED_REPLIES) ?? false,
    groupReplyMode: responseMode(
      opts.groupReplyMode ?? env.INKBOX_GROUP_REPLY_MODE,
      ["auto", "mention"],
      "auto",
      "INKBOX_GROUP_REPLY_MODE",
    ),
    companionResponseMode: responseMode(
      opts.companionResponseMode ?? env.INKBOX_COMPANION_RESPONSE_MODE,
      ["safe", "relaxed"],
      "safe",
      "INKBOX_COMPANION_RESPONSE_MODE",
    ),
    externalEvents: opts.externalEvents ?? boolEnv(env.INKBOX_EXTERNAL_EVENTS_ENABLED) ?? false,
    outboundApproval: opts.outboundApproval === "auto" ? "auto" : "allowlist",
    permissionTimeoutS:
      numeric(opts.permissionTimeoutS) ??
      numeric(env.INKBOX_PERMISSION_TIMEOUT_S) ??
      DEFAULT_PERMISSION_TIMEOUT_S,
    mediaDir: nonEmptyString(opts.mediaDir) ?? nonEmptyString(env.INKBOX_OPENCODE_MEDIA_DIR),
    agent: nonEmptyString(opts.agent) ?? nonEmptyString(env.INKBOX_GATEWAY_AGENT),
    model: nonEmptyString(opts.model) ?? nonEmptyString(env.INKBOX_GATEWAY_MODEL),
    textBatchWindowMs:
      numeric(opts.textBatchWindowMs) ?? numeric(env.INKBOX_TEXT_BATCH_WINDOW_MS) ?? 0,
    a2aProgressIntervalSeconds:
      numeric(opts.a2aProgressIntervalSeconds) ??
      numeric(env.INKBOX_A2A_PROGRESS_INTERVAL_SECONDS) ??
      DEFAULT_A2A_PROGRESS_INTERVAL_SECONDS,
    contactMemories: opts.contactMemories ?? boolEnv(env.INKBOX_CONTACT_MEMORIES_ENABLED) ?? true,
    channelPrompts: stringRecord(opts.channelPrompts),
    channelAgents: stringRecord(opts.channelAgents),
    serve: {
      bin: nonEmptyString(serve.bin) ?? nonEmptyString(env.INKBOX_OPENCODE_BIN) ?? "opencode",
      port:
        numeric(serve.port) ?? numeric(env.INKBOX_GATEWAY_SERVE_PORT) ?? DEFAULT_GATEWAY_SERVE_PORT,
    },
    voice: {
      // Calls are an ordinary inbound channel, so answering defaults on with
      // the gateway (Inkbox STT/TTS needs no extra key); explicit false wins.
      enabled: voice.enabled ?? boolEnv(env.INKBOX_VOICE_ENABLED) ?? true,
      realtime: {
        enabled:
          realtime.enabled ??
          (phoneVoiceStack
            ? phoneVoiceStack === "openai_realtime"
            : (boolEnv(env.INKBOX_REALTIME_ENABLED) ?? realtimeKeyPresent)),
        model:
          nonEmptyString(realtime.model) ??
          nonEmptyString(env.INKBOX_REALTIME_MODEL) ??
          DEFAULT_REALTIME_MODEL,
        voice:
          nonEmptyString(realtime.voice) ??
          nonEmptyString(env.INKBOX_REALTIME_VOICE) ??
          DEFAULT_REALTIME_VOICE,
        apiKeyEnvVar: realtimeKeyEnvVar,
        fallbackToInkboxSttTts:
          realtime.fallbackToInkboxSttTts ??
          boolEnv(env.INKBOX_REALTIME_FALLBACK_TO_INKBOX_STT_TTS) ??
          true,
      },
    },
  };
}
