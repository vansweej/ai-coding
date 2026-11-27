import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { $ } from "bun";

import type { PipelineStep, StepResult } from "@ai-coding/pipeline";
import type {
  AIRequestEvent,
  DispatchRequest,
  ModelDispatcher,
  PatchOp,
  Result,
} from "@ai-coding/shared";

import { LOCAL_PROFILE } from "../../../config/model-profiles";
import type { ModelProfile } from "../../../config/model-profiles";
import type { OrchestratorConfig } from "../../orchestrator/orchestrate";
import type { DevCycleLanguageConfig } from "../definitions/language-configs";
import type { Step } from "../plan-parser";
import type { ProgressEvent } from "../progress";
import {
  buildBaselineContext,
  buildPaletteLanguageConfig,
  buildVerificationFailurePrompt,
  capErrorOutput,
  capText,
  computeWorkingTreeDiff,
  createVerifiedImplementStep,
  isNonRetryableLogicError,
} from "./verified-implement-step";

function makeEvent(input: string): AIRequestEvent {
  return {
    id: "test",
    timestamp: Date.now(),
    source: "cli",
    action: "task",
    payload: { input },
  };
}

function sequenceDispatcher(
  responses: readonly string[],
): ModelDispatcher & { readonly prompts: readonly string[] } {
  const prompts: string[] = [];
  let index = 0;
  return {
    get prompts() {
      return prompts;
    },
    dispatch: async (request: DispatchRequest): Promise<Result<string>> => {
      prompts.push(request.prompt);
      const response = responses[index] ?? responses[responses.length - 1] ?? "";
      index += 1;
      return { ok: true, value: response };
    },
  };
}

function verificationStep(failuresBeforeSuccess: number): PipelineStep<AIRequestEvent> {
  let calls = 0;
  return {
    name: "verify",
    execute: async (): Promise<Result<StepResult>> => {
      calls += 1;
      if (calls <= failuresBeforeSuccess) {
        return { ok: false, error: new Error(`compile error ${calls}`) };
      }
      return { ok: true, value: { stepName: "verify", output: "ok", durationMs: 0 } };
    },
  };
}

/**
 * A verification step that reflects the ACTUAL on-disk content of a file,
 * unlike `verificationStep` above (which passes/fails purely by call count).
 * Used for tests that must distinguish "verification re-run against
 * unchanged, still-broken code" from "verification passing because the
 * code was genuinely fixed" -- a real toolchain (e.g. `cargo test`) is
 * deterministic against file content, so re-running it against unchanged
 * broken code must keep failing.
 */
function contentCheckingVerificationStep(
  filePath: string,
  expectedContent: string,
): PipelineStep<AIRequestEvent> {
  return {
    name: "verify",
    execute: async (): Promise<Result<StepResult>> => {
      let actual: string;
      try {
        actual = readFileSync(filePath, "utf8");
      } catch {
        return { ok: false, error: new Error("file not found") };
      }
      if (actual !== expectedContent) {
        return { ok: false, error: new Error(`expected "${expectedContent}", got "${actual}"`) };
      }
      return { ok: true, value: { stepName: "verify", output: "ok", durationMs: 0 } };
    },
  };
}

function makeLanguageConfig(step: PipelineStep<AIRequestEvent>): DevCycleLanguageConfig {
  return {
    name: "typescript",
    implementSystem: "system prompt",
    languageHint: "TypeScript",
    sourceExtensions: [".ts"],
    sourceRoots: ["src"],
    toolchainSteps: (_workspace: string): readonly PipelineStep<AIRequestEvent>[] => [step],
  };
}

let workspace: string;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "verified-implement-test-"));
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

describe("createVerifiedImplementStep", () => {
  it("writes code and succeeds on the happy path", async () => {
    const dispatcher = sequenceDispatcher([
      "src/index.ts\n<<<<<<< SEARCH\n=======\nexport const value = 1;\n>>>>>>> REPLACE",
    ]);
    const config: OrchestratorConfig = {
      profile: LOCAL_PROFILE,
      dispatchers: { "gemma4:26b": dispatcher, "copilot/claude-sonnet-5": dispatcher },
    };
    const step = createVerifiedImplementStep("verified", {
      config,
      workspace,
      languageConfig: makeLanguageConfig(verificationStep(0)),
    });

    const result = await step.execute({ event: makeEvent("Add value"), results: new Map() });

    expect(result.ok).toBe(true);
    expect(readFileSync(join(workspace, "src/index.ts"), "utf8")).toBe("export const value = 1;");
  });

  it("retries locally with verification diagnostics", async () => {
    const dispatcher = sequenceDispatcher([
      "src/index.ts\n<<<<<<< SEARCH\n=======\nexport const value = 'bad';\n>>>>>>> REPLACE",
      "src/index.ts\n<<<<<<< SEARCH\nexport const value = 'bad';\n=======\nexport const value = 1;\n>>>>>>> REPLACE",
    ]);
    const config: OrchestratorConfig = {
      profile: LOCAL_PROFILE,
      dispatchers: { "gemma4:26b": dispatcher, "copilot/claude-sonnet-5": dispatcher },
    };
    const step = createVerifiedImplementStep("verified", {
      config,
      workspace,
      languageConfig: makeLanguageConfig(verificationStep(1)),
      retryConfig: { maxLocalRetries: 1, maxEscalationRetries: 0 },
    });

    const result = await step.execute({ event: makeEvent("Add value"), results: new Map() });

    expect(result.ok).toBe(true);
    expect(dispatcher.prompts[1]).toContain("compile error 1");
    expect(dispatcher.prompts[1]).toContain("Previously written code");
  });

  it("escalates to fixer after local retries are exhausted", async () => {
    const dispatcher = sequenceDispatcher([
      "src/index.ts\n<<<<<<< SEARCH\n=======\nexport const value = 'bad';\n>>>>>>> REPLACE",
      "src/index.ts\n<<<<<<< SEARCH\nexport const value = 'bad';\n=======\nexport const value = 1;\n>>>>>>> REPLACE",
    ]);
    const config: OrchestratorConfig = {
      profile: LOCAL_PROFILE,
      dispatchers: { "gemma4:26b": dispatcher },
    };
    const step = createVerifiedImplementStep("verified", {
      config,
      workspace,
      languageConfig: makeLanguageConfig(verificationStep(1)),
      retryConfig: { maxLocalRetries: 0, maxEscalationRetries: 1 },
    });

    const result = await step.execute({ event: makeEvent("Add value"), results: new Map() });

    expect(result.ok).toBe(true);
    expect(dispatcher.prompts).toHaveLength(2);
    expect(dispatcher.prompts[1]).toContain("compile error 1");
  });

  it("halts with diagnostics after retry limits are exhausted", async () => {
    const dispatcher = sequenceDispatcher([
      "src/index.ts\n<<<<<<< SEARCH\n=======\nexport const value = 'bad';\n>>>>>>> REPLACE",
    ]);
    const config: OrchestratorConfig = {
      profile: LOCAL_PROFILE,
      dispatchers: { "gemma4:26b": dispatcher, "copilot/claude-sonnet-5": dispatcher },
    };
    const step = createVerifiedImplementStep("verified", {
      config,
      workspace,
      languageConfig: makeLanguageConfig(verificationStep(10)),
      retryConfig: { maxLocalRetries: 1, maxEscalationRetries: 1 },
    });

    const result = await step.execute({ event: makeEvent("Add value"), results: new Map() });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain("failed after 2 local attempt");
      expect(result.error.message).toContain("compile error");
    }
  });

  it("recovers in the local loop when the model returns prose instead of a patch on the first attempt", async () => {
    const dispatcher = sequenceDispatcher([
      "I need to see the current contents of src/index.ts to make the correct patch.",
      "src/index.ts\n<<<<<<< SEARCH\n=======\nexport const value = 1;\n>>>>>>> REPLACE",
    ]);
    const config: OrchestratorConfig = {
      profile: LOCAL_PROFILE,
      dispatchers: { "gemma4:26b": dispatcher, "copilot/claude-sonnet-5": dispatcher },
    };
    const step = createVerifiedImplementStep("verified", {
      config,
      workspace,
      languageConfig: makeLanguageConfig(verificationStep(0)),
      retryConfig: { maxLocalRetries: 1, maxEscalationRetries: 0 },
    });

    const result = await step.execute({ event: makeEvent("Add value"), results: new Map() });

    expect(result.ok).toBe(true);
    expect(readFileSync(join(workspace, "src/index.ts"), "utf8")).toBe("export const value = 1;");
    // The corrective re-prompt must carry the prose-reply failure back to the
    // model (a prose first reply now yields the distinct "No edit blocks" error).
    expect(dispatcher.prompts[1]).toContain("No edit blocks were found");
    expect(dispatcher.prompts[1]).toContain("SEARCH");
  });

  it("stops on a repeated plan-guard scope conflict", async () => {
    const original = "// Type scheme: ∀α.τ\nexport const value = 1;";
    const conflictingPatch = [
      "src/index.ts",
      "<<<<<<< SEARCH",
      original,
      "=======",
      "// Type scheme is documented below\nexport const value = 1;",
      ">>>>>>> REPLACE",
    ].join("\n");
    const dispatcher = sequenceDispatcher([conflictingPatch, conflictingPatch]);
    const config: OrchestratorConfig = {
      profile: LOCAL_PROFILE,
      dispatchers: { "gemma4:26b": dispatcher, "copilot/claude-sonnet-5": dispatcher },
    };
    mkdirSync(join(workspace, "src"));
    writeFileSync(join(workspace, "src/index.ts"), original, "utf8");
    const step = createVerifiedImplementStep("verified", {
      config,
      workspace,
      languageConfig: makeLanguageConfig(verificationStep(0)),
      steps: [
        {
          number: 1,
          title: "Rewrite type scheme comment",
          body: "Rewrite the comment // Type scheme: ∀α.τ without inventing documentation.",
        },
      ],
      phaseNumber: 3,
      retryConfig: { maxLocalRetries: 2, maxEscalationRetries: 0 },
    });

    const result = await step.execute({ event: makeEvent("Rewrite comment"), results: new Map() });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.name).toBe("PhaseHardFailError");
      expect(result.error.message).toContain("[planGuardConflict]");
    }
    expect(dispatcher.prompts).toHaveLength(2);
  });

  it("stops on prose after a verification red", async () => {
    const dispatcher = sequenceDispatcher([
      "src/index.ts\n<<<<<<< SEARCH\n=======\nexport const value = 'bad';\n>>>>>>> REPLACE",
      "The verification failure needs a broader investigation before I can edit.",
    ]);
    const config: OrchestratorConfig = {
      profile: LOCAL_PROFILE,
      dispatchers: { "gemma4:26b": dispatcher, "copilot/claude-sonnet-5": dispatcher },
    };
    const step = createVerifiedImplementStep("verified", {
      config,
      workspace,
      languageConfig: makeLanguageConfig(verificationStep(10)),
      phaseNumber: 3,
      retryConfig: { maxLocalRetries: 1, maxEscalationRetries: 0 },
    });

    const result = await step.execute({ event: makeEvent("Add value"), results: new Map() });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.name).toBe("PhaseHardFailError");
      expect(result.error.message).toContain("[proseAfterRed]");
    }
  });

  it("recovers in the escalation loop when the fixer returns prose instead of a patch on its first attempt", async () => {
    const dispatcher = sequenceDispatcher([
      "src/index.ts\n<<<<<<< SEARCH\n=======\nexport const value = 'bad';\n>>>>>>> REPLACE",
      "Let me look at the current file before proposing a fix.",
      "src/index.ts\n<<<<<<< SEARCH\nexport const value = 'bad';\n=======\nexport const value = 1;\n>>>>>>> REPLACE",
    ]);
    const config: OrchestratorConfig = {
      profile: LOCAL_PROFILE,
      dispatchers: { "gemma4:26b": dispatcher },
    };
    // Content-aware verification: passes only once the file actually
    // contains the fixed value, so a prose ("no changes") response that
    // leaves the file at its still-broken content cannot cause a false
    // pass on re-verification.
    const step = createVerifiedImplementStep("verified", {
      config,
      workspace,
      languageConfig: makeLanguageConfig(
        contentCheckingVerificationStep(join(workspace, "src/index.ts"), "export const value = 1;"),
      ),
      retryConfig: { maxLocalRetries: 0, maxEscalationRetries: 2 },
    });

    const result = await step.execute({ event: makeEvent("Add value"), results: new Map() });

    expect(result.ok).toBe(true);
    expect(readFileSync(join(workspace, "src/index.ts"), "utf8")).toBe("export const value = 1;");
    expect(dispatcher.prompts).toHaveLength(3);
  });

  it("retries only the failing step in a multi-step phase, not already-applied steps", async () => {
    // Mirrors a real bedrock-sonnet run: a two-step phase where step 1's
    // patch succeeds and is written to disk immediately, then step 2's
    // patch fails to parse. The retry must target ONLY step 2 -- re-sending
    // step 1's instruction (already satisfied) causes the model to
    // (incorrectly) report "everything is already implemented" instead of
    // fixing step 2.
    const steps: Step[] = [
      { number: 1, title: "Create a.ts", body: "Create src/a.ts exporting a=1" },
      { number: 2, title: "Create b.ts", body: "Create src/b.ts exporting b=2" },
    ];
    const dispatcher = sequenceDispatcher([
      "src/a.ts\n<<<<<<< SEARCH\n=======\nexport const a = 1;\n>>>>>>> REPLACE",
      "Looking at the current file contents, step 1 is already fully implemented.",
      "src/b.ts\n<<<<<<< SEARCH\n=======\nexport const b = 2;\n>>>>>>> REPLACE",
    ]);
    const config: OrchestratorConfig = {
      profile: LOCAL_PROFILE,
      dispatchers: { "gemma4:26b": dispatcher, "copilot/claude-sonnet-5": dispatcher },
    };
    const step = createVerifiedImplementStep("verified", {
      config,
      workspace,
      languageConfig: makeLanguageConfig(verificationStep(0)),
      steps,
      retryConfig: { maxLocalRetries: 1, maxEscalationRetries: 0 },
    });

    const result = await step.execute({ event: makeEvent("Add both files"), results: new Map() });

    expect(result.ok).toBe(true);
    expect(readFileSync(join(workspace, "src/a.ts"), "utf8")).toBe("export const a = 1;");
    expect(readFileSync(join(workspace, "src/b.ts"), "utf8")).toBe("export const b = 2;");

    // The retry prompt (3rd dispatch call) must target step 2 only -- it
    // should NOT re-send step 1's title/instruction.
    expect(dispatcher.prompts).toHaveLength(3);
    expect(dispatcher.prompts[2]).toContain("Create src/b.ts exporting b=2");
    expect(dispatcher.prompts[2]).not.toContain("Create src/a.ts exporting a=1");
  });

  it("emits step-start then step-finish in order for a passing multi-step phase", async () => {
    const steps: Step[] = [
      { number: 1, title: "Create a.ts", body: "Create src/a.ts exporting a=1" },
      { number: 2, title: "Create b.ts", body: "Create src/b.ts exporting b=2" },
    ];
    const dispatcher = sequenceDispatcher([
      "src/a.ts\n<<<<<<< SEARCH\n=======\nexport const a = 1;\n>>>>>>> REPLACE",
      "src/b.ts\n<<<<<<< SEARCH\n=======\nexport const b = 2;\n>>>>>>> REPLACE",
    ]);
    const config: OrchestratorConfig = {
      profile: LOCAL_PROFILE,
      dispatchers: { "gemma4:26b": dispatcher, "copilot/claude-sonnet-5": dispatcher },
    };
    const events: ProgressEvent[] = [];
    const step = createVerifiedImplementStep("verified", {
      config,
      workspace,
      languageConfig: makeLanguageConfig(verificationStep(0)),
      steps,
      phaseNumber: 3,
      onProgress: (e) => events.push(e),
    });

    const result = await step.execute({ event: makeEvent("Add both files"), results: new Map() });

    expect(result.ok).toBe(true);
    expect(events).toEqual([
      {
        kind: "patch-path",
        phase: 3,
        path: "fell-back-to-text",
        reason: "not-capable-text-mode",
        detail: "Model/attempt is not structured-patch capable",
      },
      { kind: "step-start", phase: 3, step: 1, title: "Create a.ts" },
      { kind: "step-finish", phase: 3, step: 1 },
      { kind: "step-start", phase: 3, step: 2, title: "Create b.ts" },
      { kind: "step-finish", phase: 3, step: 2 },
      { kind: "attempt-result", phase: 3, attempt: 0, retry: "local", ok: true },
    ]);
  });

  it("emits step-fail then step-retry then step-finish when a step's implement fails then succeeds", async () => {
    const steps: Step[] = [
      { number: 1, title: "Create a.ts", body: "Create src/a.ts exporting a=1" },
      { number: 2, title: "Create b.ts", body: "Create src/b.ts exporting b=2" },
    ];
    const dispatcher = sequenceDispatcher([
      "src/a.ts\n<<<<<<< SEARCH\n=======\nexport const a = 1;\n>>>>>>> REPLACE",
      "prose response, no patch here",
      "src/b.ts\n<<<<<<< SEARCH\n=======\nexport const b = 2;\n>>>>>>> REPLACE",
    ]);
    const config: OrchestratorConfig = {
      profile: LOCAL_PROFILE,
      dispatchers: { "gemma4:26b": dispatcher, "copilot/claude-sonnet-5": dispatcher },
    };
    const events: ProgressEvent[] = [];
    const step = createVerifiedImplementStep("verified", {
      config,
      workspace,
      languageConfig: makeLanguageConfig(verificationStep(0)),
      steps,
      phaseNumber: 5,
      retryConfig: { maxLocalRetries: 1, maxEscalationRetries: 0 },
      onProgress: (e) => events.push(e),
    });

    const result = await step.execute({ event: makeEvent("Add both files"), results: new Map() });

    expect(result.ok).toBe(true);
    expect(events[0]).toEqual({
      kind: "patch-path",
      phase: 5,
      path: "fell-back-to-text",
      reason: "not-capable-text-mode",
      detail: "Model/attempt is not structured-patch capable",
    });
    expect(events[1]).toEqual({ kind: "step-start", phase: 5, step: 1, title: "Create a.ts" });
    expect(events[2]).toEqual({ kind: "step-finish", phase: 5, step: 1 });
    expect(events[3]).toEqual({ kind: "step-start", phase: 5, step: 2, title: "Create b.ts" });
    expect(events[4].kind).toBe("step-fail");
    expect(events[5]).toEqual({
      kind: "step-retry",
      phase: 5,
      step: 2,
      index: 1,
      max: 1,
      retry: "local",
    });
    expect(events[6]).toEqual({ kind: "step-finish", phase: 5, step: 2 });
  });

  it("fails with a descriptive error when neither languageConfig nor palette is provided", async () => {
    const dispatcher = sequenceDispatcher(["unused"]);
    const config: OrchestratorConfig = {
      profile: LOCAL_PROFILE,
      dispatchers: { "gemma4:26b": dispatcher, "copilot/claude-sonnet-5": dispatcher },
    };
    const step = createVerifiedImplementStep("verified", { config, workspace });

    const result = await step.execute({ event: makeEvent("Add value"), results: new Map() });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain('requires either "languageConfig" or "palette"');
    }
  });

  it("composes the implement system from the devShell palette when palette is provided", async () => {
    const systems: (string | undefined)[] = [];
    const dispatcher: ModelDispatcher = {
      dispatch: async (request: DispatchRequest): Promise<Result<string>> => {
        systems.push(request.system);
        return {
          ok: true,
          value:
            "src/lib.rs\n<<<<<<< SEARCH\n=======\npub fn value() -> i32 { 1 }\n>>>>>>> REPLACE",
        };
      },
    };
    const config: OrchestratorConfig = {
      profile: LOCAL_PROFILE,
      dispatchers: { "gemma4:26b": dispatcher, "copilot/claude-sonnet-5": dispatcher },
    };
    // workspace is not a git repo, so union verification has no touched
    // files to route and trivially succeeds with zero steps -- this test
    // is only exercising the implement-prompt composition wiring.
    const step = createVerifiedImplementStep("verified", {
      config,
      workspace,
      palette: new Set(["cargo"]),
    });

    const result = await step.execute({ event: makeEvent("Add value"), results: new Map() });

    expect(result.ok).toBe(true);
    expect(systems[0]).toContain("Rust idioms");
    expect(systems[0]).toContain("aider-style");
    expect(systems[0]).toContain("EDIT-ONLY");
  });

  it("prefers palette over languageConfig when both are supplied", async () => {
    const systems: (string | undefined)[] = [];
    const dispatcher: ModelDispatcher = {
      dispatch: async (request: DispatchRequest): Promise<Result<string>> => {
        systems.push(request.system);
        return {
          ok: true,
          value: "src/index.ts\n<<<<<<< SEARCH\n=======\nexport const value = 1;\n>>>>>>> REPLACE",
        };
      },
    };
    const config: OrchestratorConfig = {
      profile: LOCAL_PROFILE,
      dispatchers: { "gemma4:26b": dispatcher, "copilot/claude-sonnet-5": dispatcher },
    };
    const step = createVerifiedImplementStep("verified", {
      config,
      workspace,
      languageConfig: makeLanguageConfig(verificationStep(0)),
      palette: new Set(["bun"]),
    });

    const result = await step.execute({ event: makeEvent("Add value"), results: new Map() });

    expect(result.ok).toBe(true);
    // The legacy languageConfig's fixed system prompt is "system prompt"
    // (see makeLanguageConfig) -- confirms the palette-composed prompt won,
    // not the legacy fixed one.
    expect(systems[0]).not.toBe("system prompt");
    expect(systems[0]).toContain("named exports");
  });

  it("discovers existing source files via paletteExtensions when palette is provided", async () => {
    writeFileSync(join(workspace, "existing.rs"), "pub fn existing() -> i32 { 0 }");
    const dispatcher = sequenceDispatcher([
      "src/lib.rs\n<<<<<<< SEARCH\n=======\npub fn value() -> i32 { 1 }\n>>>>>>> REPLACE",
    ]);
    const config: OrchestratorConfig = {
      profile: LOCAL_PROFILE,
      dispatchers: { "gemma4:26b": dispatcher, "copilot/claude-sonnet-5": dispatcher },
    };
    const step = createVerifiedImplementStep("verified", {
      config,
      workspace,
      palette: new Set(["cargo"]),
    });

    const result = await step.execute({ event: makeEvent("Add value"), results: new Map() });

    expect(result.ok).toBe(true);
    expect(dispatcher.prompts[0]).toContain("existing.rs");
    expect(dispatcher.prompts[0]).toContain("pub fn existing()");
  });
});

describe("createVerifiedImplementStep (structured whole-phase dual path)", () => {
  const CLAUDE_SONNET_PROFILE: ModelProfile = {
    name: "anthropic-sonnet",
    roles: {
      planner: "claude-sonnet-5",
      implementer: "claude-sonnet-5",
      debugger: "claude-sonnet-5",
      fixer: "claude-sonnet-5",
      reviewer: "claude-sonnet-5",
      tester: "claude-sonnet-5",
      scaffolder: "claude-sonnet-5",
      explorer: "claude-sonnet-5",
      default: "claude-sonnet-5",
    },
  };

  /** A dispatcher exposing BOTH dispatch (text) and dispatchPatch (structured). */
  function dualPathDispatcher(ops: readonly PatchOp[]): ModelDispatcher & { textCalls: number } {
    const state = { textCalls: 0 };
    return {
      get textCalls() {
        return state.textCalls;
      },
      dispatch: async (_req: DispatchRequest): Promise<Result<string>> => {
        state.textCalls += 1;
        return { ok: true, value: "text-path-should-not-be-used" };
      },
      dispatchPatch: async (_req: DispatchRequest): Promise<Result<readonly PatchOp[]>> => ({
        ok: true,
        value: ops,
      }),
    };
  }

  it("structured-green: applies via structured path and never enters the text loop", async () => {
    const dispatcher = dualPathDispatcher([
      { kind: "create", filePath: "src/index.ts", contents: "export const value = 1;" },
    ]);
    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: { "claude-sonnet-5": dispatcher },
    };
    const step = createVerifiedImplementStep("verified", {
      config,
      workspace,
      languageConfig: makeLanguageConfig(verificationStep(0)),
    });

    const result = await step.execute({ event: makeEvent("Add value"), results: new Map() });

    expect(result.ok).toBe(true);
    expect(readFileSync(join(workspace, "src/index.ts"), "utf8")).toBe("export const value = 1;");
    expect(dispatcher.textCalls).toBe(0);
  });

  it("structured-red: falls back into the text loop when verification fails after structured apply", async () => {
    const dispatcher: ModelDispatcher & { textCalls: number } = (() => {
      const state = { textCalls: 0 };
      return {
        get textCalls() {
          return state.textCalls;
        },
        dispatch: async (_req: DispatchRequest): Promise<Result<string>> => {
          state.textCalls += 1;
          return {
            ok: true,
            value:
              "src/index.ts\n<<<<<<< SEARCH\nexport const value = 'bad';\n=======\nexport const value = 1;\n>>>>>>> REPLACE",
          };
        },
        dispatchPatch: async (_req: DispatchRequest): Promise<Result<readonly PatchOp[]>> => ({
          ok: true,
          value: [
            { kind: "create", filePath: "src/index.ts", contents: "export const value = 'bad';" },
          ],
        }),
      };
    })();

    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: { "claude-sonnet-5": dispatcher },
    };
    const step = createVerifiedImplementStep("verified", {
      config,
      workspace,
      languageConfig: makeLanguageConfig(verificationStep(1)),
      retryConfig: { maxLocalRetries: 1, maxEscalationRetries: 0 },
    });

    const result = await step.execute({ event: makeEvent("Add value"), results: new Map() });

    expect(result.ok).toBe(true);
    expect(dispatcher.textCalls).toBe(1);
    expect(readFileSync(join(workspace, "src/index.ts"), "utf8")).toBe("export const value = 1;");
  });

  it("not-capable: falls back immediately to the text loop, unchanged behavior", async () => {
    const dispatcher = sequenceDispatcher([
      "src/index.ts\n<<<<<<< SEARCH\n=======\nexport const value = 1;\n>>>>>>> REPLACE",
    ]);
    const config: OrchestratorConfig = {
      profile: LOCAL_PROFILE,
      dispatchers: { "gemma4:26b": dispatcher, "copilot/claude-sonnet-5": dispatcher },
    };
    const step = createVerifiedImplementStep("verified", {
      config,
      workspace,
      languageConfig: makeLanguageConfig(verificationStep(0)),
    });

    const result = await step.execute({ event: makeEvent("Add value"), results: new Map() });

    expect(result.ok).toBe(true);
    expect(readFileSync(join(workspace, "src/index.ts"), "utf8")).toBe("export const value = 1;");
  });

  it("partial-apply: rolls back structured changes and falls back to the text loop", async () => {
    writeFileSync(join(workspace, "existing.ts"), "export const a = 1;");
    const dispatcher = (() => {
      const state = { textCalls: 0 };
      return {
        get textCalls() {
          return state.textCalls;
        },
        dispatch: async (_req: DispatchRequest): Promise<Result<string>> => {
          state.textCalls += 1;
          return {
            ok: true,
            value:
              "src/index.ts\n<<<<<<< SEARCH\n=======\nexport const value = 1;\n>>>>>>> REPLACE",
          };
        },
        dispatchPatch: async (_req: DispatchRequest): Promise<Result<readonly PatchOp[]>> => ({
          ok: true,
          value: [
            // op 1 succeeds via applyPatch (a brand-new file).
            { kind: "create", filePath: "src/index.ts", contents: "export const value = 'x';" },
            // op 2 fails via applyPatch: the anchor does not exist in
            // existing.ts, so the whole structured attempt is rejected --
            // op 1's already-applied create must be rolled back before
            // falling back to the text loop.
            { kind: "edit", filePath: "existing.ts", search: "not-present-anchor", replace: "z" },
          ],
        }),
      };
    })();

    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: { "claude-sonnet-5": dispatcher },
    };
    const step = createVerifiedImplementStep("verified", {
      config,
      workspace,
      languageConfig: makeLanguageConfig(verificationStep(0)),
      retryConfig: { maxLocalRetries: 1, maxEscalationRetries: 0 },
    });

    const result = await step.execute({ event: makeEvent("Add value"), results: new Map() });

    expect(result.ok).toBe(true);
    expect(dispatcher.textCalls).toBe(1);
    // The rolled-back create must be gone before the text loop's own create succeeds.
    expect(readFileSync(join(workspace, "src/index.ts"), "utf8")).toBe("export const value = 1;");
  });

  it("emits a structured-applied patch-path event on the verification-green path", async () => {
    const dispatcher = dualPathDispatcher([
      { kind: "create", filePath: "src/index.ts", contents: "export const value = 1;" },
    ]);
    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: { "claude-sonnet-5": dispatcher },
    };
    const events: ProgressEvent[] = [];
    const step = createVerifiedImplementStep("verified", {
      config,
      workspace,
      languageConfig: makeLanguageConfig(verificationStep(0)),
      phaseNumber: 7,
      onProgress: (e) => events.push(e),
    });

    const result = await step.execute({ event: makeEvent("Add value"), results: new Map() });

    expect(result.ok).toBe(true);
    expect(dispatcher.textCalls).toBe(0);
    expect(events).toContainEqual({
      kind: "patch-path",
      phase: 7,
      path: "structured-applied",
      reason: "structured-applied",
    });
  });

  it("emits a fell-back-to-text patch-path event with not-capable-text-mode when the model is not structured-capable", async () => {
    const dispatcher = sequenceDispatcher([
      "src/index.ts\n<<<<<<< SEARCH\n=======\nexport const value = 1;\n>>>>>>> REPLACE",
    ]);
    const config: OrchestratorConfig = {
      profile: LOCAL_PROFILE,
      dispatchers: { "gemma4:26b": dispatcher, "copilot/claude-sonnet-5": dispatcher },
    };
    const events: ProgressEvent[] = [];
    const step = createVerifiedImplementStep("verified", {
      config,
      workspace,
      languageConfig: makeLanguageConfig(verificationStep(0)),
      phaseNumber: 9,
      onProgress: (e) => events.push(e),
    });

    const result = await step.execute({ event: makeEvent("Add value"), results: new Map() });

    expect(result.ok).toBe(true);
    expect(readFileSync(join(workspace, "src/index.ts"), "utf8")).toBe("export const value = 1;");
    expect(events).toContainEqual({
      kind: "patch-path",
      phase: 9,
      path: "fell-back-to-text",
      reason: "not-capable-text-mode",
      detail: "Model/attempt is not structured-patch capable",
    });
  });

  it("emits a fell-back-to-text patch-path event with verification-red-after-structured when structured applies but verification fails", async () => {
    const dispatcher: ModelDispatcher & { textCalls: number } = (() => {
      const state = { textCalls: 0 };
      return {
        get textCalls() {
          return state.textCalls;
        },
        dispatch: async (_req: DispatchRequest): Promise<Result<string>> => {
          state.textCalls += 1;
          return {
            ok: true,
            value:
              "src/index.ts\n<<<<<<< SEARCH\nexport const value = 'bad';\n=======\nexport const value = 1;\n>>>>>>> REPLACE",
          };
        },
        dispatchPatch: async (_req: DispatchRequest): Promise<Result<readonly PatchOp[]>> => ({
          ok: true,
          value: [
            { kind: "create", filePath: "src/index.ts", contents: "export const value = 'bad';" },
          ],
        }),
      };
    })();

    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: { "claude-sonnet-5": dispatcher },
    };
    const events: ProgressEvent[] = [];
    const step = createVerifiedImplementStep("verified", {
      config,
      workspace,
      languageConfig: makeLanguageConfig(verificationStep(1)),
      retryConfig: { maxLocalRetries: 1, maxEscalationRetries: 0 },
      phaseNumber: 11,
      onProgress: (e) => events.push(e),
    });

    const result = await step.execute({ event: makeEvent("Add value"), results: new Map() });

    expect(result.ok).toBe(true);
    expect(dispatcher.textCalls).toBe(1);
    expect(events).toContainEqual({
      kind: "patch-path",
      phase: 11,
      path: "fell-back-to-text",
      reason: "verification-red-after-structured",
      detail: "compile error 1",
    });
  });

  it("short-circuits converged local verification failures into escalation", async () => {
    const dispatcher = sequenceDispatcher([
      "src/index.ts\n<<<<<<< SEARCH\n=======\nexport const value = 1;\n>>>>>>> REPLACE",
      "src/index.ts\n<<<<<<< SEARCH\nexport const value = 1;\n=======\nexport const value = 2;\n>>>>>>> REPLACE",
      "src/index.ts\n<<<<<<< SEARCH\nexport const value = 2;\n=======\nexport const value = 3;\n>>>>>>> REPLACE",
    ]);
    const config: OrchestratorConfig = {
      profile: LOCAL_PROFILE,
      dispatchers: { "gemma4:26b": dispatcher, "copilot/claude-sonnet-5": dispatcher },
    };
    const events: ProgressEvent[] = [];
    const constantFailStep = (): PipelineStep<AIRequestEvent> => ({
      name: "verify",
      execute: async (): Promise<Result<StepResult>> => ({
        ok: false,
        error: new Error("compile error"),
      }),
    });
    const step = createVerifiedImplementStep("verified", {
      config,
      workspace,
      languageConfig: makeLanguageConfig(constantFailStep()),
      retryConfig: { maxLocalRetries: 3, maxEscalationRetries: 1 },
      onProgress: (event) => events.push(event),
    });

    const result = await step.execute({ event: makeEvent("Add value"), results: new Map() });

    expect(dispatcher.prompts).toHaveLength(3);
    const convergence = events.find((event) => event.kind === "convergence");
    expect(convergence).toBeDefined();
    expect(convergence?.kind === "convergence" && convergence.attempt).toBe(1);
    expect(events.some((event) => event.kind === "revert-to-best")).toBe(false);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected failure");
    expect(result.error.message).toContain("failed after 2 local attempt");
  });

  it("reverts a locally regressed git tree before an escalation fix", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vis-revert-"));
    try {
      await $`git init`.cwd(dir).quiet();
      await $`git config user.email "test@example.com"`.cwd(dir).quiet();
      await $`git config user.name "Test User"`.cwd(dir).quiet();
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src/index.ts"), 'export const value = "base";\n');
      await $`git add -A`.cwd(dir).quiet();
      await $`git commit -q -m baseline`.cwd(dir).quiet();

      const verificationConfig: DevCycleLanguageConfig = {
        name: "typescript",
        implementSystem: "system prompt",
        languageHint: "TypeScript",
        sourceExtensions: [".ts"],
        sourceRoots: ["src"],
        toolchainSteps: (): readonly PipelineStep<AIRequestEvent>[] => [
          {
            name: "typecheck",
            execute: async (): Promise<Result<StepResult>> =>
              readFileSync(join(dir, "src/index.ts"), "utf8").includes("BROKEN")
                ? { ok: false, error: new Error("typecheck saw BROKEN") }
                : { ok: true, value: { stepName: "typecheck", output: "ok", durationMs: 0 } },
          },
          {
            name: "test",
            execute: async (): Promise<Result<StepResult>> =>
              readFileSync(join(dir, "src/index.ts"), "utf8").includes("GOOD")
                ? { ok: true, value: { stepName: "test", output: "ok", durationMs: 0 } }
                : { ok: false, error: new Error("test wants GOOD") },
          },
        ],
      };
      const dispatcher = sequenceDispatcher([
        'src/index.ts\n<<<<<<< SEARCH\nexport const value = "base";\n=======\nexport const value = "partial";\n>>>>>>> REPLACE',
        'src/index.ts\n<<<<<<< SEARCH\nexport const value = "partial";\n=======\nexport const value = "BROKEN";\n>>>>>>> REPLACE',
        'src/index.ts\n<<<<<<< SEARCH\nexport const value = "partial";\n=======\nexport const value = "GOOD";\n>>>>>>> REPLACE',
      ]);
      const config: OrchestratorConfig = {
        profile: LOCAL_PROFILE,
        dispatchers: { "gemma4:26b": dispatcher, "copilot/claude-sonnet-5": dispatcher },
      };
      const events: ProgressEvent[] = [];
      const step = createVerifiedImplementStep("verified", {
        config,
        workspace: dir,
        languageConfig: verificationConfig,
        runId: "test-run",
        retryConfig: { maxLocalRetries: 1, maxEscalationRetries: 1 },
        onProgress: (event) => events.push(event),
      });

      const result = await step.execute({ event: makeEvent("Add value"), results: new Map() });

      expect(result.ok).toBe(true);
      expect(
        events.some(
          (event) =>
            event.kind === "snapshot" &&
            event.label === "worse-local-1" &&
            event.treeSha !== undefined,
        ),
      ).toBe(true);
      expect(
        events.some(
          (event) =>
            event.kind === "revert-to-best" &&
            event.fromAttempt === 1 &&
            event.fromBand === "local" &&
            event.toAttempt === 0 &&
            event.toBand === "local",
        ),
      ).toBe(true);
      expect(readFileSync(join(dir, "src/index.ts"), "utf8")).toContain("GOOD");
      expect((await $`git diff --cached --name-only`.cwd(dir).quiet().text()).trim()).toBe("");
      expect(dispatcher.prompts[2]).toContain("test wants GOOD");
      expect(dispatcher.prompts[2]).not.toContain("typecheck saw BROKEN");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("buildPaletteLanguageConfig", () => {
  it("threads coverage and diff through to the routed rust toolchain's tarpaulin/coverage steps (P7)", async () => {
    await $`git init -q`.cwd(workspace).quiet();
    await $`git config user.email "test@example.com"`.cwd(workspace).quiet();
    await $`git config user.name "Test"`.cwd(workspace).quiet();
    writeFileSync(join(workspace, "a.rs"), "// initial\n");
    await $`git add -A`.cwd(workspace).quiet();
    await $`git commit -q -m initial`.cwd(workspace).quiet();
    writeFileSync(join(workspace, "a.rs"), "// modified\n");

    const gated = buildPaletteLanguageConfig(
      workspace,
      new Set(["cargo", "cargo-tarpaulin"]),
      { mode: "threshold", percent: 95 },
      "",
    );
    expect(gated.toolchainSteps(workspace).map((s) => s.name)).toEqual(
      expect.arrayContaining(["tarpaulin", "coverage"]),
    );

    const skipped = buildPaletteLanguageConfig(
      workspace,
      new Set(["cargo", "cargo-tarpaulin"]),
      { mode: "skip" },
      "",
    );
    expect(skipped.toolchainSteps(workspace).map((s) => s.name)).not.toContain("tarpaulin");
  });

  it("omits tarpaulin/coverage when gated but cargo-tarpaulin is absent from the palette", async () => {
    await $`git init -q`.cwd(workspace).quiet();
    await $`git config user.email "test@example.com"`.cwd(workspace).quiet();
    await $`git config user.name "Test"`.cwd(workspace).quiet();
    writeFileSync(join(workspace, "a.rs"), "// initial\n");
    await $`git add -A`.cwd(workspace).quiet();
    await $`git commit -q -m initial`.cwd(workspace).quiet();
    writeFileSync(join(workspace, "a.rs"), "// modified\n");

    const config = buildPaletteLanguageConfig(
      workspace,
      new Set(["cargo"]),
      { mode: "threshold", percent: 95 },
      "",
    );
    expect(config.toolchainSteps(workspace).map((s) => s.name)).not.toContain("tarpaulin");
    expect(config.toolchainSteps(workspace).map((s) => s.name)).not.toContain("coverage");
  });

  it("defaults to no coverage/diff (undefined) when omitted, matching the legacy default-gated behavior", () => {
    const config = buildPaletteLanguageConfig(workspace, new Set(["cargo", "cargo-tarpaulin"]));
    // No touched files in a non-git workspace -- toolchainSteps returns [],
    // but the call itself must not throw when coverage/diff are omitted.
    expect(config.toolchainSteps(workspace)).toEqual([]);
  });
});

describe("buildVerificationFailurePrompt", () => {
  it("includes original instructions, written code, and error output", () => {
    const prompt = buildVerificationFailurePrompt("do it", "code", "error");
    expect(prompt).toContain("do it");
    expect(prompt).toContain("code");
    expect(prompt).toContain("error");
  });

  it("includes the byte-for-byte preservation rules", () => {
    const prompt = buildVerificationFailurePrompt("do it", "code", "error");
    expect(prompt).toContain("Preserve every existing line you were not asked to change");
    expect(prompt).toContain("Never replace content with placeholder or summary comments.");
  });

  it("lists supplied assertion lines under the invariants header", () => {
    const prompt = buildVerificationFailurePrompt("do it", "code", "error", undefined, [
      "Assert: exists README.md",
    ]);
    expect(prompt).toContain("These assertions must hold after your change:");
    expect(prompt).toContain("Assert: exists README.md");
  });

  it("omits the assertions header when no assertion lines are supplied", () => {
    const prompt = buildVerificationFailurePrompt("do it", "code", "error", undefined, []);
    expect(prompt).not.toContain("These assertions must hold after your change:");
  });
});

describe("buildVerificationFailurePrompt bounds and precedence", () => {
  it("lists the repair rules in precedence order", () => {
    const prompt = buildVerificationFailurePrompt("do it", "code", "error");
    expect(prompt).toContain("Rules (in order of precedence):");
    const gate = prompt.indexOf("1. Gate output takes precedence");
    const spec = prompt.indexOf("2. A test's expected values are the specification");
    const asserts = prompt.indexOf("3. Only the listed Assert lines are binding invariants.");
    expect(gate).toBeGreaterThan(-1);
    expect(spec).toBeGreaterThan(gate);
    expect(asserts).toBeGreaterThan(spec);
    expect(prompt).toContain("hand-traced");
    expect(prompt).not.toContain("Change only what the instruction and the error require.");
  });

  it("bounds error output keeping the first-failure head and the tail", () => {
    const errorOutput = `First failure: gate lint\n${"e".repeat(60_000)}\nTAIL-END`;
    const prompt = buildVerificationFailurePrompt("do it", "code", errorOutput);
    expect(prompt).toContain("First failure: gate lint");
    expect(prompt).toContain("TAIL-END");
    expect(prompt).toContain("ai-coding: truncated");
    expect(prompt.length).toBeLessThan(20_000);
  });

  it("bounds previously written code", () => {
    const prompt = buildVerificationFailurePrompt("do it", "c".repeat(100_000), "error");
    expect(prompt.length).toBeLessThan(45_000);
  });
});

describe("capText and capErrorOutput", () => {
  it("returns short text unchanged", () => {
    expect(capText("abc", 10)).toBe("abc");
    expect(capErrorOutput("short")).toBe("short");
  });

  it("keeps head and tail around the truncation marker", () => {
    const out = capText(`HEAD${"m".repeat(100)}TAIL`, 20, 4);
    expect(out.startsWith("HEAD")).toBe(true);
    expect(out.endsWith("TAIL")).toBe(true);
    expect(out).toContain("truncated 88 chars]");
  });

  it("re-prepends a First failure block that lies beyond the kept head", () => {
    const text = `${"x".repeat(20_000)}\nFirst failure:\nE0001 boom\n${"y".repeat(10_000)}`;
    const out = capErrorOutput(text);
    expect(out.startsWith("First failure:")).toBe(true);
    expect(out).toContain("E0001 boom");
    expect(out.length).toBeLessThan(19_000);
  });
});

describe("isNonRetryableLogicError patch-response exemptions", () => {
  it("treats a PatchProseReplyError as retryable", () => {
    const error = new Error("Failed to parse patches: No edit blocks were found.");
    error.name = "PatchProseReplyError";
    expect(isNonRetryableLogicError(error)).toBe(false);
  });

  it("treats a PatchApplyError (incl. scope-violation) as retryable", () => {
    const error = new Error('Failed to apply patch to "x.rs": scope violation');
    error.name = "PatchApplyError";
    expect(isNonRetryableLogicError(error)).toBe(false);
  });

  it("treats an EmptyCompletionError as retryable (classified transient)", () => {
    const error = new Error("Copilot returned no choices");
    error.name = "EmptyCompletionError";
    expect(isNonRetryableLogicError(error)).toBe(false);
  });

  it("treats an ordinary logic error as non-retryable", () => {
    // Classified as a logic error by the `unexpected` marker in the message
    // (classify-error.ts), NOT by the error name.
    const error = new Error("unexpected token in expression");
    expect(isNonRetryableLogicError(error)).toBe(true);
  });
});

describe("computeWorkingTreeDiff", () => {
  it("captures a modification, lists untracked files, truncates, and is empty off-git", async () => {
    const repo = mkdtempSync(join(tmpdir(), "cwtd-"));
    const nonGit = mkdtempSync(join(tmpdir(), "cwtd-nogit-"));
    try {
      await $`git init -q`.cwd(repo).quiet();
      await $`git config user.email test@example.com`.cwd(repo).quiet();
      await $`git config user.name Test`.cwd(repo).quiet();
      writeFileSync(join(repo, "tracked.txt"), "original\n");
      await $`git add tracked.txt`.cwd(repo).quiet();
      await $`git commit -q -m init`.cwd(repo).quiet();
      writeFileSync(join(repo, "tracked.txt"), "modified\n");
      writeFileSync(join(repo, "untracked.txt"), "new\n");

      const diff = computeWorkingTreeDiff(repo);
      expect(diff).toContain("modified");
      expect(diff).toContain("New untracked files:");
      expect(diff).toContain("untracked.txt");

      const truncated = computeWorkingTreeDiff(repo, 10);
      expect(truncated).toContain("[ai-coding: truncated");

      expect(computeWorkingTreeDiff(nonGit)).toBe("");
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(nonGit, { recursive: true, force: true });
    }
  });
});

describe("buildBaselineContext", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "baseline-context-test-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const tsConfig = (roots: string[]): DevCycleLanguageConfig => ({
    name: "typescript",
    implementSystem: "sys",
    languageHint: "TypeScript",
    sourceExtensions: [".ts"],
    sourceRoots: roots,
    toolchainSteps: () => [],
  });

  it("returns empty string when no source files exist and no git diff", () => {
    const result = buildBaselineContext(dir, tsConfig(["src"]));
    expect(result).toBe("");
  });

  it("includes file contents for matching extensions", () => {
    const srcDir = join(dir, "src");
    mkdirSync(srcDir);
    writeFileSync(join(srcDir, "index.ts"), "export const x = 1;");
    const result = buildBaselineContext(dir, tsConfig(["src"]));
    expect(result).toContain("export const x = 1;");
    expect(result).toContain("src/index.ts");
  });

  it("excludes files with non-matching extensions", () => {
    const srcDir = join(dir, "src");
    mkdirSync(srcDir);
    writeFileSync(join(srcDir, "index.ts"), "ts content");
    writeFileSync(join(srcDir, "README.md"), "md content");
    const result = buildBaselineContext(dir, tsConfig(["src"]));
    expect(result).toContain("ts content");
    expect(result).not.toContain("md content");
  });

  it("discovers files recursively into subdirectories", () => {
    const srcDir = join(dir, "src");
    const subDir = join(srcDir, "utils");
    mkdirSync(srcDir);
    mkdirSync(subDir);
    writeFileSync(join(subDir, "helper.ts"), "export const h = 2;");
    const result = buildBaselineContext(dir, tsConfig(["src"]));
    expect(result).toContain("export const h = 2;");
  });

  it("searches all declared sourceRoots", () => {
    const srcDir = join(dir, "src");
    const libDir = join(dir, "lib");
    mkdirSync(srcDir);
    mkdirSync(libDir);
    writeFileSync(join(srcDir, "a.ts"), "const a = 1;");
    writeFileSync(join(libDir, "b.ts"), "const b = 2;");
    const result = buildBaselineContext(dir, tsConfig(["src", "lib"]));
    expect(result).toContain("const a = 1;");
    expect(result).toContain("const b = 2;");
  });

  it("skips node_modules junk directory", () => {
    const nmDir = join(dir, "node_modules", "pkg");
    mkdirSync(nmDir, { recursive: true });
    writeFileSync(join(nmDir, "index.ts"), "should be excluded");
    const result = buildBaselineContext(dir, tsConfig(["."]));
    expect(result).not.toContain("should be excluded");
  });

  it("lists a file only once when sourceRoots overlap", () => {
    const srcDir = join(dir, "src");
    mkdirSync(srcDir);
    writeFileSync(join(srcDir, "once.ts"), "export const once = 1;");
    const result = buildBaselineContext(dir, tsConfig(["src", "."]));
    expect(result.split("export const once = 1;")).toHaveLength(2);
  });

  it("truncates an oversized file with the non-comment marker", () => {
    writeFileSync(join(dir, "big.ts"), "x".repeat(50_000));
    const result = buildBaselineContext(dir, tsConfig(["."]));
    expect(result).toContain("ai-coding: truncated");
    expect(result.length).toBeLessThan(45_000);
  });

  it("defaults to workspace root when sourceRoots is undefined", () => {
    writeFileSync(join(dir, "main.ts"), "export const main = true;");
    const config: DevCycleLanguageConfig = {
      name: "typescript",
      implementSystem: "sys",
      languageHint: "TypeScript",
      sourceExtensions: [".ts"],
      toolchainSteps: () => [],
    };
    const result = buildBaselineContext(dir, config);
    expect(result).toContain("export const main = true;");
  });
});
