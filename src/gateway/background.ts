import { randomUUID } from "node:crypto";

// Queues can keep a reference but never the temporary model input.
const inputs = new Map<string, string>();

export function rememberBackground(text: string) {
  const reference = randomUUID();
  inputs.set(reference, text);
  setTimeout(() => inputs.delete(reference), 30 * 60_000).unref();
  return reference;
}

export function hasBackground(reference: string) {
  return inputs.has(reference);
}

export function takeBackground(reference: string) {
  const input = inputs.get(reference);
  inputs.delete(reference);
  return input;
}
