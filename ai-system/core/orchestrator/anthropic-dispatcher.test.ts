import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import type { DispatchRequest } from "@ai-coding/shared";
import { AnthropicDispatcher } from "./anthropic-dispatcher";

describe("AnthropicDispatcher", () => {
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

  it("constructs with api key and default endpoint", () => {
    const dispatcher = new AnthropicDispatcher("test-key");
    expect(dispatcher).toBeDefined();
  });

  it("constructs with api key and custom endpoint", () => {
    const dispatcher = new AnthropicDispatcher("test-key", "https://custom.endpoint/messages");
    expect(dispatcher).toBeDefined();
  });

  it("dispatches a simple prompt successfully", async () => {
    const mockResponse = {
      ok: true,
      status: 200,
      json: async () => ({
        content: [{ type: "text", text: "Hello, world!" }],
      }),
    };
    global.fetch = (async () => mockResponse as unknown as Response) as unknown as typeof fetch;

    const dispatcher = new AnthropicDispatcher("test-key");
    const request: DispatchRequest = {
      model: "claude-sonnet-5",
      prompt: "Say hello",
    };

    const result = await dispatcher.dispatch(request);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toBe("Hello, world!");
    }
  });

  it("includes system prompt as a top-level field, not a message", async () => {
    let capturedBody: Record<string, unknown> | null = null;

    global.fetch = (async (_url: unknown, options: unknown) => {
      const opts = options as RequestInit;
      const parsed: unknown = JSON.parse(opts.body as string);
      capturedBody = parsed as Record<string, unknown>;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          content: [{ type: "text", text: "Response" }],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const dispatcher = new AnthropicDispatcher("test-key");
    const request: DispatchRequest = {
      model: "claude-sonnet-5",
      prompt: "Say hello",
      system: "You are a helpful assistant",
    };

    await dispatcher.dispatch(request);

    expect(capturedBody).toBeDefined();
    if (capturedBody) {
      const body = capturedBody as Record<string, unknown>;
      expect(body.system).toBe("You are a helpful assistant");
      const messages = body.messages as Array<{ role: string; content: string }>;
      expect(messages.length).toBe(1);
      expect(messages[0]?.role).toBe("user");
      expect(messages[0]?.content).toBe("Say hello");
    }
  });

  it("defaults max_tokens to 8192 when not provided", async () => {
    let capturedBody: Record<string, unknown> | null = null;

    global.fetch = (async (_url: unknown, options: unknown) => {
      const opts = options as RequestInit;
      const parsed: unknown = JSON.parse(opts.body as string);
      capturedBody = parsed as Record<string, unknown>;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          content: [{ type: "text", text: "Response" }],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const dispatcher = new AnthropicDispatcher("test-key");
    const request: DispatchRequest = {
      model: "claude-sonnet-5",
      prompt: "Say hello",
    };

    await dispatcher.dispatch(request);

    expect(capturedBody).toBeDefined();
    if (capturedBody) {
      expect((capturedBody as Record<string, unknown>).max_tokens).toBe(8192);
    }
  });

  it("uses provided maxTokens when set", async () => {
    let capturedBody: Record<string, unknown> | null = null;

    global.fetch = (async (_url: unknown, options: unknown) => {
      const opts = options as RequestInit;
      const parsed: unknown = JSON.parse(opts.body as string);
      capturedBody = parsed as Record<string, unknown>;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          content: [{ type: "text", text: "Response" }],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const dispatcher = new AnthropicDispatcher("test-key");
    const request: DispatchRequest = {
      model: "claude-sonnet-5",
      prompt: "Say hello",
      maxTokens: 1000,
    };

    await dispatcher.dispatch(request);

    expect(capturedBody).toBeDefined();
    if (capturedBody) {
      expect((capturedBody as Record<string, unknown>).max_tokens).toBe(1000);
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
          content: [{ type: "text", text: "Response" }],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const dispatcher = new AnthropicDispatcher("test-key");
    const request: DispatchRequest = {
      model: "claude-sonnet-5",
      prompt: "Say hello",
      temperature: 0.7,
    };

    await dispatcher.dispatch(request);

    expect(capturedBody).toBeDefined();
    if (capturedBody) {
      expect((capturedBody as Record<string, unknown>).temperature).toBe(0.7);
    }
  });

  it("sets x-api-key and anthropic-version headers", async () => {
    let capturedHeaders: Record<string, string> | null = null;

    global.fetch = (async (_url: unknown, options: unknown) => {
      const opts = options as RequestInit;
      capturedHeaders = opts.headers as Record<string, string>;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          content: [{ type: "text", text: "Response" }],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const dispatcher = new AnthropicDispatcher("my-secret-key");
    const request: DispatchRequest = {
      model: "claude-sonnet-5",
      prompt: "Say hello",
    };

    await dispatcher.dispatch(request);

    expect(capturedHeaders).toBeDefined();
    if (capturedHeaders) {
      const headers = capturedHeaders as Record<string, string>;
      expect(headers["x-api-key"]).toBe("my-secret-key");
      expect(headers["anthropic-version"]).toBe("2023-06-01");
      expect(headers["Content-Type"]).toBe("application/json");
    }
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
          content: [{ type: "text", text: "Response" }],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const dispatcher = new AnthropicDispatcher("test-key");
    const request: DispatchRequest = {
      model: "claude-sonnet-5",
      prompt: "Say hello",
    };

    await dispatcher.dispatch(request);

    expect(capturedBody).toBeDefined();
    if (capturedBody) {
      expect((capturedBody as Record<string, unknown>).model).toBe("claude-sonnet-5");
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
          content: [{ type: "text", text: "Response" }],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const customEndpoint = "https://custom.endpoint/v1/messages";
    const dispatcher = new AnthropicDispatcher("test-key", customEndpoint);
    const request: DispatchRequest = {
      model: "claude-sonnet-5",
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
          content: [{ type: "text", text: "Response" }],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const dispatcher = new AnthropicDispatcher("test-key");
    const request: DispatchRequest = {
      model: "claude-sonnet-5",
      prompt: "Say hello",
    };

    await dispatcher.dispatch(request);

    expect(capturedBody).toBeDefined();
    if (capturedBody) {
      expect((capturedBody as Record<string, unknown>).stream).toBe(false);
    }
  });

  it("returns error when API returns non-ok status", async () => {
    global.fetch = (async () =>
      ({
        ok: false,
        status: 401,
        text: async () => "Unauthorized",
      }) as unknown as Response) as unknown as typeof fetch;

    const dispatcher = new AnthropicDispatcher("invalid-key");
    const request: DispatchRequest = {
      model: "claude-sonnet-5",
      prompt: "Say hello",
    };

    const result = await dispatcher.dispatch(request);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain("401");
    }
  });

  it("returns an EmptyCompletionError carrying the stop_reason and prompt size", async () => {
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({ content: [], stop_reason: "end_turn" }),
      }) as unknown as Response) as unknown as typeof fetch;

    const result = await new AnthropicDispatcher("test-key").dispatch({
      model: "claude-sonnet-5",
      prompt: "Say hello",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.name).toBe("EmptyCompletionError");
      expect(result.error.message).toContain("no content");
      expect(result.error.message).toContain("stop_reason=end_turn");
      expect(result.error.message).toContain("prompt 9 chars");
    }
  });

  it("includes the prompt size in a non-ok error message", async () => {
    global.fetch = (async () =>
      ({
        ok: false,
        status: 413,
        text: async () => "too large",
      }) as unknown as Response) as unknown as typeof fetch;

    const result = await new AnthropicDispatcher("test-key").dispatch({
      model: "claude-sonnet-5",
      prompt: "Say hello",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain("Anthropic returned 413 (prompt 9 chars)");
    }
  });

  it("returns error when API returns no content", async () => {
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({ content: [] }),
      }) as unknown as Response) as unknown as typeof fetch;

    const dispatcher = new AnthropicDispatcher("test-key");
    const request: DispatchRequest = {
      model: "claude-sonnet-5",
      prompt: "Say hello",
    };

    const result = await dispatcher.dispatch(request);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain("no content");
    }
  });

  it("returns error when API response has no text", async () => {
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          content: [{ type: "text", text: undefined }],
        }),
      }) as unknown as Response) as unknown as typeof fetch;

    const dispatcher = new AnthropicDispatcher("test-key");
    const request: DispatchRequest = {
      model: "claude-sonnet-5",
      prompt: "Say hello",
    };

    const result = await dispatcher.dispatch(request);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain("no content");
    }
  });

  it("returns error when fetch throws", async () => {
    global.fetch = (async () => {
      throw new Error("Network error");
    }) as unknown as typeof fetch;

    const dispatcher = new AnthropicDispatcher("test-key");
    const request: DispatchRequest = {
      model: "claude-sonnet-5",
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

    const dispatcher = new AnthropicDispatcher("test-key");
    const request: DispatchRequest = {
      model: "claude-sonnet-5",
      prompt: "Say hello",
    };

    const result = await dispatcher.dispatch(request);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain("Invalid JSON");
    }
  });

  it("returns error when fetch rejects with a non-Error value", async () => {
    global.fetch = (async () => {
      throw "plain string error";
    }) as unknown as typeof fetch;

    const dispatcher = new AnthropicDispatcher("test-key");
    const request: DispatchRequest = {
      model: "claude-sonnet-5",
      prompt: "Say hello",
    };

    const result = await dispatcher.dispatch(request);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain("plain string error");
    }
  });
});

describe("AnthropicDispatcher.dispatchPatch", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    global.fetch = (async () => {
      throw new Error("fetch not mocked");
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("sends a forced tool_choice with the emit_patch tool and schema", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    global.fetch = (async (_url: string, options?: RequestInit) => {
      capturedBody = JSON.parse(options?.body as string);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          content: [
            {
              type: "tool_use",
              id: "toolu_1",
              name: "emit_patch",
              input: { ops: [] },
            },
          ],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const dispatcher = new AnthropicDispatcher("test-key");
    await dispatcher.dispatchPatch({ model: "claude-sonnet-5", prompt: "implement it" });

    expect(capturedBody?.tool_choice).toEqual({ type: "tool", name: "emit_patch" });
    const tools = capturedBody?.tools as Array<{ name: string; input_schema: unknown }>;
    expect(tools).toHaveLength(1);
    expect(tools[0]?.name).toBe("emit_patch");
    expect(tools[0]?.input_schema).toBeDefined();
  });

  it("returns ok(ops) for a valid tool_use block", async () => {
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          content: [
            {
              type: "tool_use",
              id: "toolu_1",
              name: "emit_patch",
              input: {
                ops: [{ kind: "create", filePath: "a.ts", contents: "x" }],
              },
            },
          ],
        }),
      }) as unknown as Response) as unknown as typeof fetch;

    const dispatcher = new AnthropicDispatcher("test-key");
    const result = await dispatcher.dispatchPatch({
      model: "claude-sonnet-5",
      prompt: "implement it",
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual([{ kind: "create", filePath: "a.ts", contents: "x" }]);
    }
  });

  it("picks the tool_use block even when a text block is present first", async () => {
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          content: [
            { type: "text", text: "Here is the patch:" },
            {
              type: "tool_use",
              id: "toolu_1",
              name: "emit_patch",
              input: { ops: [{ kind: "move", filePath: "a.ts", toPath: "b.ts" }] },
            },
          ],
        }),
      }) as unknown as Response) as unknown as typeof fetch;

    const dispatcher = new AnthropicDispatcher("test-key");
    const result = await dispatcher.dispatchPatch({
      model: "claude-sonnet-5",
      prompt: "implement it",
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual([{ kind: "move", filePath: "a.ts", toPath: "b.ts" }]);
    }
  });

  it("returns error when stop_reason is max_tokens (truncated mid tool-call)", async () => {
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          stop_reason: "max_tokens",
          content: [{ type: "tool_use", id: "toolu_1", name: "emit_patch", input: {} }],
        }),
      }) as unknown as Response) as unknown as typeof fetch;

    const dispatcher = new AnthropicDispatcher("test-key");
    const result = await dispatcher.dispatchPatch({
      model: "claude-sonnet-5",
      prompt: "implement it",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain("max_tokens");
    }
  });

  it("returns error when no tool_use block is present", async () => {
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          content: [{ type: "text", text: "I decided not to call the tool." }],
        }),
      }) as unknown as Response) as unknown as typeof fetch;

    const dispatcher = new AnthropicDispatcher("test-key");
    const result = await dispatcher.dispatchPatch({
      model: "claude-sonnet-5",
      prompt: "implement it",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain("emit_patch");
    }
  });

  it("returns error when the tool_use input fails schema validation", async () => {
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          content: [
            {
              type: "tool_use",
              id: "toolu_1",
              name: "emit_patch",
              input: { ops: [{ kind: "unknown-kind" }] },
            },
          ],
        }),
      }) as unknown as Response) as unknown as typeof fetch;

    const dispatcher = new AnthropicDispatcher("test-key");
    const result = await dispatcher.dispatchPatch({
      model: "claude-sonnet-5",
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

    const dispatcher = new AnthropicDispatcher("test-key");
    const result = await dispatcher.dispatchPatch({
      model: "claude-sonnet-5",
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

    const dispatcher = new AnthropicDispatcher("test-key");
    const result = await dispatcher.dispatchPatch({
      model: "claude-sonnet-5",
      prompt: "implement it",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain("network down");
    }
  });
});

describe("AnthropicDispatcher signal forwarding", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("forwards request.signal to fetch on both dispatch and dispatchPatch", async () => {
    const seen: Array<AbortSignal | undefined> = [];
    let call = 0;
    global.fetch = (async (_url: unknown, options: unknown) => {
      seen.push((options as RequestInit).signal ?? undefined);
      const body =
        call === 0
          ? { content: [{ type: "text", text: "x" }] }
          : { content: [{ type: "tool_use", name: "emit_patch", input: { ops: [] } }] };
      call++;
      return { ok: true, status: 200, json: async () => body } as unknown as Response;
    }) as unknown as typeof fetch;

    const dispatcher = new AnthropicDispatcher("test-key");
    const controller = new AbortController();
    const req: DispatchRequest = {
      model: "claude-sonnet-5",
      prompt: "hi",
      signal: controller.signal,
    };

    await dispatcher.dispatch(req);
    await dispatcher.dispatchPatch(req);

    expect(seen[0]).toBe(controller.signal);
    expect(seen[1]).toBe(controller.signal);
  });
});
