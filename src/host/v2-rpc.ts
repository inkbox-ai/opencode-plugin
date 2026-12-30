import { createHash } from "node:crypto";
import { Rpc } from "@opencode/plugin/rpc";
import { z } from "zod";
import type { ResolvedConfig } from "../config.js";
import { gatewayHome } from "../gateway/state.js";

export const TurnPolicy = z.object({
  sessionID: z.string(),
  messageID: z.string(),
  system: z.string().optional(),
  requiresBackground: z.boolean().optional(),
  tools: z.record(z.string(), z.boolean()).optional(),
});
export type TurnPolicy = z.infer<typeof TurnPolicy>;

export const ModelAccess = z.object({
  modelID: z.string().min(1),
  providerID: z.string().min(1),
  key: z.string().min(1),
  baseURL: z.string().regex(/^http:\/\/127\.0\.0\.1:\d+\/v1$/),
});
export type ModelAccess = z.infer<typeof ModelAccess>;

export const InkboxHost = Rpc.define({
  id: "inkbox.host",
  events: {},
  methods: {
    hello: {
      input: z.object({}),
      output: z.object({
        version: z.literal(1),
        instance: z.string(),
        installation: z.string(),
        stateProbe: z.string().optional(),
        configuration: z.string(),
        tools: z.array(z.string()),
      }),
    },
    releaseModel: {
      input: z.object({ sessionID: z.string(), messageID: z.string() }),
      output: z.object({}),
    },
    prepare: {
      input: TurnPolicy.extend({
        modelAccess: ModelAccess.optional(),
        background: z
          .object({
            reference: z.string().min(1),
            sessionKey: z.string().min(1),
          })
          .optional(),
      }),
      output: z.object({ ready: z.literal(true), backgroundReady: z.boolean().optional() }),
    },
  },
});

export function configurationKey(config: ResolvedConfig): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        identity: config.identity,
        baseUrl: config.baseUrl,
        home: gatewayHome(),
        slack: config.gateway.slackEnabled,
        imessage: config.gateway.imessageThreadedReplies,
      }),
    )
    .digest("hex");
}
