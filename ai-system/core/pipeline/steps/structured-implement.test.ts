import { execSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import type {
  AIRequestEvent,
  DispatchRequest,
  ModelDispatcher,
  PatchOp,
  Result,
} from "@ai-coding/shared";

import type { ModelProfile } from "../../../config/model-profiles";
import type { OrchestratorConfig } from "../../orchestrator/orchestrate";
import { STRUCTURED_PATCH_SYSTEM } from "../../orchestrator/patch-guidance";
import { resolveMaxOutputTokens } from "./output-budget";
import { describeCause, tryStructuredPhase } from "./structured-implement";

function makeEvent(action: AIRequestEvent["action"] = "edit"): AIRequestEvent {
  return {
    id: "test",
    timestamp: Date.now(),
    source: "cli",
    action,
    payload: { input: "implement the thing" },
  };
}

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

function textOnlyDispatcher(): ModelDispatcher {
  return {
    dispatch: async (_req: DispatchRequest): Promise<Result<string>> => ({
      ok: true,
      value: "text-response",
    }),
  };
}

function structuredDispatcher(ops: readonly PatchOp[]): ModelDispatcher {
  return {
    dispatch: async (_req: DispatchRequest): Promise<Result<string>> => ({
      ok: true,
      value: "unused",
    }),
    dispatchPatch: async (_req: DispatchRequest): Promise<Result<readonly PatchOp[]>> => ({
      ok: true,
      value: ops,
    }),
  };
}

/**
 * Structured dispatcher that records the last `DispatchRequest` it received,
 * so a test can assert on what `tryStructuredPhase` forwarded to
 * `orchestratePatch` (in particular the `system` field) -- proving the
 * `STRUCTURED_PATCH_SYSTEM` guidance reaches the dispatch layer. This proves
 * WIRING ONLY, not live tool adherence.
 */
function recordingStructuredDispatcher(ops: readonly PatchOp[]): {
  dispatcher: ModelDispatcher;
  requests: DispatchRequest[];
} {
  const requests: DispatchRequest[] = [];
  return {
    requests,
    dispatcher: {
      dispatch: async (_req: DispatchRequest): Promise<Result<string>> => ({
        ok: true,
        value: "unused",
      }),
      dispatchPatch: async (req: DispatchRequest): Promise<Result<readonly PatchOp[]>> => {
        requests.push(req);
        return { ok: true, value: ops };
      },
    },
  };
}

function failingStructuredDispatcher(message: string): ModelDispatcher {
  return {
    dispatch: async (_req: DispatchRequest): Promise<Result<string>> => ({
      ok: true,
      value: "unused",
    }),
    dispatchPatch: async (_req: DispatchRequest): Promise<Result<readonly PatchOp[]>> => ({
      ok: false,
      error: new Error(message),
    }),
  };
}

function throwingStructuredDispatcher(): ModelDispatcher {
  return {
    dispatch: async (_req: DispatchRequest): Promise<Result<string>> => ({
      ok: true,
      value: "unused",
    }),
    dispatchPatch: async (_req: DispatchRequest): Promise<Result<readonly PatchOp[]>> => {
      throw new Error("boom");
    },
  };
}

/**
 * Initialize `workspace` as a git repository with a single seed commit
 * covering everything currently on disk. A freshly `git init`'d repo with
 * NO commits still passes `isGitRepo` (`git rev-parse --is-inside-work-tree`
 * only checks for a `.git` work tree, not a HEAD), but `git reset --hard
 * HEAD` THROWS when there is no HEAD to reset to. Every directory-git test
 * fixture MUST call this after seeding its files so HEAD exists and the
 * git-transactional restore path in `applyEditsTransactionally` behaves as
 * it does in real plan-cycle runs, where the pre-phase tree is always
 * committed.
 */
function initGitRepo(workspace: string): void {
  execSync("git init", { cwd: workspace, encoding: "utf8" });
  execSync('git config user.email "test@example.com"', { cwd: workspace, encoding: "utf8" });
  execSync('git config user.name "Test"', { cwd: workspace, encoding: "utf8" });
  execSync("git add -A", { cwd: workspace, encoding: "utf8" });
  execSync('git commit -m "seed"', { cwd: workspace, encoding: "utf8" });
}

let workspace: string;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "structured-implement-test-"));
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

describe("describeCause", () => {
  it("returns an Error's message", () => {
    expect(describeCause(new Error("boom"))).toBe("boom");
  });

  it("returns the string message of a plain object cause", () => {
    expect(describeCause({ message: "op 0 has no kind" })).toBe("op 0 has no kind");
  });

  it("renders other objects as JSON, never as [object Object]", () => {
    expect(describeCause({ a: 1 })).toBe('{"a":1}');
  });

  it("bounds a long JSON rendering", () => {
    const rendered = describeCause({ big: "x".repeat(2000) });
    expect(rendered.length).toBeLessThan(600);
    expect(rendered).toContain("[truncated]");
  });

  it("falls back to String for values JSON cannot render", () => {
    expect(describeCause(undefined)).toBe("undefined");
    expect(describeCause(42)).toBe("42");
  });
});

describe("tryStructuredPhase", () => {
  it("falls back (err) when the resolved model is not structured-capable", async () => {
    const config: OrchestratorConfig = {
      dispatchers: { "gemma4:26b": structuredDispatcher([]) },
    };

    const result = await tryStructuredPhase(makeEvent(), config, workspace);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.reason).toBe("not-capable-text-mode");
    }
  });

  it("falls back (err) when the dispatcher lacks dispatchPatch", async () => {
    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: { "claude-sonnet-5": textOnlyDispatcher() },
    };

    const result = await tryStructuredPhase(makeEvent(), config, workspace);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.reason).toBe("not-capable-no-dispatch-patch");
    }
  });

  it("falls back (err) when dispatchPatch itself fails", async () => {
    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: { "claude-sonnet-5": failingStructuredDispatcher("truncated tool call") },
    };

    const result = await tryStructuredPhase(makeEvent(), config, workspace);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.reason).toBe("dispatch-error");
      expect(result.error.message).toContain("truncated tool call");
    }
  });

  it("falls back (err) when ops fail patchOpsToEdits conversion", async () => {
    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: {
        "claude-sonnet-5": structuredDispatcher([
          { kind: "edit", filePath: "a.ts", search: "", replace: "y" },
        ]),
      },
    };

    const result = await tryStructuredPhase(makeEvent(), config, workspace);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.reason).toBe("conversion-failed");
    }
  });

  it("applies a valid whole-phase create op to the workspace", async () => {
    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: {
        "claude-sonnet-5": structuredDispatcher([
          { kind: "create", filePath: "src/new.ts", contents: "export const x = 1;" },
        ]),
      },
    };

    const result = await tryStructuredPhase(makeEvent(), config, workspace);
    expect(result.ok).toBe(true);
    expect(readFileSync(join(workspace, "src/new.ts"), "utf8")).toBe("export const x = 1;");
  });

  it("applies GREEN via create->edit coercion when the model emits a create op for an already-existing, non-empty file (Symptom B replay)", async () => {
    // Regression/replay test for the unified bug: a `create` op targeting a
    // file that already exists (e.g. relocated there by an earlier `move`)
    // used to decline with "already exists; cannot create" and fall back to
    // the flaky text loop. This canned ops payload -- not a live dispatch --
    // reproduces exactly that shape through the FULL tryStructuredPhase path,
    // proving coerceCreatesToEdits fires end to end (not only via hand-built
    // PatchEdits in coerce-create-to-edit.test.ts).
    writeFileSync(join(workspace, "crates_parlang_Cargo.toml"), "old manifest content");

    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: {
        "claude-sonnet-5": structuredDispatcher([
          {
            kind: "create",
            filePath: "crates_parlang_Cargo.toml",
            contents: "new manifest content",
          },
        ]),
      },
    };

    const result = await tryStructuredPhase(makeEvent(), config, workspace);
    expect(result.ok).toBe(true);
    expect(readFileSync(join(workspace, "crates_parlang_Cargo.toml"), "utf8")).toBe(
      "new manifest content",
    );
  });

  it("still creates a genuinely new file when the model emits a create op for a non-existent path", async () => {
    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: {
        "claude-sonnet-5": structuredDispatcher([
          { kind: "create", filePath: "brand-new.ts", contents: "export const z = 1;" },
        ]),
      },
    };

    const result = await tryStructuredPhase(makeEvent(), config, workspace);
    expect(result.ok).toBe(true);
    expect(readFileSync(join(workspace, "brand-new.ts"), "utf8")).toBe("export const z = 1;");
  });

  it("forwards STRUCTURED_PATCH_SYSTEM as the dispatched system prompt (proves wiring only, not live tool adherence)", async () => {
    const { dispatcher, requests } = recordingStructuredDispatcher([
      { kind: "create", filePath: "src/new.ts", contents: "export const x = 1;" },
    ]);
    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: { "claude-sonnet-5": dispatcher },
    };

    const result = await tryStructuredPhase(makeEvent(), config, workspace);
    expect(result.ok).toBe(true);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.system).toBe(STRUCTURED_PATCH_SYSTEM);
  });

  it("forwards the resolved output-token budget on the structured path", async () => {
    const { dispatcher, requests } = recordingStructuredDispatcher([
      { kind: "create", filePath: "src/budget.ts", contents: "export const b = 1;" },
    ]);
    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: { "claude-sonnet-5": dispatcher },
    };

    const result = await tryStructuredPhase(makeEvent(), config, workspace);
    expect(result.ok).toBe(true);
    expect(requests[0]?.maxTokens).toBe(resolveMaxOutputTokens(process.env));
  });

  it("applies a multi-op whole-phase patch atomically", async () => {
    writeFileSync(join(workspace, "existing.ts"), "export const a = 1;");

    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: {
        "claude-sonnet-5": structuredDispatcher([
          { kind: "create", filePath: "src/new.ts", contents: "export const b = 2;" },
          { kind: "edit", filePath: "existing.ts", search: "a = 1", replace: "a = 2" },
        ]),
      },
    };

    const result = await tryStructuredPhase(makeEvent(), config, workspace);
    expect(result.ok).toBe(true);
    expect(readFileSync(join(workspace, "src/new.ts"), "utf8")).toBe("export const b = 2;");
    expect(readFileSync(join(workspace, "existing.ts"), "utf8")).toBe("export const a = 2;");
  });

  it("rolls back a partially-applied patch when a later op fails (no half-applied tree)", async () => {
    writeFileSync(join(workspace, "existing.ts"), "export const a = 1;");

    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: {
        "claude-sonnet-5": structuredDispatcher([
          // op 1: succeeds, creates a brand-new file
          { kind: "create", filePath: "src/new.ts", contents: "export const b = 2;" },
          // op 2: succeeds, edits an existing file
          { kind: "edit", filePath: "existing.ts", search: "a = 1", replace: "a = 2" },
          // op 3: fails -- anchor does not exist anymore (already replaced)
          { kind: "edit", filePath: "existing.ts", search: "a = 1", replace: "a = 3" },
        ]),
      },
    };

    const result = await tryStructuredPhase(makeEvent(), config, workspace);
    expect(result.ok).toBe(false);

    // op 1's created file must be rolled back (deleted) -- no half-applied tree.
    expect(existsSync(join(workspace, "src/new.ts"))).toBe(false);
    // op 2's edit must be rolled back to its pre-attempt content.
    expect(readFileSync(join(workspace, "existing.ts"), "utf8")).toBe("export const a = 1;");
  });

  it("rolls back a partial move when a later op fails", async () => {
    writeFileSync(join(workspace, "old.ts"), "export const x = 1;");

    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: {
        "claude-sonnet-5": structuredDispatcher([
          { kind: "move", filePath: "old.ts", toPath: "new.ts" },
          { kind: "edit", filePath: "does-not-exist.ts", search: "y", replace: "z" },
        ]),
      },
    };

    const result = await tryStructuredPhase(makeEvent(), config, workspace);
    expect(result.ok).toBe(false);

    // The move must be reversed: old.ts restored, new.ts removed.
    expect(existsSync(join(workspace, "old.ts"))).toBe(true);
    expect(readFileSync(join(workspace, "old.ts"), "utf8")).toBe("export const x = 1;");
    expect(existsSync(join(workspace, "new.ts"))).toBe(false);
  });

  it("rolls back a coerced create (file-only classification) to its pre-apply content when a later op fails", async () => {
    // The coerced edit here is the ONLY touched path with no directory
    // involved, so this exercises the FILE-ONLY (non-directory-touching)
    // branch of applyEditsTransactionally -- snapshotTouchedPaths /
    // rollbackToSnapshot -- proving rollback covers a create->edit coercion
    // in isolation, not just alongside a co-present move.
    writeFileSync(join(workspace, "manifest.toml"), "original manifest");

    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: {
        "claude-sonnet-5": structuredDispatcher([
          // Coerced to a whole-file-replace edit (manifest.toml already exists).
          { kind: "create", filePath: "manifest.toml", contents: "new manifest" },
          // Fails: anchor does not exist.
          { kind: "edit", filePath: "does-not-exist.ts", search: "y", replace: "z" },
        ]),
      },
    };

    const result = await tryStructuredPhase(makeEvent(), config, workspace);
    expect(result.ok).toBe(false);

    expect(readFileSync(join(workspace, "manifest.toml"), "utf8")).toBe("original manifest");
  });

  it("rolls back a coerced create co-present with a directory move (git-transactional classification)", async () => {
    // The batch also contains a directory move, so touchesDirectory routes
    // the WHOLE batch (including the coerced create) through the
    // GIT-TRANSACTIONAL path (gitRestoreWorkingTree), not the file-only
    // snapshot path -- proving rollback covers a coerced create under BOTH
    // classifications.
    mkdirSync(join(workspace, "src"), { recursive: true });
    writeFileSync(join(workspace, "src", "lib.rs"), "pub fn lib() {}");
    writeFileSync(join(workspace, "manifest.toml"), "original manifest");

    initGitRepo(workspace);

    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: {
        "claude-sonnet-5": structuredDispatcher([
          { kind: "move", filePath: "src", toPath: "crates/parlang/src" },
          // Coerced to a whole-file-replace edit (manifest.toml already exists).
          { kind: "create", filePath: "manifest.toml", contents: "new manifest" },
          // Fails: anchor does not exist.
          { kind: "edit", filePath: "does-not-exist.rs", search: "x", replace: "y" },
        ]),
      },
    };

    const result = await tryStructuredPhase(makeEvent(), config, workspace);
    expect(result.ok).toBe(false);

    // Both the move and the coerced create must be reverted.
    expect(existsSync(join(workspace, "src"))).toBe(true);
    expect(readFileSync(join(workspace, "src", "lib.rs"), "utf8")).toBe("pub fn lib() {}");
    expect(existsSync(join(workspace, "crates"))).toBe(false);
    expect(readFileSync(join(workspace, "manifest.toml"), "utf8")).toBe("original manifest");
  });

  it("declines (err) without throwing or mutating when a move touches a directory", async () => {
    // Regression guard: against the UNPATCHED code, snapshotTouchedPaths did
    // an unconditional `readFileSync` on every touched path, which throws
    // `EISDIR: illegal operation on a directory, read` when the path is an
    // existing directory (legitimate for a move op, since the applier moves
    // via `renameSync`, which supports directories). That throw escaped
    // `tryStructuredPhase`'s never-throws contract and crashed the whole
    // plan-cycle pipeline. This test is the regression guard for the
    // directory-decline fix. Post-fix, this must resolve (not reject) with a
    // clean error Result and leave the workspace untouched.
    //
    // This workspace is NOT a git repo, so it also documents the non-git
    // branch of the git-transactional directory routing added later:
    // directory-touching edits in a non-git workspace decline gracefully
    // with `directory-declined` rather than attempting a git-based apply.
    mkdirSync(join(workspace, "somedir"), { recursive: true });

    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: {
        "claude-sonnet-5": structuredDispatcher([
          { kind: "move", filePath: "somedir", toPath: "dest" },
        ]),
      },
    };

    const result = await tryStructuredPhase(makeEvent(), config, workspace);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.reason).toBe("directory-declined");
    }

    expect(existsSync(join(workspace, "somedir"))).toBe(true);
    expect(lstatSync(join(workspace, "somedir")).isDirectory()).toBe(true);
    expect(existsSync(join(workspace, "dest"))).toBe(false);
  });

  it("declines (err) without mutating when a directory move touches a non-git workspace", async () => {
    // Same non-git-decline outcome as the test above, but expressed as a
    // dedicated positive test for the graceful `directory-declined` branch
    // (rather than only the EISDIR-regression framing above), with an
    // explicit assertion on the decline message.
    mkdirSync(join(workspace, "plaindir"), { recursive: true });
    writeFileSync(join(workspace, "plaindir", "a.txt"), "hello");

    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: {
        "claude-sonnet-5": structuredDispatcher([
          { kind: "move", filePath: "plaindir", toPath: "moved" },
        ]),
      },
    };

    const result = await tryStructuredPhase(makeEvent(), config, workspace);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.reason).toBe("directory-declined");
      expect(result.error.message).toContain("git");
    }

    expect(existsSync(join(workspace, "plaindir"))).toBe(true);
    expect(existsSync(join(workspace, "moved"))).toBe(false);
  });

  it("applies the full multi-directory move batch via the git-transactional path (parlang Phase-0 shape)", async () => {
    // Seeds the exact shape of the real parlang Phase-0 Step 1: whole
    // directories (src, tests, examples) plus a root Cargo.toml, all moved
    // under crates/parlang/. This is the apply-SUCCESS criterion, not merely
    // clean-restore-on-failure -- proves the structured path can carry a
    // real directory-reorg batch end to end.
    mkdirSync(join(workspace, "src"), { recursive: true });
    writeFileSync(join(workspace, "src", "lib.rs"), "pub fn lib() {}");
    mkdirSync(join(workspace, "tests"), { recursive: true });
    writeFileSync(join(workspace, "tests", "it.rs"), "// integration test");
    mkdirSync(join(workspace, "examples"), { recursive: true });
    writeFileSync(join(workspace, "examples", "demo.rs"), "fn main() {}");
    writeFileSync(join(workspace, "Cargo.toml"), '[package]\nname = "parlang"\n');

    initGitRepo(workspace);

    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: {
        "claude-sonnet-5": structuredDispatcher([
          { kind: "move", filePath: "src", toPath: "crates/parlang/src" },
          { kind: "move", filePath: "tests", toPath: "crates/parlang/tests" },
          { kind: "move", filePath: "examples", toPath: "crates/parlang/examples" },
          { kind: "move", filePath: "Cargo.toml", toPath: "crates/parlang/Cargo.toml" },
        ]),
      },
    };

    const result = await tryStructuredPhase(makeEvent(), config, workspace);
    expect(result.ok).toBe(true);

    expect(readFileSync(join(workspace, "crates/parlang/src/lib.rs"), "utf8")).toBe(
      "pub fn lib() {}",
    );
    expect(readFileSync(join(workspace, "crates/parlang/tests/it.rs"), "utf8")).toBe(
      "// integration test",
    );
    expect(readFileSync(join(workspace, "crates/parlang/examples/demo.rs"), "utf8")).toBe(
      "fn main() {}",
    );
    expect(readFileSync(join(workspace, "crates/parlang/Cargo.toml"), "utf8")).toBe(
      '[package]\nname = "parlang"\n',
    );

    expect(existsSync(join(workspace, "src"))).toBe(false);
    expect(existsSync(join(workspace, "tests"))).toBe(false);
    expect(existsSync(join(workspace, "examples"))).toBe(false);
    expect(existsSync(join(workspace, "Cargo.toml"))).toBe(false);
  });

  it("applies a mixed batch: directory move followed by a create under the new destination tree", async () => {
    // Proves mkdirSync(dirname) + renameSync handle nested directory moves,
    // and that op ORDER matters: applyPatch fails an `exists` check if a
    // move destination already exists, so the directory move must precede
    // any create/edit under it -- this is the order a model would emit.
    mkdirSync(join(workspace, "src"), { recursive: true });
    writeFileSync(join(workspace, "src", "lib.rs"), "pub fn lib() {}");

    initGitRepo(workspace);

    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: {
        "claude-sonnet-5": structuredDispatcher([
          { kind: "move", filePath: "src", toPath: "crates/parlang/src" },
          {
            kind: "create",
            filePath: "crates/parlang/src/new_module.rs",
            contents: "pub fn new_module() {}",
          },
        ]),
      },
    };

    const result = await tryStructuredPhase(makeEvent(), config, workspace);
    expect(result.ok).toBe(true);

    expect(readFileSync(join(workspace, "crates/parlang/src/lib.rs"), "utf8")).toBe(
      "pub fn lib() {}",
    );
    expect(readFileSync(join(workspace, "crates/parlang/src/new_module.rs"), "utf8")).toBe(
      "pub fn new_module() {}",
    );
    expect(existsSync(join(workspace, "src"))).toBe(false);
  });

  it("restores the working tree via git when a directory-touching batch fails mid-apply", async () => {
    // First op is a valid directory move; second op fails (edit against a
    // non-existent anchor). Asserts the git-transactional restore
    // (gitRestoreWorkingTree) reverted the tree: the moved directory is back
    // at its original path with original contents, and the destination tree
    // is gone -- proving the text-loop fallback would start from a pristine
    // tree, not a half-applied one. The seed commit (via initGitRepo) is
    // mandatory here: without it, `git reset --hard HEAD` would throw
    // (no-HEAD hazard) instead of restoring cleanly.
    mkdirSync(join(workspace, "src"), { recursive: true });
    writeFileSync(join(workspace, "src", "lib.rs"), "pub fn lib() {}");

    initGitRepo(workspace);

    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: {
        "claude-sonnet-5": structuredDispatcher([
          { kind: "move", filePath: "src", toPath: "crates/parlang/src" },
          { kind: "edit", filePath: "does-not-exist.rs", search: "x", replace: "y" },
        ]),
      },
    };

    const result = await tryStructuredPhase(makeEvent(), config, workspace);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.reason).toBe("apply-failed");
    }

    // Tree restored to the clean pre-apply committed state.
    expect(existsSync(join(workspace, "src"))).toBe(true);
    expect(readFileSync(join(workspace, "src", "lib.rs"), "utf8")).toBe("pub fn lib() {}");
    expect(existsSync(join(workspace, "crates"))).toBe(false);

    const status = execSync("git status --porcelain", { cwd: workspace, encoding: "utf8" });
    expect(status.trim()).toBe("");
  });

  it("attributes apply-failed when an edit anchor does not match", async () => {
    writeFileSync(join(workspace, "existing.ts"), "export const a = 1;");

    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: {
        "claude-sonnet-5": structuredDispatcher([
          { kind: "edit", filePath: "existing.ts", search: "a = 999", replace: "a = 2" },
        ]),
      },
    };

    const result = await tryStructuredPhase(makeEvent(), config, workspace);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.reason).toBe("apply-failed");
    }
  });

  it("(Step 2 boundary) a confirmed table-header rename whose anchor is absent from the on-disk file declines with anchor-unexpandable, tree untouched", async () => {
    // Boundary regression: a confirmed rename (`search` = bare `[lints.clippy]`,
    // `replace` = a differing bare `[lints]` header) whose anchor does NOT
    // exist in the on-disk file must hard-decline with `anchor-unexpandable` --
    // the whole-phase structured attempt returns an error Result and the file
    // is byte-for-byte untouched (no partial mutation).
    const original = '[package]\nname = "foo"\n\n[dependencies]\nserde = "1"\n';
    writeFileSync(join(workspace, "Cargo.toml"), original, "utf8");

    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: {
        "claude-sonnet-5": structuredDispatcher([
          {
            kind: "edit",
            filePath: "Cargo.toml",
            search: "[lints.clippy]",
            replace: "[lints]\nworkspace = true",
          },
        ]),
      },
    };

    const result = await tryStructuredPhase(makeEvent(), config, workspace);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.reason).toBe("anchor-unexpandable");
    }
    expect(readFileSync(join(workspace, "Cargo.toml"), "utf8")).toBe(original);
  });

  it("(Step 2 boundary) two [lints.clippy] headers differing only by trailing comment decline with anchor-unexpandable, tree untouched", async () => {
    // m6 replay at the tryStructuredPhase seam: two `[lints.clippy]` header
    // lines that canonicalize equal (differ only by a trailing `# comment`)
    // make the confirmed rename's canonical matchCount 2, which is not
    // uniquely resolvable -- the attempt must hard-decline and leave the
    // on-disk file byte-for-byte untouched.
    const original = "[lints.clippy]\na = 1\n\n[lints.clippy] # dup\nb = 2\n";
    writeFileSync(join(workspace, "Cargo.toml"), original, "utf8");

    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: {
        "claude-sonnet-5": structuredDispatcher([
          {
            kind: "edit",
            filePath: "Cargo.toml",
            search: "[lints.clippy]",
            replace: "[lints]\nworkspace = true",
          },
        ]),
      },
    };

    const result = await tryStructuredPhase(makeEvent(), config, workspace);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.reason).toBe("anchor-unexpandable");
    }
    expect(readFileSync(join(workspace, "Cargo.toml"), "utf8")).toBe(original);
  });

  it("never throws when the dispatcher rejects (honors the never-throws contract)", async () => {
    // A rejecting dispatchPatch is a real, reachable production path. The
    // central dispatch deadline converts it to an error Result so the
    // structured path reports a dispatch error rather than crashing.
    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: {
        "claude-sonnet-5": throwingStructuredDispatcher(),
      },
    };

    const result = await tryStructuredPhase(makeEvent(), config, workspace);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.reason).toBe("dispatch-error");
    }
  });

  it("cleans a sole-entry [lints] table on the real rename shape (byte-exact, no dangling body)", async () => {
    writeFileSync(
      join(workspace, "Cargo.toml"),
      '[package]\nname = "parlang"\n\n[lints.clippy]\npedantic = "warn"\nmodule_name_repetitions = "allow"\nmust_use_candidate = "allow"\n\n[dependencies]\nserde = "1"\n',
      "utf8",
    );

    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: {
        "claude-sonnet-5": structuredDispatcher([
          {
            kind: "edit",
            filePath: "Cargo.toml",
            search: "[lints.clippy]",
            replace: "[lints]\nworkspace = true",
          },
        ]),
      },
    };

    const result = await tryStructuredPhase(makeEvent(), config, workspace);
    expect(result.ok).toBe(true);
    const finalContent = readFileSync(join(workspace, "Cargo.toml"), "utf8");
    expect(finalContent).toBe(
      '[package]\nname = "parlang"\n\n[lints]\nworkspace = true\n[dependencies]\nserde = "1"\n',
    );
    expect(finalContent).not.toContain("pedantic");
    expect(finalContent).not.toContain("module_name_repetitions");
    expect(finalContent).not.toContain("must_use_candidate");
  });

  it("cleans the sole-entry table when the on-disk header carries a trailing comment", async () => {
    writeFileSync(
      join(workspace, "Cargo.toml"),
      '[package]\nname = "parlang"\n\n[lints.clippy] # lints\npedantic = "warn"\nmodule_name_repetitions = "allow"\nmust_use_candidate = "allow"\n\n[dependencies]\nserde = "1"\n',
      "utf8",
    );

    const config: OrchestratorConfig = {
      profile: CLAUDE_SONNET_PROFILE,
      dispatchers: {
        "claude-sonnet-5": structuredDispatcher([
          {
            kind: "edit",
            filePath: "Cargo.toml",
            search: "[lints.clippy]",
            replace: "[lints]\nworkspace = true",
          },
        ]),
      },
    };

    const result = await tryStructuredPhase(makeEvent(), config, workspace);
    expect(result.ok).toBe(true);
    const finalContent = readFileSync(join(workspace, "Cargo.toml"), "utf8");
    expect(finalContent).toBe(
      '[package]\nname = "parlang"\n\n[lints]\nworkspace = true\n[dependencies]\nserde = "1"\n',
    );
    expect(finalContent).not.toContain("pedantic");
    expect(finalContent).not.toContain("module_name_repetitions");
    expect(finalContent).not.toContain("must_use_candidate");
  });
});
