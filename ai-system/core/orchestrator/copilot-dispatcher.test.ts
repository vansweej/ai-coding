import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import type { DispatchRequest } from "@ai-coding/shared";
import { EmptyCompletionError, classifyError } from "../../../src/errors/classify-error";
import {
  ContentFilterError,
  CopilotDispatcher,
  OutputTruncatedError,
  toCopilotWireModel,
} from "./copilot-dispatcher";

describe("CopilotDispatcher", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    // Reset fetch to throw by default
    global.fetch = (async () => {
      throw new Error("fetch not mocked");
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("constructs with token and default endpoint", () => {
    const dispatcher = new CopilotDispatcher("test-token");
    expect(dispatcher).toBeDefined();
  });

  it("constructs with token and custom endpoint", () => {
    const dispatcher = new CopilotDispatcher("test-token", "https://custom.endpoint/chat");
    expect(dispatcher).toBeDefined();
  });

  it("dispatches a simple prompt successfully", async () => {
    const mockResponse = {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: "Hello, world!" } }],
      }),
    };
    global.fetch = (async () => mockResponse as unknown as Response) as unknown as typeof fetch;

    const dispatcher = new CopilotDispatcher("test-token");
    const request: DispatchRequest = {
      model: "claude-sonnet-4.6",
      prompt: "Say hello",
    };

    const result = await dispatcher.dispatch(request);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toBe("Hello, world!");
    }
  });

  it("returns OutputTruncatedError when finish_reason is length", async () => {
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ finish_reason: "length", message: { content: "Partial response" } }],
        }),
      }) as unknown as Response) as unknown as typeof fetch;

    const dispatcher = new CopilotDispatcher("test-token");
    const result = await dispatcher.dispatch({ model: "claude-sonnet-4.6", prompt: "Say hello" });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error instanceof OutputTruncatedError).toBe(true);
      expect(result.error.message).toContain("AI_CODING_MAX_OUTPUT_TOKENS");
    }
  });

  it("includes system message when provided", async () => {
    let capturedBody: Record<string, unknown> | null = null;

    global.fetch = (async (_url: unknown, options: unknown) => {
      const opts = options as RequestInit;
      const parsed: unknown = JSON.parse(opts.body as string);
      capturedBody = parsed as Record<string, unknown>;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: "Response" } }],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const dispatcher = new CopilotDispatcher("test-token");
    const request: DispatchRequest = {
      model: "claude-sonnet-4.6",
      prompt: "Say hello",
      system: "You are a helpful assistant",
    };

    await dispatcher.dispatch(request);

    expect(capturedBody).toBeDefined();
    if (capturedBody) {
      const messages = (capturedBody as Record<string, unknown>).messages as Array<{
        role: string;
        content: string;
      }>;
      expect(messages[0]?.role).toBe("system");
      expect(messages[0]?.content).toBe("You are a helpful assistant");
      expect(messages[1]?.role).toBe("user");
      expect(messages[1]?.content).toBe("Say hello");
    }
  });

  it("includes temperature when provided", async () => {
    let capturedBody: Record<string, unknown> | null = null;

    global.fetch = (async (_url: unknown, options: unknown) => {
      const opts = options as RequestInit;
      const parsed: unknown = JSON.parse(opts.body as string);
      capturedBody = parsed as Record<string, unknown>;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: "Response" } }],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const dispatcher = new CopilotDispatcher("test-token");
    const request: DispatchRequest = {
      model: "claude-sonnet-4.6",
      prompt: "Say hello",
      temperature: 0.7,
    };

    await dispatcher.dispatch(request);

    expect(capturedBody).toBeDefined();
    if (capturedBody) {
      expect((capturedBody as Record<string, unknown>).temperature).toBe(0.7);
    }
  });

  it("includes maxTokens when provided", async () => {
    let capturedBody: Record<string, unknown> | null = null;

    global.fetch = (async (_url: unknown, options: unknown) => {
      const opts = options as RequestInit;
      const parsed: unknown = JSON.parse(opts.body as string);
      capturedBody = parsed as Record<string, unknown>;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: "Response" } }],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const dispatcher = new CopilotDispatcher("test-token");
    const request: DispatchRequest = {
      model: "claude-sonnet-4.6",
      prompt: "Say hello",
      maxTokens: 1000,
    };

    await dispatcher.dispatch(request);

    expect(capturedBody).toBeDefined();
    if (capturedBody) {
      expect((capturedBody as Record<string, unknown>).max_tokens).toBe(1000);
    }
  });

  it("sets Authorization header with Bearer token", async () => {
    let capturedHeaders: Record<string, string> | null = null;

    global.fetch = (async (_url: unknown, options: unknown) => {
      const opts = options as RequestInit;
      const headers: unknown = opts.headers;
      capturedHeaders = headers as Record<string, string>;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: "Response" } }],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const dispatcher = new CopilotDispatcher("my-secret-token");
    const request: DispatchRequest = {
      model: "claude-sonnet-4.6",
      prompt: "Say hello",
    };

    await dispatcher.dispatch(request);

    expect(capturedHeaders).toBeDefined();
    if (capturedHeaders) {
      expect((capturedHeaders as Record<string, string>).Authorization).toBe(
        "Bearer my-secret-token",
      );
    }
  });

  it("sets required headers", async () => {
    let capturedHeaders: Record<string, string> | null = null;

    global.fetch = (async (_url: unknown, options: unknown) => {
      const opts = options as RequestInit;
      capturedHeaders = opts.headers as Record<string, string>;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: "Response" } }],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const dispatcher = new CopilotDispatcher("test-token");
    const request: DispatchRequest = {
      model: "claude-sonnet-4.6",
      prompt: "Say hello",
    };

    await dispatcher.dispatch(request);

    expect(capturedHeaders).toBeDefined();
    if (capturedHeaders) {
      expect((capturedHeaders as Record<string, unknown>)["Content-Type"]).toBe("application/json");
      expect((capturedHeaders as Record<string, unknown>)["User-Agent"]).toBe("ai-coding-os/1.0.0");
      expect((capturedHeaders as Record<string, unknown>)["X-GitHub-Api-Version"]).toBe(
        "2026-06-01",
      );
      expect((capturedHeaders as Record<string, unknown>)["Openai-Intent"]).toBe(
        "conversation-edits",
      );
      expect((capturedHeaders as Record<string, unknown>)["x-initiator"]).toBe("user");
    }
  });

  it("sends the X-GitHub-Api-Version header on chat requests", async () => {
    let capturedHeaders: Record<string, string> | null = null;

    global.fetch = (async (_url: unknown, options: unknown) => {
      const opts = options as RequestInit;
      capturedHeaders = opts.headers as Record<string, string>;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: "Response" } }],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const dispatcher = new CopilotDispatcher("test-token");
    const request: DispatchRequest = {
      model: "claude-sonnet-4.6",
      prompt: "Say hello",
    };

    await dispatcher.dispatch(request);

    expect(capturedHeaders).not.toBeNull();
    expect((capturedHeaders as Record<string, unknown> | null)?.["X-GitHub-Api-Version"]).toBe(
      "2026-06-01",
    );
  });

  it("sends bare catalog name when model is copilot/ namespaced", async () => {
    let capturedBody: Record<string, unknown> | null = null;

    global.fetch = (async (_url: unknown, options: unknown) => {
      const opts = options as RequestInit;
      const parsed: unknown = JSON.parse(opts.body as string);
      capturedBody = parsed as Record<string, unknown>;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: "Response" } }],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const dispatcher = new CopilotDispatcher("test-token");
    const request: DispatchRequest = {
      model: "copilot/claude-sonnet-5",
      prompt: "Say hello",
    };

    await dispatcher.dispatch(request);

    expect(capturedBody).toBeDefined();
    if (capturedBody) {
      expect((capturedBody as Record<string, unknown>).model).toBe("claude-sonnet-5");
    }
  });

  it("passes a non-namespaced model id through unchanged", () => {
    expect(toCopilotWireModel("claude-sonnet-4.6")).toBe("claude-sonnet-4.6");
    expect(toCopilotWireModel("copilot/claude-sonnet-5")).toBe("claude-sonnet-5");
  });

  it("passes model ID to API", async () => {
    let capturedBody: Record<string, unknown> | null = null;

    global.fetch = (async (_url: unknown, options: unknown) => {
      const opts = options as RequestInit;
      const parsed: unknown = JSON.parse(opts.body as string);
      capturedBody = parsed as Record<string, unknown>;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: "Response" } }],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const dispatcher = new CopilotDispatcher("test-token");
    const request: DispatchRequest = {
      model: "claude-sonnet-4.6",
      prompt: "Say hello",
    };

    await dispatcher.dispatch(request);

    expect(capturedBody).toBeDefined();
    if (capturedBody) {
      expect((capturedBody as Record<string, unknown>).model).toBe("claude-sonnet-4.6");
    }
  });

  it("returns error when API returns non-ok status", async () => {
    global.fetch = (async () =>
      ({
        ok: false,
        status: 401,
        text: async () => "Unauthorized",
      }) as unknown as Response) as unknown as typeof fetch;

    const dispatcher = new CopilotDispatcher("invalid-token");
    const request: DispatchRequest = {
      model: "claude-sonnet-4.6",
      prompt: "Say hello",
    };

    const result = await dispatcher.dispatch(request);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain("401");
    }
  });

  it("returns error when API returns no choices", async () => {
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({ choices: [] }),
      }) as unknown as Response) as unknown as typeof fetch;

    const dispatcher = new CopilotDispatcher("test-token");
    const request: DispatchRequest = {
      model: "claude-sonnet-4.6",
      prompt: "Say hello",
    };

    const result = await dispatcher.dispatch(request);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain("no choices");
    }
  });

  it("returns a transient EmptyCompletionError when choices is absent", async () => {
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({ usage: { prompt_tokens: 12, completion_tokens: 0 } }),
      }) as unknown as Response) as unknown as typeof fetch;

    const result = await new CopilotDispatcher("test-token").dispatch({
      model: "copilot/claude-sonnet-5",
      prompt: "Say hello",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error instanceof EmptyCompletionError).toBe(true);
      expect(result.error.message).toContain("no choices");
      expect(result.error.message).toContain("prompt_tokens:12");
      expect(classifyError(result.error).kind).toBe("transient");
    }
  });

  it("names tool_calls when a text reply carries tool_calls but no text", async () => {
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { tool_calls: [] } }] }),
      }) as unknown as Response) as unknown as typeof fetch;

    const result = await new CopilotDispatcher("test-token").dispatch({
      model: "copilot/claude-sonnet-5",
      prompt: "Say hello",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.name).toBe("EmptyCompletionError");
      expect(result.error.message).toContain("no text content (tool_calls present)");
    }
  });

  it("includes the prompt length in a non-ok error message", async () => {
    global.fetch = (async () =>
      ({
        ok: false,
        status: 422,
        text: async () => "unprocessable",
      }) as unknown as Response) as unknown as typeof fetch;

    const result = await new CopilotDispatcher("test-token").dispatch({
      model: "copilot/claude-sonnet-5",
      prompt: "Say hello",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain("Copilot returned 422 (prompt 9 chars)");
    }
  });

  it("returns error when API response has no content", async () => {
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: undefined } }],
        }),
      }) as unknown as Response) as unknown as typeof fetch;

    const dispatcher = new CopilotDispatcher("test-token");
    const request: DispatchRequest = {
      model: "claude-sonnet-4.6",
      prompt: "Say hello",
    };

    const result = await dispatcher.dispatch(request);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain("no choices");
    }
  });

  it("returns error when fetch throws", async () => {
    global.fetch = (async () => {
      throw new Error("Network error");
    }) as unknown as typeof fetch;

    const dispatcher = new CopilotDispatcher("test-token");
    const request: DispatchRequest = {
      model: "claude-sonnet-4.6",
      prompt: "Say hello",
    };

    const result = await dispatcher.dispatch(request);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain("Network error");
    }
  });

  it("returns error when JSON parsing fails", async () => {
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => {
          throw new Error("Invalid JSON");
        },
      }) as unknown as Response) as unknown as typeof fetch;

    const dispatcher = new CopilotDispatcher("test-token");
    const request: DispatchRequest = {
      model: "claude-sonnet-4.6",
      prompt: "Say hello",
    };

    const result = await dispatcher.dispatch(request);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain("Invalid JSON");
    }
  });

  it("uses custom endpoint when provided", async () => {
    let capturedUrl = "";

    global.fetch = (async (url: unknown) => {
      capturedUrl = url as string;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: "Response" } }],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const customEndpoint = "https://custom.endpoint/v1/chat/completions";
    const dispatcher = new CopilotDispatcher("test-token", customEndpoint);
    const request: DispatchRequest = {
      model: "claude-sonnet-4.6",
      prompt: "Say hello",
    };

    await dispatcher.dispatch(request);

    expect(capturedUrl).toBe(customEndpoint);
  });

  it("sets stream to false", async () => {
    let capturedBody: Record<string, unknown> | null = null;

    global.fetch = (async (_url: unknown, options: unknown) => {
      const opts = options as RequestInit;
      const parsed = JSON.parse(opts.body as string);
      capturedBody = parsed as Record<string, unknown>;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: "Response" } }],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const dispatcher = new CopilotDispatcher("test-token");
    const request: DispatchRequest = {
      model: "claude-sonnet-4.6",
      prompt: "Say hello",
    };

    await dispatcher.dispatch(request);

    expect(capturedBody).toBeDefined();
    if (capturedBody) {
      expect((capturedBody as Record<string, unknown>).stream).toBe(false);
    }
  });
});

describe("CopilotDispatcher.dispatchPatch", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    global.fetch = (async () => {
      throw new Error("fetch not mocked");
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("sends forced tools/tool_choice with parameters in the captured body", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    global.fetch = (async (_url: string, options?: RequestInit) => {
      capturedBody = JSON.parse(options?.body as string);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: "",
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: { name: "emit_patch", arguments: JSON.stringify({ ops: [] }) },
                  },
                ],
              },
            },
          ],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const dispatcher = new CopilotDispatcher("test-token");
    await dispatcher.dispatchPatch({ model: "claude-sonnet-4.6", prompt: "implement it" });

    expect(capturedBody?.tool_choice).toEqual({
      type: "function",
      function: { name: "emit_patch" },
    });
    const tools = capturedBody?.tools as Array<{ function: { name: string; parameters: unknown } }>;
    expect(tools).toHaveLength(1);
    expect(tools[0]?.function.name).toBe("emit_patch");
    expect(tools[0]?.function.parameters).toBeDefined();
  });

  it("returns ok(ops) for a valid tool_calls arguments JSON string", async () => {
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: "",
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: {
                      name: "emit_patch",
                      arguments: JSON.stringify({
                        ops: [{ kind: "create", filePath: "a.ts", contents: "x" }],
                      }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      }) as unknown as Response) as unknown as typeof fetch;

    const dispatcher = new CopilotDispatcher("test-token");
    const result = await dispatcher.dispatchPatch({
      model: "claude-sonnet-4.6",
      prompt: "implement it",
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual([{ kind: "create", filePath: "a.ts", contents: "x" }]);
    }
  });

  it("returns error when tool_calls is missing", async () => {
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: "no tools here" } }] }),
      }) as unknown as Response) as unknown as typeof fetch;

    const dispatcher = new CopilotDispatcher("test-token");
    const result = await dispatcher.dispatchPatch({
      model: "claude-sonnet-4.6",
      prompt: "implement it",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain("emit_patch");
    }
  });

  it("returns error when arguments is malformed JSON (no throw)", async () => {
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: "",
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: { name: "emit_patch", arguments: "{not valid json" },
                  },
                ],
              },
            },
          ],
        }),
      }) as unknown as Response) as unknown as typeof fetch;

    const dispatcher = new CopilotDispatcher("test-token");
    const result = await dispatcher.dispatchPatch({
      model: "claude-sonnet-4.6",
      prompt: "implement it",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain("not valid JSON");
    }
  });

  it("returns OutputTruncatedError when tool arguments are truncated at length", async () => {
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              finish_reason: "length",
              message: {
                content: "",
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: {
                      name: "emit_patch",
                      arguments: '{"ops": [{"kind": "create"',
                    },
                  },
                ],
              },
            },
          ],
        }),
      }) as unknown as Response) as unknown as typeof fetch;

    const dispatcher = new CopilotDispatcher("test-token");
    const result = await dispatcher.dispatchPatch({
      model: "claude-sonnet-4.6",
      prompt: "implement it",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error instanceof OutputTruncatedError).toBe(true);
      expect(result.error.message).toContain("AI_CODING_MAX_OUTPUT_TOKENS");
    }
  });

  it("returns error when arguments parses to a schema-violating object", async () => {
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: "",
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: {
                      name: "emit_patch",
                      arguments: JSON.stringify({ ops: [{ kind: "unknown-kind" }] }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      }) as unknown as Response) as unknown as typeof fetch;

    const dispatcher = new CopilotDispatcher("test-token");
    const result = await dispatcher.dispatchPatch({
      model: "claude-sonnet-4.6",
      prompt: "implement it",
    });

    expect(result.ok).toBe(false);
  });

  it("returns error on non-2xx response", async () => {
    global.fetch = (async () =>
      ({
        ok: false,
        status: 500,
        text: async () => "Internal Server Error",
      }) as unknown as Response) as unknown as typeof fetch;

    const dispatcher = new CopilotDispatcher("test-token");
    const result = await dispatcher.dispatchPatch({
      model: "claude-sonnet-4.6",
      prompt: "implement it",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain("500");
    }
  });

  it("returns error when fetch throws", async () => {
    global.fetch = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;

    const dispatcher = new CopilotDispatcher("test-token");
    const result = await dispatcher.dispatchPatch({
      model: "claude-sonnet-4.6",
      prompt: "implement it",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain("network down");
    }
  });
});

describe("CopilotDispatcher signal forwarding", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("forwards request.signal to fetch on both dispatch and dispatchPatch", async () => {
    const seen: Array<AbortSignal | undefined> = [];
    global.fetch = (async (_url: unknown, options: unknown) => {
      seen.push((options as RequestInit).signal ?? undefined);
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: "x", tool_calls: [] } }] }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const dispatcher = new CopilotDispatcher("test-token");
    const controller = new AbortController();
    const req: DispatchRequest = {
      model: "copilot/claude-sonnet-5",
      prompt: "hi",
      signal: controller.signal,
    };

    await dispatcher.dispatch(req);
    await dispatcher.dispatchPatch(req);

    expect(seen[0]).toBe(controller.signal);
    expect(seen[1]).toBe(controller.signal);
  });
});

describe("CopilotDispatcher finish_reason classification", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("returns a logic ContentFilterError from dispatch", async () => {
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: { content: "", tool_calls: [] },
              finish_reason: "content_filter",
            },
          ],
        }),
      }) as unknown as Response) as unknown as typeof fetch;

    const result = await new CopilotDispatcher("test-token").dispatch({
      model: "copilot/claude-sonnet-5",
      prompt: "hi",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error instanceof ContentFilterError).toBe(true);
      expect(classifyError(result.error).kind).toBe("logic");
    }
  });

  it("returns a logic ContentFilterError from dispatchPatch", async () => {
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: { content: "", tool_calls: [] },
              finish_reason: "content_filter",
            },
          ],
        }),
      }) as unknown as Response) as unknown as typeof fetch;

    const result = await new CopilotDispatcher("test-token").dispatchPatch({
      model: "copilot/claude-sonnet-5",
      prompt: "hi",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error instanceof ContentFilterError).toBe(true);
      expect(classifyError(result.error).kind).toBe("logic");
    }
  });
});
