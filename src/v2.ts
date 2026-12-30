import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { ClientError } from "@opencode/client";
import { Plugin } from "@opencode/plugin";
import { z } from "zod";
import { createInkboxRuntime } from "./client.js";
import { resolveConfig } from "./config.js";
import { refreshBackground } from "./gateway/background.js";
import { createStateStore, gatewayHome } from "./gateway/state.js";
import { registerGatewayOwner } from "./host/gateway-owner.js";
import { requestApproval } from "./host/v2-approval.js";
import { createV2Host } from "./host/v2-client.js";
import { createV2Connection, type V2Client, type V2Connection } from "./host/v2-connection.js";
import { projectHistory, readHistory } from "./host/v2-history.js";
import { configurationKey, InkboxHost, type ModelAccess, TurnPolicy } from "./host/v2-rpc.js";
import { RemoteTools } from "./remote-tools.js";
import { registerTools } from "./tools/index.js";
import { createVaultRuntime } from "./vault.js";

export default Plugin.define({
  id: "inkbox",
  async setup(ctx) {
    const config = resolveConfig(ctx.options);
    const instance = randomUUID();
    const installationKey = `installation/${ctx.location.directory}`;
    const savedInstallation = await ctx.storage.get(installationKey);
    const installation = typeof savedInstallation === "string" ? savedInstallation : randomUUID();
    await ctx.storage.set(installationKey, installation);
    const runtime = createInkboxRuntime(() => ({
      apiKey: config.apiKey,
      identity: config.identity,
      baseUrl: config.baseUrl,
    }));
    const vault = createVaultRuntime(runtime, { keyEnvVar: config.vaultKeyEnvVar });
    const connection = createV2Connection(config.gateway.serverUrl);
    const checked = {
      invalidate: () => connection.invalidate(),
      async get({
        retryHello = false,
        signal = retryHello ? AbortSignal.timeout(5000) : undefined,
      }: {
        retryHello?: boolean;
        signal?: AbortSignal;
      } = {}): Promise<V2Client> {
        const client = await connection.get();
        signal?.throwIfAborted();
        try {
          const result = await client
            .rpc(InkboxHost)
            .hello({}, { signal, location: { directory: ctx.location.directory } });
          if (result.instance !== instance)
            throw new Error(
              "OpenCode connection does not match this plugin instance. Configure the gateway server URL and authentication for this host.",
            );
          return client;
        } catch (error) {
          connection.invalidate();
          if (
            retryHello &&
            !signal?.aborted &&
            error instanceof ClientError &&
            error.reason === "Transport"
          ) {
            const cause = (error.cause as { name?: string } | undefined)?.name;
            if (cause !== "AbortError" && cause !== "TimeoutError") {
              const recovered = await checked.get({ signal });
              // Some hosts discard stderr. Retain only the latest recovery time.
              void ctx.storage
                .set("diagnostics/lastPolicyHandshakeRecoveryMs", Date.now())
                .catch(() => {});
              console.warn("[inkbox] OpenCode policy handshake recovered after one retry.");
              return recovered;
            }
          }
          throw error;
        }
      },
    } satisfies V2Connection;
    const host = createV2Host(checked, config);
    const remote = new RemoteTools(runtime, config, host, ctx.location.directory);
    const { tools: local } = registerTools({ runtime, config, vault, opencode: host });
    const tools = remote.wrap(local);
    await ctx.tool.transform((editor) => {
      for (const [name, definition] of Object.entries(tools))
        editor.add({
          name,
          description: definition.description,
          input: z.object(definition.args),
          options: { codemode: false },
          async execute(input, context) {
            const session = await ctx.session.get({ sessionID: context.sessionID });
            const directory = session.location.directory;
            if (!directory) throw new Error("OpenCode session directory is unavailable.");
            context.signal.throwIfAborted();
            const nativeContext = {
              callID: context.id,
              sessionID: context.sessionID,
              messageID: context.messageID,
              agent: context.agent,
              directory,
              worktree: directory,
              abort: context.signal,
              metadata: (update) => {
                void context.progress(update).catch(() => {});
              },
              ask: async (request) =>
                requestApproval(
                  await checked.get(),
                  {
                    ...request,
                    sessionID: context.sessionID,
                    messageID: context.messageID,
                    callID: context.id,
                    agent: context.agent,
                  },
                  context.signal,
                  config.outbound.askTimeoutMs,
                ),
            } satisfies import("@opencode-ai/plugin").ToolContext & { callID: string };
            const result = await definition.execute(input, nativeContext);
            if (typeof result === "string") return { content: result };
            return {
              content: [
                { type: "text" as const, text: result.output },
                ...(result.attachments ?? []).map((file) => ({
                  type: "file" as const,
                  uri: file.url,
                  mime: file.mime,
                  ...(file.filename !== undefined ? { name: file.filename } : {}),
                })),
              ],
              metadata: {
                ...result.metadata,
                ...(result.title !== undefined ? { title: result.title } : {}),
              },
            };
          },
        });
    });
    const key = (sessionID: string, messageID: string) => `turn/${sessionID}/${messageID}`;
    const backgrounds = new Map<
      string,
      { messageID: string; reference: string; sessionKey: string }
    >();
    // The gateway releases access only after owned producers have settled.
    // A restart drops these credentials. The turn providers have no usable
    // fallback key and must never inherit the event provider's credential.
    const access = new Map<string, ModelAccess & { messageID: string }>();
    const inserted = new WeakSet<object>();
    await ctx.rpc.register(InkboxHost, {
      hello: async () => {
        const stateProbe = createStateStore().read().hostProbe;
        return {
          version: 1 as const,
          instance,
          installation,
          ...(typeof stateProbe === "string" ? { stateProbe } : {}),
          configuration: configurationKey(config),
          tools: (await ctx.tool.list()).map((t) => t.id),
        };
      },
      releaseModel: async ({ sessionID, messageID }) => {
        if (access.get(sessionID)?.messageID === messageID) access.delete(sessionID);
        return {};
      },
      prepare: async ({ background, modelAccess, ...policy }) => {
        if (Boolean(background) !== Boolean(policy.requiresBackground))
          throw new Error("Incomplete conversation context.");
        const session = await ctx.session.get({ sessionID: policy.sessionID });
        if (session.location.directory !== ctx.location.directory)
          throw new Error("OpenCode session moved to another directory.");
        const saved = await ctx.storage.get(key(policy.sessionID, policy.messageID));
        if (saved && JSON.stringify(saved) !== JSON.stringify(policy))
          throw new Error("OpenCode prompt options changed for an existing message.");
        await ctx.storage.set(key(policy.sessionID, policy.messageID), policy);
        if (session.metadata?.inkboxHost !== 1)
          await ctx.session.update({
            sessionID: policy.sessionID,
            metadata: { ...session.metadata, inkboxHost: 1 },
          });
        // One active message per session. A tool loop can make several
        // model requests, each with a freshly assembled system prompt.
        access.delete(policy.sessionID);
        if (modelAccess) {
          if (access.size >= 128) throw new Error("Model access capacity reached.");
          access.set(policy.sessionID, { ...modelAccess, messageID: policy.messageID });
        }
        backgrounds.delete(policy.sessionID);
        if (background) {
          backgrounds.set(policy.sessionID, { messageID: policy.messageID, ...background });
          if (backgrounds.size > 256) backgrounds.delete(backgrounds.keys().next().value!);
        }
        return { ready: true as const, backgroundReady: Boolean(background) };
      },
    });
    await ctx.session.hook("http.request", async (event) => {
      let sessionID: string = event.sessionID;
      let grant = access.get(sessionID);
      for (let depth = 0; !grant && access.size && depth < 16; depth++) {
        const session = await ctx.session.get({ sessionID });
        if (!session.parentID || session.location.directory !== ctx.location.directory) return;
        sessionID = session.parentID;
        grant = access.get(sessionID);
      }
      if (!grant) return;
      const url = new URL(event.request.url);
      if (
        grant.providerID !== event.model.providerID ||
        grant.modelID !== event.model.id ||
        `${url.origin}/v1` !== grant.baseURL ||
        !["/v1/responses", "/v1/messages", "/v1/chat/completions"].includes(url.pathname)
      )
        throw new Error("Unapproved model request.");
      const headers = new Headers(event.request.headers);
      headers.delete("authorization");
      headers.delete("x-api-key");
      if (url.pathname === "/v1/messages") headers.set("x-api-key", grant.key);
      else headers.set("authorization", `Bearer ${grant.key}`);
      event.request = new Request(event.request, { headers, redirect: "error" });
    });
    await ctx.session.hook("prompt", async (event) => {
      if (event.metadata?.inkboxHost !== 1) return;
      if (!(await ctx.storage.get(key(event.sessionID, event.messageID))))
        throw new Error(
          "Inkbox prompt options are unavailable. Reconnect the gateway before retrying.",
        );
    });
    const policyFor = async (sessionID: string, messageID?: string) => {
      if ((await ctx.session.get({ sessionID })).metadata?.inkboxHost !== 1) return undefined;
      // Policy checks run before model requests and tool calls. Only the handshake is retried.
      // Keep gateway retries separate so no tool or prompt is replayed.
      const client = await checked.get({ retryHello: true });
      const history = await readHistory(client, sessionID);
      const projection = projectHistory(history, sessionID);
      const source = messageID
        ? projection.messages.find((message) => message.info.id === messageID)?.info
        : { parentID: projection.parentID, sourceAmbiguous: projection.ambiguous };
      if (!source || source.sourceAmbiguous) {
        if (
          history.some((message) => message.type === "user" && message.metadata?.inkboxHost === 1)
        )
          throw new Error(
            "OpenCode request source is unavailable. Stop overlapping work before retrying.",
          );
        return undefined;
      }
      if (!source.parentID) return undefined;
      const user = history.find((message) => message.id === source.parentID);
      if (!user) return undefined;
      const saved = await ctx.storage.get(key(sessionID, user.id));
      if (!saved && user.metadata?.inkboxHost === 1)
        throw new Error(
          "Inkbox prompt options are unavailable. Reconnect the gateway before retrying.",
        );
      return saved ? TurnPolicy.parse(saved) : undefined;
    };
    await ctx.session.hook("context", async (event) => {
      const policy = await policyFor(event.sessionID);
      if (!policy) return;
      if (policy.requiresBackground) {
        const background = backgrounds.get(policy.sessionID);
        if (background?.messageID !== policy.messageID)
          throw new Error("Conversation context unavailable.");
        // Some hosts reuse the system array. Remove only our previous insertion.
        for (let i = event.system.length - 1; i >= 0; i--)
          if (inserted.has(event.system[i]!)) event.system.splice(i, 1);
        const current = await refreshBackground(
          { config, inkbox: runtime },
          { backgroundRef: background.reference },
        );
        if (
          backgrounds.get(policy.sessionID) !== background ||
          current?.session_key !== background.sessionKey
        )
          throw new Error("Conversation context unavailable.");
        if (current.context) {
          const part = { type: "text" as const, text: current.context };
          inserted.add(part);
          event.system.push(part);
        }
      }
      if (policy.system) event.system.push({ type: "text", text: policy.system });
      if (policy.tools)
        for (const name of Object.keys(event.tools))
          if (policy.tools[name] !== true) delete event.tools[name];
    });
    await ctx.tool.hook("execute.before", async (event) => {
      const policy = await policyFor(event.sessionID, event.messageID);
      if (policy?.tools && policy.tools[event.tool] !== true)
        throw new Error("This tool is unavailable for the current request.");
    });
    const directory = resolve(config.gateway.projectDirectory ?? ctx.location.directory);
    if (
      config.gateway.enabled &&
      config.gateway.mode === "plugin" &&
      resolve(ctx.location.directory) === directory
    ) {
      const disposeGateway = registerGatewayOwner(
        resolve(gatewayHome()),
        {
          directory,
          async start() {
            const { startGateway } = await import("./gateway/index.js");
            return startGateway({
              inkbox: runtime,
              opencode: host,
              config,
              directory,
              ownsProcess: false,
            });
          },
        },
        () => console.error("[inkbox] gateway startup failed. Run inkbox-opencode doctor."),
      );
      return async () => {
        remote.close();
        await disposeGateway();
      };
    }
    return () => {
      remote.close();
    };
  },
});
