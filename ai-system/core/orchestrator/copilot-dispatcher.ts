import { PATCH_OPS_JSON_SCHEMA, PATCH_TOOL_NAME } from "@ai-coding/shared";
import type { DispatchRequest, ModelDispatcher, PatchOp, Result } from "@ai-coding/shared";

import { EmptyCompletionError } from "../../../src/errors/classify-error";
import { parsePatchOps } from "./patch-contract";
import { boundedPayload } from "./patch-parse-diagnostic";

const COPILOT_CHAT_URL = "https://api.githubcopilot.com/chat/completions";

/**
 * Translate an internal model ID to the Copilot catalog name sent on the wire.
 *
 * Internal IDs may be namespaced with a leading `copilot/` prefix to keep them
 * distinct from same-named models served by other providers (e.g. the internal
 * `copilot/claude-sonnet-5` is Copilot-served, whereas the bare
 * `claude-sonnet-5` is Anthropic-native). Copilot's `/chat/completions`
 * catalog expects the bare name, so the prefix is stripped here. IDs without
 * the prefix pass through unchanged.
 *
 * @param modelId - The internal model ID from the dispatch request.
 * @returns The catalog model name to send as `body.model`.
 */
export function toCopilotWireModel(modelId: string): string {
  const prefix = "copilot/";
  return modelId.startsWith(prefix) ? modelId.slice(prefix.length) : modelId;
}

interface CopilotChoice {
  readonly finish_reason?: string;
  readonly message?: {
    readonly content: string;
    readonly tool_calls?: readonly CopilotToolCall[];
  };
}

interface CopilotToolCall {
  readonly id: string;
  readonly type: string;
  readonly function: {
    readonly name: string;
    /** JSON-encoded arguments string -- OpenAI-shaped, unlike Anthropic's pre-parsed `input`. */
    readonly arguments: string;
  };
}

/** Token usage block of an OpenAI-shaped chat completion, when present. */
interface CopilotUsage {
  readonly prompt_tokens?: number;
  readonly completion_tokens?: number;
}

interface CopilotChatResponse {
  readonly choices?: readonly CopilotChoice[];
  readonly usage?: CopilotUsage;
}

/** Thrown when Copilot stops a completion because its content filter tripped. */
export class ContentFilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContentFilterError";
  }
}

/** Thrown when Copilot truncates a completion at the output-token limit. */
export class OutputTruncatedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OutputTruncatedError";
  }
}

/**
 * Map a Copilot `finish_reason` to the corresponding named error, or
 * `undefined` when the completion stopped normally. `content_filter` is a
 * deterministic logic failure (fail fast); `length` means the output hit the
 * token ceiling and is retryable with a larger budget.
 *
 * @param finishReason - The `finish_reason` from the first choice, if any.
 */
function finishReasonError(finishReason: string | undefined): Error | undefined {
  if (finishReason === "content_filter") {
    return new ContentFilterError("Copilot stopped the completion: content filter triggered");
  }
  if (finishReason === "length") {
    return new OutputTruncatedError(
      "Copilot truncated the completion at the output-token limit; raise AI_CODING_MAX_OUTPUT_TOKENS and retry",
    );
  }
  return undefined;
}

/** Character length of the prompt actually sent (system plus user message). */
function promptChars(request: DispatchRequest): number {
  return request.prompt.length + (request.system?.length ?? 0);
}

/** Render a response's `usage` block for diagnostics. */
function describeUsage(data: CopilotChatResponse): string {
  const usage = data.usage;
  if (usage === undefined) return "usage=unknown";
  return `usage=prompt_tokens:${usage.prompt_tokens ?? "?"},completion_tokens:${usage.completion_tokens ?? "?"}`;
}

/** Dispatcher that sends prompts to GitHub Copilot's chat completions API. */
export class CopilotDispatcher implements ModelDispatcher {
  private readonly token: string;
  private readonly endpoint: string;

  constructor(token: string, endpoint: string = COPILOT_CHAT_URL) {
    this.token = token;
    this.endpoint = endpoint;
  }

  async dispatch(request: DispatchRequest): Promise<Result<string>> {
    try {
      type Message = { role: string; content: string };
      const messages: Message[] = [];

      if (request.system !== undefined) {
        messages.push({ role: "system", content: request.system });
      }

      messages.push({ role: "user", content: request.prompt });

      const body: Record<string, unknown> = {
        model: toCopilotWireModel(request.model),
        messages,
        stream: false,
      };

      if (request.temperature !== undefined) body.temperature = request.temperature;
      if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens;

      // Direct-token passthrough: the durable GITHUB_COPILOT_TOKEN is sent
      // straight to the chat endpoint as the Bearer credential. There is NO
      // copilot_internal/v2/token exchange here — that exchange was observed
      // to be WAF-blocked ("scraping" 403) for opencode-minted OAuth tokens
      // as of the last verification, whereas the durable token authenticates
      // directly (HTTP 200). If this ever changes, re-verify before assuming
      // otherwise. The X-GitHub-Api-Version header is modeled on opencode's
      // own observed behaviour at the time of writing, while keeping
      // ai-coding's own honest User-Agent (no Copilot-Integration-Id or
      // Editor-Version — those belong to the VS Code profile, not opencode's).
      // Copilot-Vision-Request is intentionally omitted: DispatchRequest has no
      // image field, so every request here is text-only.
      const response = await fetch(this.endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.token}`,
          "User-Agent": "ai-coding-os/1.0.0",
          "X-GitHub-Api-Version": "2026-06-01",
          "Openai-Intent": "conversation-edits",
          "x-initiator": "user",
        },
        body: JSON.stringify(body),
        signal: request.signal,
      });

      if (!response.ok) {
        return {
          ok: false,
          error: new Error(
            `Copilot returned ${response.status} (prompt ${promptChars(request)} chars): ${await response.text()}`,
          ),
        };
      }

      const data = (await response.json()) as CopilotChatResponse;
      const firstChoice = data.choices?.[0];
      const finishError = finishReasonError(firstChoice?.finish_reason);
      if (finishError !== undefined) {
        return { ok: false, error: finishError };
      }
      const content = firstChoice?.message?.content;

      if (typeof content !== "string") {
        const what =
          firstChoice?.message?.tool_calls !== undefined
            ? "no text content (tool_calls present)"
            : "no choices";
        return {
          ok: false,
          error: new EmptyCompletionError(
            `Copilot returned ${what} (finish_reason=${firstChoice?.finish_reason ?? "none"}, ${describeUsage(data)}, prompt ${promptChars(request)} chars)`,
          ),
        };
      }

      return { ok: true, value: content };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
  }

  /**
   * Dispatch a prompt to Copilot, forcing a single `emit_patch` function
   * call via OpenAI-shaped `tools`/`tool_choice` that returns the WHOLE
   * phase's structured patch ops at once (see PATCH_OPS_JSON_SCHEMA).
   * Callers must treat any error Result as a signal to fall back to
   * `dispatch()` + the aider-text parser.
   *
   * Empirically confirmed against live Copilot (see
   * docs/adr/0001-copilot-structured-patch.md): the proxy honors forced
   * tool_calls and returns a well-formed `arguments` JSON string. Unlike
   * Anthropic's `input` (already a parsed object), Copilot's
   * `function.arguments` is a JSON-encoded STRING that must be
   * `JSON.parse`d before `parsePatchOps` can validate it.
   *
   * Dispatch failures are enriched for `--verbose` observability: the
   * endpoint, the resolved wire model, and the underlying cause are embedded
   * in the returned error's message exactly once, with the original error
   * preserved as `error.cause` for downstream consumers.
   */
  async dispatchPatch(request: DispatchRequest): Promise<Result<readonly PatchOp[]>> {
    try {
      type Message = { role: string; content: string };
      const messages: Message[] = [];

      if (request.system !== undefined) {
        messages.push({ role: "system", content: request.system });
      }

      messages.push({ role: "user", content: request.prompt });

      const body: Record<string, unknown> = {
        model: toCopilotWireModel(request.model),
        messages,
        stream: false,
        tools: [
          {
            type: "function",
            function: {
              name: PATCH_TOOL_NAME,
              description:
                "Emit the complete set of file create/edit/move operations for this phase as structured data.",
              parameters: PATCH_OPS_JSON_SCHEMA,
            },
          },
        ],
        tool_choice: { type: "function", function: { name: PATCH_TOOL_NAME } },
      };

      if (request.temperature !== undefined) body.temperature = request.temperature;
      if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens;

      const response = await fetch(this.endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.token}`,
          "User-Agent": "ai-coding-os/1.0.0",
          "X-GitHub-Api-Version": "2026-06-01",
          "Openai-Intent": "conversation-edits",
          "x-initiator": "user",
        },
        body: JSON.stringify(body),
        signal: request.signal,
      });

      if (!response.ok) {
        return {
          ok: false,
          error: new Error(
            `Copilot returned ${response.status} (prompt ${promptChars(request)} chars): ${await response.text()}`,
          ),
        };
      }

      const data = (await response.json()) as CopilotChatResponse;
      const firstChoice = data.choices?.[0];
      const finishError = finishReasonError(firstChoice?.finish_reason);
      if (finishError !== undefined) {
        return { ok: false, error: finishError };
      }

      const toolCall = firstChoice?.message?.tool_calls?.find(
        (call) => call.function.name === PATCH_TOOL_NAME,
      );

      if (toolCall === undefined) {
        return {
          ok: false,
          error: new Error(`Copilot response contained no "${PATCH_TOOL_NAME}" tool_calls entry`),
        };
      }

      let parsedArguments: unknown;
      try {
        parsedArguments = JSON.parse(toolCall.function.arguments);
      } catch (parseError) {
        return {
          ok: false,
          error: new Error(
            `Copilot tool_calls arguments is not valid JSON: ${
              parseError instanceof Error ? parseError.message : String(parseError)
            }`,
          ),
        };
      }

      const parsed = parsePatchOps(parsedArguments);
      if (!parsed.ok) {
        return {
          ok: false,
          error: new Error(
            `patch parse failed: ${parsed.error.message}\npayload: ${boundedPayload(toolCall.function.arguments)}`,
            { cause: parsed.error },
          ),
        };
      }

      return { ok: true, value: parsed.value };
    } catch (error) {
      // Enrich dispatch failures for --verbose observability: the endpoint,
      // the resolved wire model, and the underlying cause are embedded in
      // the message exactly once, with the original error preserved as
      // `.cause` for downstream consumers.
      const baseError = error instanceof Error ? error : new Error(String(error));
      const causeText =
        baseError.cause instanceof Error
          ? baseError.cause.message
          : baseError.cause !== undefined
            ? String(baseError.cause)
            : "unknown";
      const wireModel = toCopilotWireModel(request.model);
      const msg =
        `Copilot structured dispatch (emit_patch) to ${this.endpoint} for wire model "${wireModel}" failed: ` +
        `${baseError.message} (cause: ${causeText})`;
      return { ok: false, error: new Error(msg, { cause: baseError }) };
    }
  }
}
