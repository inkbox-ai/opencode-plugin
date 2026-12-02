import { describe, expect, it } from "vitest";
import { classifyModelFailure } from "../../src/gateway/model-failure.js";

describe("classifyModelFailure", () => {
  it.each([
    [
      {
        name: "APIError",
        data: {
          message: "You exceeded your current quota",
          statusCode: 429,
          responseBody: '{"error":{"code":"insufficient_quota"}}',
        },
      },
      "model_quota_exceeded",
    ],
    [
      { name: "APIError", data: { message: "Payment Required", statusCode: 402 } },
      "model_quota_exceeded",
    ],
    [
      {
        name: "UnknownError",
        data: { message: "Your credit balance is too low to access the API." },
      },
      "model_quota_exceeded",
    ],
    ["Quota exceeded. Check your plan and billing details.", "model_quota_exceeded"],
    [
      { name: "UnknownError", data: { message: '{"error":{"code":"payment_required"}}' } },
      "model_quota_exceeded",
    ],
    [
      { name: "ProviderAuthError", data: { providerID: "p", message: "no key" } },
      "model_auth_failed",
    ],
    [
      { name: "APIError", data: { message: "Incorrect API key provided", statusCode: 401 } },
      "model_auth_failed",
    ],
    [{ name: "APIError", data: { message: "Forbidden", statusCode: 403 } }, "model_auth_failed"],
    [
      {
        name: "APIError",
        data: {
          message: "The model does not exist",
          statusCode: 404,
          responseBody: "model_not_found",
        },
      },
      "model_auth_failed",
    ],
    [
      { name: "APIError", data: { message: "Rate limit reached", statusCode: 429 } },
      "model_unavailable",
    ],
    [
      { name: "APIError", data: { message: "Service Unavailable", statusCode: 503 } },
      "model_unavailable",
    ],
    [{ name: "APIError", data: { message: "Overloaded", statusCode: 529 } }, "model_unavailable"],
    [{ name: "UnknownError", data: { message: "read ECONNRESET" } }, "model_unavailable"],
  ])("classifies %j", (error, code) => {
    expect(classifyModelFailure(error)).toBe(code);
  });

  it.each([
    undefined,
    { name: "APIError", data: { message: "model unavailable" } },
    { name: "MessageAbortedError", data: { message: "aborted" } },
    { name: "MessageOutputLengthError", data: {} },
    { name: "UnknownError", data: { message: "prompt is too long" } },
    { name: "UnknownError", data: { message: "billing webhook returned 400" } },
    new Error("Durable turn lease was lost."),
  ])("leaves %j unclassified", (error) => {
    expect(classifyModelFailure(error)).toBeUndefined();
  });
});
