export const REFUSALS = {
  included_credits_unavailable: [402, "payment required", "model_quota_exceeded"],
  included_credits_exhausted: [402, "payment required", "model_quota_exceeded"],
  spending_limit_reached: [402, "payment required", "model_quota_exceeded"],
  model_capacity_reserved: [429, "model capacity reserved", "model_quota_exceeded"],
  customer_model_key_rejected: [401, "model key invalid", "model_auth_failed"],
  customer_credits_exhausted: [402, "payment required", "model_quota_exceeded"],
} as const;

/** An assistant error as OpenCode records it for a model call the Inkbox gateway refused. */
export function refusedError(reason: keyof typeof REFUSALS) {
  const [statusCode, label] = REFUSALS[reason];
  return {
    name: "APIError",
    data: {
      message: `${label}: ${reason}`,
      statusCode,
      isRetryable: false,
      responseHeaders: { "content-type": "application/json" },
      responseBody: JSON.stringify({
        error: {
          code: label.replaceAll(" ", "_"),
          reason,
          message: `${label}: ${reason}`,
          type: "invalid_request_error",
        },
      }),
    },
  };
}
