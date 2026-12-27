import { createHash } from "node:crypto";
import { join } from "node:path";
import { type RemoteCallOptions, RemoteMcp, type RemoteTool } from "@inkbox/sdk/remote-mcp";
import type { ToolContext, ToolDefinition } from "@opencode-ai/plugin";
import { z } from "zod";
import type { InkboxRuntime } from "./client.js";
import type { ResolvedConfig } from "./config.js";
import { assertHostedToolAllowed } from "./gateway/hosted-call-registry.js";
import { createStateStore, type DurableTurn, gatewayHome } from "./gateway/state.js";
import type { HostClient } from "./host/types.js";
import { approveOutbound, checkOutboundRecipients } from "./permissions.js";
import {
  prepareSchedule,
  requesterGuidance,
  type ScheduleHints,
  scheduleResult,
} from "./schedule-requester.js";
import {
  directReply,
  messageKey,
  replyJournal,
  sendTerminalReply,
  sourceHash,
} from "./terminal-reply.js";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const aliases: Record<string, string> = {
  inkbox_lookup_contact: "inkbox_contacts_list",
  inkbox_list_contacts: "inkbox_contacts_list",
  inkbox_get_contact: "inkbox_contact_get",
  inkbox_create_contact: "inkbox_contact_create",
  inkbox_update_contact: "inkbox_contact_update",
  inkbox_delete_contact: "inkbox_contact_delete",
};
type NativeContext = ToolContext & { callID?: string };
const revision = z
  .number()
  .int()
  .nonnegative()
  .describe("The schedule's `revision` from inkbox_schedules_list; a stale value is refused.");
const timing = z.object({
  kind: z
    .enum(["once", "interval", "cron"])
    .describe(
      "`once` runs at `at`; `interval` repeats every `seconds`; `cron` follows `expression`.",
    ),
  at: z
    .string()
    .optional()
    .describe("For `once`: ISO 8601 time with a UTC offset, such as 2027-01-15T09:00:00-05:00."),
  seconds: z
    .number()
    .int()
    .min(60)
    .max(31_536_000)
    .optional()
    .describe("For `interval`: seconds between runs, at least 60."),
  expression: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe(
      "For `cron`: five-field cron expression, such as `0 9 * * 1-5` for weekdays at 9:00.",
    ),
  timezone: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe("IANA time zone, such as America/New_York. Required for `cron`."),
});
// Listed as ordinary tools for a hosted agent, so it can manage its schedules without a catalog lookup.
const SCHEDULE_TOOLS = {
  inkbox_schedule_create: {
    description:
      "Schedule a prompt for this agent to run once, on an interval, or on a cron expression." +
      requesterGuidance,
    args: {
      name: z.string().min(1).max(200).describe("Short name shown in the schedule list."),
      prompt: z.string().min(1).max(4096).describe("Instructions the agent runs each time."),
      timing,
      enabled: z.boolean().optional().describe("Set false to create the schedule paused."),
    },
  },
  inkbox_schedules_list: {
    description:
      "List this agent's schedules with their prompt, timing, next run and current revision.",
    args: {
      after: z.string().optional().describe("`next_cursor` from the previous page."),
      limit: z.number().int().min(1).max(100).optional(),
    },
  },
  inkbox_schedule_update: {
    description:
      "Change a schedule's name, prompt or timing, or pause or resume it. Omitted fields keep their values.",
    args: {
      schedule_id: z.string().describe("Schedule id from inkbox_schedules_list."),
      expected_revision: revision,
      name: z.string().min(1).max(200).optional(),
      prompt: z.string().min(1).max(4096).optional(),
      timing: timing.optional(),
      enabled: z.boolean().optional().describe("false pauses the schedule; true resumes it."),
    },
  },
  inkbox_schedule_delete: {
    description: "Delete one of this agent's schedules.",
    args: {
      schedule_id: z.string().describe("Schedule id from inkbox_schedules_list."),
      expected_revision: revision,
    },
  },
} satisfies Record<string, Pick<ToolDefinition, "description" | "args">>;
type Binding = { parentID: string; turn?: DurableTurn; validate(): Promise<void> };
type Catalog = {
  remote?: RemoteMcp;
  tools: RemoteTool[];
  held?: boolean;
  identityId?: string;
  hints?: ScheduleHints;
};

export class RemoteTools {
  private readonly nativeCalls = new WeakMap<
    object,
    { sessionID: string; callID: string; tool: string }
  >();
  private readonly catalogs = new Map<string, Promise<Catalog>>();
  private closed = false;
  constructor(
    private readonly runtime: InkboxRuntime,
    private readonly config: ResolvedConfig,
    private readonly host: HostClient,
    private readonly directory: string,
    private readonly home = gatewayHome(),
  ) {}

  before(
    input: { sessionID: string; callID: string; tool: string },
    output: { args: unknown },
  ): void {
    if (output.args && typeof output.args === "object") this.nativeCalls.set(output.args, input);
  }

  wrap(tools: Record<string, ToolDefinition>): Record<string, ToolDefinition> {
    for (const [name, definition] of Object.entries(tools)) {
      if (!aliases[name]) continue;
      const local = definition.execute;
      tools[name] = {
        ...definition,
        execute: async (args, context) => {
          const source = await this.binding(context);
          const catalog = await this.catalog(context, source);
          if (catalog.held) return local(args, context);
          return this.result(
            await this.call(
              name,
              aliases[name],
              contactArguments(name, args),
              args,
              context,
              source,
              catalog,
            ),
          );
        },
      };
    }
    const schedules: Record<string, ToolDefinition> = {};
    if (process.env.INKBOX_HOSTED_MODE === "1") {
      for (const [name, definition] of Object.entries(SCHEDULE_TOOLS)) {
        schedules[name] = {
          ...definition,
          execute: async (args: Record<string, unknown>, context) => {
            const source = await this.binding(context);
            const catalog = await this.catalog(context, source);
            const values = Object.fromEntries(
              Object.entries(args).filter(([, value]) => value !== undefined),
            );
            return this.result(await this.call(name, name, values, args, context, source, catalog));
          },
        };
      }
    }
    return {
      ...tools,
      ...schedules,
      inkbox_remote_tools: {
        description:
          "Read the current Inkbox tool catalog with complete JSON schemas and annotations. Use the exact discovered schema before calling a remote tool.",
        args: { name: z.string().optional(), offset: z.number().int().nonnegative().optional() },
        execute: async (args: { name?: string; offset?: number }, context) => {
          assertHostedToolAllowed(context.sessionID, "inkbox_remote_tools");
          const source = await this.binding(context);
          const catalog = await this.catalog(context, source);
          if (!catalog.remote) throw new Error("Remote tools are unavailable for this identity.");
          const offset = args.offset ?? 0;
          if (offset > catalog.tools.length) throw new Error("Invalid catalog offset.");
          await source.validate();
          return this.result({
            tools: args.name
              ? catalog.tools.filter((t) => t.name === args.name)
              : catalog.tools.slice(offset, offset + 32),
            next_offset: !args.name && offset + 32 < catalog.tools.length ? offset + 32 : null,
          });
        },
      },
      inkbox_remote_call: {
        description:
          "Execute a tool discovered by inkbox_remote_tools using its full JSON arguments. Preserves the native call identity when reconciling an uncertain result." +
          (process.env.INKBOX_HOSTED_MODE === "1" ? requesterGuidance : ""),
        args: { name: z.string(), arguments: z.record(z.string(), z.unknown()) },
        execute: async (args: { name: string; arguments: Record<string, unknown> }, context) => {
          const source = await this.binding(context);
          const catalog = await this.catalog(context, source);
          return this.result(
            await this.call(
              "inkbox_remote_call",
              args.name,
              args.arguments,
              args,
              context,
              source,
              catalog,
            ),
          );
        },
      },
      inkbox_reply_current: {
        description:
          "Send the final text reply to the admitted incoming email or direct SMS. Email defaults to reply-all including CC. For a sender-only answer use audience=sender. Do not send a separate confirmation. Use ordinary tools for progress or unrelated messages.",
        args: {
          text: z.string().min(1).max(12000),
          audience: z.enum(["all", "sender"]).optional(),
        },
        execute: async (args: { text: string; audience?: string }, context) => {
          const source = await this.binding(context);
          const catalog = await this.catalog(context, source);
          if (!source.turn || !catalog.remote)
            throw new Error("A final reply requires an admitted incoming message.");
          const result = await sendTerminalReply(
            catalog.remote,
            this.runtime,
            source.turn,
            args.text,
            source.validate,
            this.home,
            (name, payload, operation, path, submitted) =>
              this.call("inkbox_reply_current", name, payload, args, context, source, catalog, {
                callIdentity: operation,
                journalPath: path,
                beforeSubmit: submitted,
              }),
            args.audience,
          );
          return this.result(result);
        },
      },
    };
  }

  private result(value: unknown) {
    return { output: JSON.stringify(value), metadata: { inkboxRemote: value } };
  }

  private operation(name: string, args: object, ctx: NativeContext, source: Binding): string {
    const observed = this.nativeCalls.get(args);
    const call =
      ctx.callID ??
      (observed?.sessionID === ctx.sessionID && observed.tool === name
        ? observed.callID
        : undefined);
    if (!call) throw new Error("A trusted native tool-call identity is required.");
    return hash([ctx.sessionID, source.parentID, call]);
  }

  private async binding(ctx: ToolContext): Promise<Binding> {
    const read = async () => {
      ctx.abort.throwIfAborted();
      if (this.closed) throw new Error("The tool owner has closed.");
      const response = await this.host.session.message({
        path: { id: ctx.sessionID, messageID: ctx.messageID },
        query: { directory: this.directory },
      });
      const info = response.data?.info;
      if (
        !info ||
        info.id !== ctx.messageID ||
        info.sessionID !== ctx.sessionID ||
        info.role !== "assistant" ||
        typeof info.parentID !== "string" ||
        !info.parentID
      )
        throw new Error("The native tool source is unavailable.");
      return info.parentID;
    };
    const parentID = await read();
    const state = createStateStore(this.home);
    const matches = state
      .listTurns()
      .filter((t) => t.sessionID === ctx.sessionID && t.messageID === parentID);
    if (matches.length > 1) throw new Error("The incoming tool source is ambiguous.");
    const turn = matches[0];
    const validate = async () => {
      if ((await read()) !== parentID) throw new Error("The native tool source changed.");
      if (turn) {
        const current = state.getTurn(turn.id);
        if (
          current?.state !== "submitted" ||
          current.executionFenced ||
          current.ownerId !== turn.ownerId ||
          current.sessionID !== ctx.sessionID ||
          current.replyTarget?.messageId !== turn.replyTarget?.messageId ||
          current.replyTarget?.channel !== turn.replyTarget?.channel ||
          current.replyTarget?.group !== turn.replyTarget?.group ||
          current.messageID !== parentID
        )
          throw new Error("The incoming message no longer authorizes this tool.");
      }
    };
    await validate();
    return { parentID, turn, validate };
  }

  private async catalog(ctx: ToolContext, source: Binding): Promise<Catalog> {
    const key = hash([ctx.sessionID, source.parentID]);
    let pending = this.catalogs.get(key);
    if (!pending) {
      if (this.catalogs.size >= 4096) this.catalogs.delete(this.catalogs.keys().next().value!);
      pending = (async () => {
        const client = await this.runtime.getClient();
        const account = await client.whoami();
        if (
          ["api_key.admin_scoped", "api_key.agent_scoped.unclaimed"].includes(
            account.authSubtype ?? "",
          )
        )
          return { tools: [], held: true };
        if (account.authSubtype !== "api_key.agent_scoped.claimed")
          throw new Error("Remote tools require current claimed identity authority.");
        const identity = await this.runtime.getIdentity();
        const remote = new RemoteMcp({
          apiKey: client._apiKey,
          baseUrl: client._baseUrl,
          identity: identity.id,
          journalPath: join(this.home, "remote-calls", hash(ctx.sessionID)),
        });
        const tools = await remote.refresh({ signal: ctx.abort });
        const excluded = new Set(this.config.remoteToolsExclude ?? []);
        return {
          remote,
          identityId: identity.id,
          tools: tools.filter((tool) => !excluded.has(tool.name)),
        };
      })();
      this.catalogs.set(key, pending);
    } else {
      this.catalogs.delete(key);
      this.catalogs.set(key, pending);
    }
    const result = await pending;
    await source.validate();
    return result;
  }

  private async call(
    local: string,
    name: string,
    args: Record<string, unknown>,
    nativeArgs: object,
    ctx: ToolContext,
    source: Binding,
    catalog: Catalog,
    options: Partial<RemoteCallOptions> = {},
  ) {
    assertHostedToolAllowed(ctx.sessionID, local);
    if (!catalog.remote) throw new Error("Remote tools are unavailable for this identity.");
    if (this.config.remoteToolsExclude?.includes(name))
      throw new Error(`Inkbox tool ${name} is not available.`);
    const operation = this.operation(local, nativeArgs, ctx, source);
    if (this.config.outbound.allowedRecipients.length) {
      const descriptor = catalog.tools.find((tool) => tool.name === name);
      if (descriptor?.annotations?.readOnlyHint !== true) {
        const approved = args.approved_recipients as
          | { to?: unknown; cc?: unknown; bcc?: unknown }
          | undefined;
        const recipients =
          name === "inkbox_email_reply" && approved
            ? [approved.to, approved.cc, approved.bcc].flatMap((value) =>
                Array.isArray(value) ? value : [],
              )
            : name === "inkbox_text_send" && Array.isArray(args.to)
              ? args.to
              : undefined;
        if (
          !recipients ||
          !recipients.length ||
          recipients.some((value) => typeof value !== "string")
        )
          throw new Error(
            "This remote operation cannot be checked against the configured recipient allowlist. Use the corresponding local tool.",
          );
        const blocked = checkOutboundRecipients(
          recipients as string[],
          this.config.outbound.allowedRecipients,
        );
        if (blocked) throw new Error(blocked);
      }
    }
    const incoming =
      source.turn?.kind === "normal" &&
      source.turn.deliver &&
      source.turn.replyTarget &&
      !source.turn.companion;
    const target = source.turn?.replyTarget;
    let missing: boolean | undefined;
    if (
      process.env.INKBOX_HOSTED_MODE === "1" &&
      name === "inkbox_schedule_create" &&
      target?.channel === "email" &&
      typeof args.prompt === "string" &&
      catalog.identityId &&
      catalog.tools.some((tool) => tool.name === name)
    ) {
      const original = structuredClone(args);
      catalog.hints ??= new Map();
      const prepared = await prepareSchedule(
        this.runtime,
        catalog.identityId,
        catalog.tools,
        catalog.hints,
        operation,
        args.prompt,
        incoming && !target.group && !target.companion && !target.companionMode
          ? target.messageId
          : undefined,
      );
      await source.validate();
      args = { ...original, prompt: prepared.prompt };
      missing = prepared.missing;
    }
    const permission = incoming
      ? this.config.gateway.outboundApproval
      : this.config.outbound.approval;
    if (permission !== "auto") {
      await approveOutbound(
        ctx,
        {
          ...this.config,
          outbound: { ...this.config.outbound, approval: "ask", allowedRecipients: [] },
        },
        {
          tool: "inkbox_remote_call",
          recipients: [],
          patterns: [name],
          summary: `Run Inkbox tool ${name}`,
          metadata: {
            inkboxRemoteTool: name,
            ...(missing !== undefined ? { inkboxSchedule: structuredClone(args) } : {}),
            inkboxReadOnly: catalog.tools.find((tool) => tool.name === name)?.annotations
              ?.readOnlyHint,
          },
        },
      );
    }
    await source.validate();
    const event = source.turn;
    if (
      !options.beforeSubmit &&
      name === "inkbox_email_reply" &&
      event?.kind === "normal" &&
      incoming &&
      event.replyTarget?.channel === "email" &&
      event.replyTarget.messageId &&
      typeof args.message_id === "string" &&
      messageKey(args.message_id) === messageKey(event.replyTarget.messageId)
    ) {
      return directReply(
        catalog.remote,
        sourceHash(event),
        replyJournal(this.home, event),
        args,
        operation,
        source.validate,
        ctx.abort,
      );
    }
    const result = await catalog.remote.call(name, args, {
      ...options,
      callIdentity: options.callIdentity ?? operation,
      beforeExecute: source.validate,
      signal: ctx.abort,
    });
    return missing === undefined ? result : scheduleResult(result, missing);
  }

  close(): void {
    this.closed = true;
    this.catalogs.clear();
  }
}

export function contactArguments(
  name: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const values = Object.fromEntries(
    Object.entries(args)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [
        key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
        value,
      ]),
  );
  if (name === "inkbox_lookup_contact" && Object.values(values).filter(Boolean).length !== 1)
    throw new Error("Specify one lookup criterion.");
  if (!["inkbox_create_contact", "inkbox_update_contact"].includes(name)) return values;
  const { contact_id, ...fields } = values;
  for (const key of ["emails", "phones"]) {
    const entries = fields[key];
    if (Array.isArray(entries))
      fields[key] = entries.map((entry) => ({
        [key === "phones" ? "value_e164" : "value"]: entry.value,
        label: entry.label ?? null,
        is_primary: entry.isPrimary ?? false,
      }));
  }
  return {
    ...(name === "inkbox_create_contact" ? { contact: fields } : { contact_id, patch: fields }),
  };
}
