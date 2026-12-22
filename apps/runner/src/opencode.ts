import { postModelJson } from "./provider-http.ts";
import type { ProviderObservation } from "./provider-usage.ts";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function opencodeMessage(model: string, instructions: string, payload: string, apiKey: string, signal?: AbortSignal,
  observe?: (value: ProviderObservation) => void): Promise<string> {
  const reply = await postModelJson("https://opencode.ai/inference/openai/v1/chat/completions", apiKey, {
    model, max_tokens: 3000, stream: false,
    messages: [{ role: "system", content: instructions }, { role: "user", content: payload }],
  }, signal);
  if (observe && record(reply)) {
    const reported = reply.model;
    const safeModel = typeof reported === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(model)
      && reported.length <= 128 && (reported === model || reported.startsWith(model + "-")
        && /^(?:\d{4}-\d{2}-\d{2}|\d{8})$/.test(reported.slice(model.length + 1))) ? reported : null;
    const usage = record(reply.usage) ? reply.usage : {};
    const opencode = record(usage.opencode) ? usage.opencode : {};
    const tokens = record(opencode.tokens) ? opencode.tokens : {};
    const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
    const parts = [tokens.input, tokens.cache_read, tokens.cache_write_5m, tokens.cache_write_1h].map(count);
    let inputTokens: number | null = 0;
    for (const part of parts) {
      if (part === null || !Number.isSafeInteger(inputTokens + part)) { inputTokens = null; break; }
      inputTokens += part;
    }
    observe({model: safeModel, inputTokens, outputTokens: count(tokens.output)});
  }
  const invalid = new Error("OpenCode returned an incomplete or unsupported response.");
  if (!record(reply) || reply.error != null || !Array.isArray(reply.choices) || reply.choices.length !== 1) throw invalid;
  const choice: unknown = reply.choices[0];
  if (!record(choice) || choice.finish_reason !== "stop" || !record(choice.message)) throw invalid;
  const message = choice.message;
  if (message.role !== "assistant" || message.refusal != null || message.function_call != null
    || (message.tool_calls != null && !(Array.isArray(message.tool_calls) && message.tool_calls.length === 0))
    || typeof message.content !== "string" || !message.content.trim() || Buffer.byteLength(message.content) > 16 * 1024) throw invalid;
  return message.content;
}
