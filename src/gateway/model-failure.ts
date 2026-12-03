export type ModelFailureCode = "model_quota_exceeded" | "model_auth_failed" | "model_unavailable";

export const MODEL_FAILURE_CODES: readonly ModelFailureCode[] = [
  "model_quota_exceeded",
  "model_auth_failed",
  "model_unavailable",
];

/** A turn the model provider refused or could not serve; the turn has ended. */
export class ModelTurnError extends Error {
  constructor(
    message: string,
    readonly code: ModelFailureCode,
  ) {
    super(message);
  }
}

const QUOTA =
  /insufficient[_ ]quota|usage[_ ]?limit[_ ]?exceeded|quota[_ ]exceeded|exceeded your current quota|credit balance is too low|insufficient[_ ](?:balance|credits?|funds)|run out of credits|billing[_ ](?:error|details)|spending limit|payment[_ ]required/i;
const AUTH =
  /invalid[_ ]api[_ ]key|incorrect api key|authentication[_ ](?:error|failed)|permission[_ ]error|unauthori[sz]ed|model[_ ]not[_ ]found|does not have access to (?:the )?model|invalid[_ ]credential|missing[_ ]credential/i;
const UNAVAILABLE =
  /rate[_ ]limit|overloaded|temporarily unavailable|service unavailable|internal server error|bad gateway|gateway timeout|econnreset|econnrefused|etimedout|socket hang up|connection (?:reset|refused|error)|network connection/i;

/**
 * Maps an error reported for a model call to a failure code. Anything not
 * clearly a quota, credential or provider-availability failure stays unclassified.
 */
export function classifyModelFailure(error: unknown): ModelFailureCode | undefined {
  if (!error) return undefined;
  const value = (typeof error === "object" ? error : {}) as Record<string, any>;
  const data = (value.data && typeof value.data === "object" ? value.data : {}) as Record<
    string,
    any
  >;
  const status = [value.status, value.statusCode, value.status_code, data.statusCode, data.status]
    .map(Number)
    .find((candidate) => Number.isInteger(candidate) && candidate > 0);
  const text = [
    typeof error === "string" ? error : "",
    value.message,
    value.code,
    value.type,
    data.message,
    data.code,
    data.type,
    data.responseBody,
    typeof value.response?.body === "string"
      ? value.response.body
      : value.response?.body
        ? JSON.stringify(value.response.body)
        : undefined,
  ]
    .filter((part) => typeof part === "string")
    .join(" ");
  if (status === 402 || QUOTA.test(text)) return "model_quota_exceeded";
  if (status === 401 || status === 403 || value.name === "ProviderAuthError" || AUTH.test(text))
    return "model_auth_failed";
  if (status === 429 || (status !== undefined && status >= 500 && status < 600))
    return "model_unavailable";
  if (UNAVAILABLE.test(text)) return "model_unavailable";
  return undefined;
}
