import { execFileSync, execSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { summarizeGateFailure } from "@ai-coding/pipeline";
import type { PipelineContext, PipelineStep, Result, StepResult } from "@ai-coding/pipeline";
import type { AIAction, AIRequestEvent } from "@ai-coding/shared";

import { classifyError } from "../../../../src/errors/classify-error";
import type { LLMOptions, OrchestratorConfig } from "../../orchestrator/orchestrate";
import { orchestrate } from "../../orchestrator/orchestrate";
import type { DevCycleLanguageConfig } from "../definitions/language-configs";
import { MappedToolchainUnavailableError } from "../feature-runner";
import { PHASE_FAILURE_REASONS, phaseHardFail } from "../phase-hard-fail";
import type { CoverageDirective, Step } from "../plan-parser";
import type { OnProgress } from "../progress";
import {
  composeImplementSystem,
  hasMappedButUnavailableTouchedFile,
  paletteExtensions,
  paletteLanguageHint,
  runUnionVerification,
} from "../routing/route";
import { applyPatch } from "./apply-patch-step";
import type { BestSoFar } from "./best-so-far";
import { recordAttempt, revertToBest } from "./best-so-far";
import { fingerprintFailure, hasConverged } from "./convergence";
import { resolveContextCharBudget, resolveMaxOutputTokens } from "./output-budget";
import { parsePatch, stripEnclosingFence, stripStrayFences } from "./parse-patch";
import { compareProgress, scoreFailure } from "./progress-score";
import {
  DEFAULT_CONTEXT_CHAR_BUDGET,
  DEFAULT_PER_FILE_CHAR_CAP,
  renderBoundedFileContents,
  truncationMarker,
} from "./prompt-context";
import { tryStructuredPhase } from "./structured-implement";
import type { VerificationFailure } from "./verification-failure";
import { classifyVerificationFailure } from "./verification-failure";

const IMPLEMENT_RESULT_NAME = "verified-implement-output";

/**
 * Error names for retryable patch-response failures: a chatty/malformed patch
 * RESPONSE (parse failure), a stale/mismatched SEARCH anchor (apply failure),
 * or a response truncated at the provider output limit. They are model-quality
 * issues -- refreshed file contents and the error message are fed back on the
 * next attempt -- NOT deterministic logic errors, and must be exempted from
 * classifyError's transient/logic fast-fail gate (see
 * `isNonRetryableLogicError` below). classifyError's broad
 * "parse"/"unexpected" logic markers are intended for genuine
 * dispatch/schema failures, not for this pipeline's own patch recovery loop.
 */
const PATCH_RESPONSE_ERROR_NAMES: ReadonlySet<string> = new Set([
  "PatchParseError",
  "PatchProseReplyError",
  "PatchApplyError",
  "OutputTruncatedError",
]);

/**
 * Whether an implement/fix attempt's error should fast-fail the retry loop
 * as a non-retryable logic error, per classifyError -- EXCEPT for the
 * patch-response error modes above, which always remain retry-eligible
 * regardless of their (deterministic-looking but not actually so) message
 * content.
 */
export function isNonRetryableLogicError(error: Error): boolean {
  if (PATCH_RESPONSE_ERROR_NAMES.has(error.name)) return false;
  return classifyError(error).kind === "logic";
}

/** Directories that are always skipped during recursive source discovery. */
const JUNK_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  "build",
  "dist",
  ".venv",
  "__pycache__",
  "result",
  ".direnv",
  "dist-newstyle",
  ".stack-work",
]);

/** Maximum number of source files collected for context to prevent prompt bloat. */
const MAX_SOURCE_FILES = 100;

/** Cap on verification error output carried into a retry prompt. */
const MAX_ERROR_OUTPUT_CHARS = 16_000;

/** Tail of the error output kept after truncation (final summary lines). */
const ERROR_OUTPUT_TAIL_CHARS = 4_000;

/** Characters of a `First failure:` block re-prepended when it lies past the head. */
const FIRST_FAILURE_BLOCK_CHARS = 2_000;

/** Cap on previously written code carried into a retry prompt. */
const MAX_WRITTEN_CODE_CHARS = 40_000;

/**
 * Bound `text` to roughly `cap` characters: keep the head and an optional
 * `tailChars` tail, joined by the non-comment `truncationMarker`. Returns
 * `text` unchanged when it already fits. Pure; never throws.
 *
 * @param text - The text to bound.
 * @param cap - Maximum characters kept from `text` (head plus tail).
 * @param tailChars - Characters kept from the end of `text`; defaults to 0.
 */
export function capText(text: string, cap: number, tailChars = 0): string {
  if (text.length <= cap) return text;
  const tail = tailChars > 0 ? text.slice(-tailChars) : "";
  const head = text.slice(0, Math.max(0, cap - tail.length));
  const dropped = text.length - head.length - tail.length;
  return `${head}${truncationMarker(dropped)}${tail}`;
}

/**
 * Bound verification error output for a retry prompt with `capText`, and
 * guarantee the gate's `First failure:` summary survives: when that block
 * starts beyond the kept head, a bounded copy of it is prepended. Pure.
 *
 * @param text - The raw verification error output.
 */
export function capErrorOutput(text: string): string {
  const capped = capText(text, MAX_ERROR_OUTPUT_CHARS, ERROR_OUTPUT_TAIL_CHARS);
  if (capped === text) return text;
  const at = text.indexOf("First failure:");
  const headChars = MAX_ERROR_OUTPUT_CHARS - ERROR_OUTPUT_TAIL_CHARS;
  if (at === -1 || at + FIRST_FAILURE_BLOCK_CHARS <= headChars) return capped;
  return `${text.slice(at, at + FIRST_FAILURE_BLOCK_CHARS)}\n${capped}`;
}

/**
 * Recursively discover source files under the given root directories.
 *
 * Skips well-known junk directories and stops once MAX_SOURCE_FILES is reached.
 * Each root is resolved relative to the workspace.
 */
function discoverSourceFiles(
  workspace: string,
  roots: readonly string[],
  exts: readonly string[],
): string[] {
  const extSet = new Set(exts);
  const found: string[] = [];
  const seenFiles = new Set<string>();
  const visitedDirs = new Set<string>();

  for (const root of roots) {
    if (found.length >= MAX_SOURCE_FILES) break;
    const rootAbs = resolve(workspace, root);
    if (!existsSync(rootAbs)) continue;

    const stack: string[] = [rootAbs];
    while (stack.length > 0 && found.length < MAX_SOURCE_FILES) {
      const dir = stack.pop() as string;
      if (visitedDirs.has(dir)) continue;
      visitedDirs.add(dir);
      try {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            if (!JUNK_DIRS.has(entry.name)) {
              stack.push(join(dir, entry.name));
            }
          } else if (entry.isFile()) {
            const dotIndex = entry.name.lastIndexOf(".");
            const ext = dotIndex >= 0 ? entry.name.slice(dotIndex) : "";
            const filePath = join(dir, entry.name);
            if (extSet.has(ext) && !seenFiles.has(filePath) && found.length < MAX_SOURCE_FILES) {
              seenFiles.add(filePath);
              found.push(filePath);
            }
          }
        }
      } catch {
        // Directory unreadable; skip.
      }
    }
  }

  return found;
}

/** Retry limits for verified implementation. */
export interface RetryConfig {
  /** Local implementer attempts after the initial attempt. Defaults to 3. */
  readonly maxLocalRetries?: number;
  /** Escalated fixer attempts after local retries are exhausted. Defaults to 1. */
  readonly maxEscalationRetries?: number;
}

/** Options for creating a verified implement composite step. */
export interface VerifiedImplementStepOptions {
  readonly config: OrchestratorConfig;
  readonly workspace: string;
  /** Optional path to the active plan file; excluded from `git clean` during working-tree restores. */
  readonly planPath?: string;
  /**
   * Legacy single-language configuration. Required unless `palette` is
   * provided. When both are supplied, `palette` takes precedence -- see
   * {@link buildPaletteLanguageConfig}.
   */
  readonly languageConfig?: DevCycleLanguageConfig;
  /**
   * Set of tool names detected as available in the workspace's devShell
   * (see `devShellPalette` in `@ai-coding/pipeline`). When provided, the
   * step routes per-file rather than using a single fixed `languageConfig`:
   * context discovery and the implement prompt are composed from every
   * available toolchain (see `paletteExtensions`/`composeImplementSystem`),
   * and verification is the deduped-by-step-name union of toolchains
   * routed from the files actually touched (see `runUnionVerification`).
   */
  readonly palette?: ReadonlySet<string>;
  /**
   * The phase's `Coverage:` directive, used only alongside `palette` --
   * threaded through to `runUnionVerification` so a routed Rust file gates
   * its tarpaulin/coverage steps on the SAME directive the legacy
   * `factory(coverage, diff)` path used to consult. Ignored when
   * `languageConfig` is supplied directly (the legacy path already baked
   * its own coverage directive in at construction time).
   */
  readonly coverage?: CoverageDirective;
  /**
   * Current git diff, used only alongside `palette` for the same
   * coverage-auto-exemption purpose `resolveCoverageThreshold` has always
   * served. Ignored when `languageConfig` is supplied directly.
   */
  readonly diff?: string;
  readonly steps?: readonly Step[];
  /**
   * The phase's declared `Assert:` directives, rendered to canonical text and
   * surfaced in every retry prompt so the model knows which structural
   * invariants must hold. Optional for backward compatibility.
   */
  readonly assertionLines?: readonly string[];
  readonly retryConfig?: RetryConfig;
  /** Phase number this step belongs to, used to tag emitted progress events. */
  readonly phaseNumber?: number;
  /** Correlation id used to capture snapshots before best-tree reverts. */
  readonly runId?: string;
  /** Optional progress reporter; silent when omitted. */
  readonly onProgress?: OnProgress;
  readonly onDegrade?: (phaseNumber: number, detail: string) => void;
  /**
   * Optional sink for persisting real gate stdout/stderr/exitCode/duration
   * to the ledger, already curried to this phase's number by the caller
   * (`runPhase`). Threaded into `buildPaletteLanguageConfig`/the fixed-config
   * `toolchainSteps` call so every real toolchain gate (cargo/bun/etc, both
   * `createShellStep` and `createNixShellStep`) persists a real gate-output
   * ledger line instead of only synthetic unit-test fixtures existing.
   */
  readonly onGateOutput?: (
    name: string,
    stdout: string,
    stderr: string,
    exitCode: number,
    durationMs: number,
  ) => void;
}

/**
 * `VerifiedImplementStepOptions` with `languageConfig` narrowed to always be
 * present. Internal helper functions operate on this resolved shape so they
 * never need to re-check which of `languageConfig`/`palette` was supplied --
 * that resolution happens exactly once, at the top of `execute`.
 */
type ResolvedVerifiedImplementStepOptions = VerifiedImplementStepOptions & {
  readonly languageConfig: DevCycleLanguageConfig;
};

/**
 * Builds a synthetic `DevCycleLanguageConfig` from a devShell palette,
 * satisfying the exact same shape `createVerifiedImplementStep`'s internals
 * already consume (`implementSystem`, `languageHint`, `sourceExtensions`,
 * `sourceRoots`, `toolchainSteps`) -- so every existing code path (prompt
 * building, context discovery, verification execution, retry/escalation
 * logic) works completely UNCHANGED whether it's driven by a fixed
 * `languageConfig` or this palette-derived composite.
 *
 * `toolchainSteps` here is per-file-routed union verification
 * (`runUnionVerification`), not a single toolchain's fixed steps -- so it is
 * intentionally recomputed on every call (each retry re-reads the current
 * git diff, which is correct: verification should reflect whatever the
 * latest attempt actually touched).
 *
 * `name` is a required field on `DevCycleLanguageConfig` but is never read
 * anywhere in this file -- `"typescript"` is used as an inert sentinel.
 */
export function buildPaletteLanguageConfig(
  workspace: string,
  palette: ReadonlySet<string>,
  coverage?: CoverageDirective,
  diff?: string,
  onGateOutput?: (
    name: string,
    stdout: string,
    stderr: string,
    exitCode: number,
    durationMs: number,
  ) => void,
): DevCycleLanguageConfig {
  return {
    name: "typescript",
    languageHint: paletteLanguageHint(palette),
    implementSystem: composeImplementSystem(palette),
    sourceExtensions: paletteExtensions(palette),
    sourceRoots: ["."],
    toolchainSteps: (ws: string) => runUnionVerification(ws, palette, coverage, diff, onGateOutput),
  };
}

/**
 * Describes which attempt of the phase's overall retry budget is currently
 * running, so per-step progress events can report an honest `index/max`
 * against the phase-level budget rather than inventing a per-step counter.
 */
interface AttemptInfo {
  /** Whether this attempt belongs to the local-retry loop or the escalation loop. */
  readonly kind: "local" | "escalation";
  /** Attempt index within its loop. 0 means "first pass" (not a retry). */
  readonly index: number;
  /** The loop's total attempt budget (maxLocalRetries or maxEscalationRetries). */
  readonly max: number;
}

/**
 * Build the retry prompt used when verification fails.
 *
 * Includes the bounded, referenced-first instruction-scoped current file
 * contents so the model computes SEARCH anchors against the present state
 * (not the original bytes). This is critical for patch anchoring to work
 * correctly across multiple retry attempts.
 */
export function buildVerificationFailurePrompt(
  originalInstruction: string,
  writtenCode: string,
  errorOutput: string,
  currentFileContents?: string,
  assertionLines?: readonly string[],
): string {
  const parts = [
    "Fix the implementation so verification passes.",
    "Output ONLY aider-style SEARCH/REPLACE patches for files that need changes.",
    "",
    "Rules (in order of precedence):",
    "1. Gate output takes precedence over any wording in the instruction that asks to keep code verbatim or unchanged.",
    "2. A test's expected values are the specification: do not change an expected value unless the instruction contains the word hand-traced for that test or value.",
    "3. Only the listed Assert lines are binding invariants.",
    "4. Make the minimal edits needed to make the gates pass, including edits to code the instruction provided.",
    "5. Preserve every existing line you were not asked to change and that is unrelated to the failure byte-for-byte, including comments and non-ASCII characters.",
    "6. Never replace content with placeholder or summary comments.",
    "",
    "Original instruction:",
    originalInstruction,
    "",
    "Previously written code:",
    capText(writtenCode, MAX_WRITTEN_CODE_CHARS),
    "",
  ];

  if (assertionLines && assertionLines.length > 0) {
    parts.push("These assertions must hold after your change:");
    for (const line of assertionLines) parts.push(line);
    parts.push("");
  }

  if (currentFileContents) {
    parts.push("Current file contents:");
    parts.push(currentFileContents);
    parts.push("");
  }

  parts.push("Verification error output:");
  parts.push(capErrorOutput(errorOutput));

  return parts.join("\n");
}

function makeEvent(
  ctx: PipelineContext<AIRequestEvent>,
  action: AIAction,
  input: string,
): AIRequestEvent {
  return {
    ...ctx.event,
    action,
    payload: { ...ctx.event.payload, input },
  };
}

function buildImplementationPrompt(
  languageConfig: DevCycleLanguageConfig,
  instruction: string,
  siblingContext?: string,
): string {
  const contextBlock = siblingContext ? `${siblingContext}\n\n---\n\n` : "";
  return `${contextBlock}Implement this ${languageConfig.languageHint} step. Output ONLY fenced code blocks with file paths.\n\nInstruction:\n${instruction}`;
}

function formatPhaseInstruction(steps: readonly Step[], phaseFeedback?: string): string {
  const stepInstructions = steps
    .map((step) => [`Step ${step.number}: ${step.title}`, "", step.body].join("\n"))
    .join("\n\n---\n\n");

  if (phaseFeedback === undefined) return stepInstructions;

  return [stepInstructions, "", "Phase verification feedback:", phaseFeedback].join("\n");
}

/**
 * Build a baseline context that includes relevant file contents and git diff.
 *
 * Uses config-driven recursive source discovery across all declared sourceRoots,
 * skipping junk directories. Supplied on every attempt so the model always has
 * up-to-date context for computing SEARCH anchors.
 */
export function buildBaselineContext(workspace: string, config: DevCycleLanguageConfig): string {
  const roots = config.sourceRoots ?? ["."];
  const files = discoverSourceFiles(workspace, roots, config.sourceExtensions);
  const parts: string[] = [];

  if (files.length > 0) {
    const budget = resolveContextCharBudget(process.env, DEFAULT_CONTEXT_CHAR_BUDGET);
    const fileParts: string[] = [];
    let usedChars = 0;
    let omittedChars = 0;
    for (const file of files) {
      const relPath = relative(workspace, file);
      const content = capText(readFileSync(file, "utf8"), DEFAULT_PER_FILE_CHAR_CAP);
      if (usedChars + content.length > budget) {
        omittedChars += content.length;
        continue;
      }
      usedChars += content.length;
      fileParts.push(`// ${relPath}\n${content}`);
    }
    if (omittedChars > 0) fileParts.push(truncationMarker(omittedChars).trim());
    parts.push(`Existing project files:\n\n${fileParts.join("\n\n---\n\n")}`);
  }

  // Include current git diff, bounded like a single file.
  try {
    const gitDiff = execSync("git diff", { cwd: workspace, encoding: "utf8" });
    if (gitDiff.trim()) {
      parts.push(`Current git diff:\n\n${capText(gitDiff, DEFAULT_PER_FILE_CHAR_CAP)}`);
    }
  } catch {
    // git diff failed; continue without it
  }

  return parts.length > 0 ? parts.join("\n\n---\n\n") : "";
}

/**
 * Compute the real working-tree diff versus HEAD plus a list of untracked new
 * files, bounded to `maxChars` with a non-comment truncation marker.
 * Non-throwing: returns an empty string when git is unavailable or there is no
 * diff, so the retry prompt degrades gracefully. Uses argv arrays
 * (`execFileSync`) rather than a shell string.
 */
export function computeWorkingTreeDiff(workspace: string, maxChars = 40_000): string {
  const sections: string[] = [];
  try {
    const diff = execFileSync("git", ["diff", "HEAD"], { cwd: workspace, encoding: "utf8" });
    if (diff.trim()) sections.push(diff);
  } catch {
    // git unavailable or no HEAD; fall through.
  }
  try {
    const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], {
      cwd: workspace,
      encoding: "utf8",
    });
    if (untracked.trim()) sections.push(`New untracked files:\n${untracked.trim()}`);
  } catch {
    // git unavailable; fall through.
  }
  const joined = sections.join("\n\n");
  if (joined.length <= maxChars) return joined;
  const dropped = joined.length - maxChars;
  return `${joined.slice(0, maxChars)}\n[ai-coding: truncated ${dropped} chars]`;
}

async function runImplementAttempt(
  ctx: PipelineContext<AIRequestEvent>,
  options: ResolvedVerifiedImplementStepOptions,
  prompt: string,
  action: AIAction,
): Promise<Result<string>> {
  const llmOptions: LLMOptions = {
    system: options.languageConfig.implementSystem,
    temperature: action === "fix" ? 0.2 : 0.4,
    maxTokens: resolveMaxOutputTokens(process.env),
  };
  const result = await orchestrate(makeEvent(ctx, action, prompt), options.config, llmOptions);
  if (!result.ok) return result;
  return { ok: true, value: result.value.response };
}

async function writeImplementation(
  workspace: string,
  implementation: string,
  planText?: string,
): Promise<Result<void>> {
  // Parse the implementation as aider-style patches. Tolerate a single
  // enclosing code fence (e.g. ```bash ... ```) that some models wrap their
  // output in -- stripping it here keeps parsePatch's grammar strict while
  // absorbing this common weak-model failure mode before it reaches parsing.
  // Tolerate a single enclosing fence AND stray out-of-block fence lines that
  // chatty models interleave around/between aider blocks, before parsing.
  const parseResult = parsePatch(stripStrayFences(stripEnclosingFence(implementation)));
  if (!parseResult.ok) {
    const error = new Error(`Failed to parse patches: ${parseResult.error.message}`);
    // Named distinctly so callers can exempt this failure mode from
    // classifyError's transient/logic gate (see PATCH_RESPONSE_ERROR_NAMES):
    // a chatty/malformed/prose patch RESPONSE is a retryable model-quality
    // issue, not a deterministic logic error -- retrying with the error fed
    // back as corrective context is the pipeline's primary, load-bearing
    // recovery mechanism for weak/chatty models and predates classifyError
    // entirely. A prose-only reply is named distinctly but is equally
    // retryable (both names are in PATCH_RESPONSE_ERROR_NAMES).
    error.name = parseResult.error.prose ? "PatchProseReplyError" : "PatchParseError";
    return { ok: false, error };
  }

  // Apply the patches to the workspace
  const applyResult = await applyPatch(workspace, parseResult.value, { planText });
  if (!applyResult.ok) {
    const error = new Error(
      `Failed to apply patch to "${applyResult.error.filePath}": ${applyResult.error.message}`,
    );
    // Same exemption reasoning as PatchParseError above: a SEARCH anchor
    // that doesn't match the current file contents is a retryable
    // model-quality issue (refreshed file contents are fed back on retry),
    // not a deterministic logic error.
    error.name = "PatchApplyError";
    return { ok: false, error };
  }

  return { ok: true, value: undefined };
}

async function runVerification(
  ctx: PipelineContext<AIRequestEvent>,
  steps: readonly PipelineStep<AIRequestEvent>[],
  onGateFailure?: (failure: VerificationFailure) => void,
): Promise<Result<readonly StepResult[]>> {
  const completed: StepResult[] = [];
  const gateNames = steps.map((step) => step.name);
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    if (step === undefined) continue;
    const result = await step.execute(ctx);
    if (!result.ok) {
      onGateFailure?.(classifyVerificationFailure(gateNames, index, result.error));
      return result;
    }
    ctx.results.set(step.name, result.value);
    completed.push(result.value);
  }
  return { ok: true, value: completed };
}

async function implementAndWrite(
  ctx: PipelineContext<AIRequestEvent>,
  options: ResolvedVerifiedImplementStepOptions,
  prompt: string,
  action: AIAction,
): Promise<Result<string>> {
  const implementResult = await runImplementAttempt(ctx, options, prompt, action);
  if (!implementResult.ok) return implementResult;

  const planText = options.steps?.map((step) => step.body).join("\n\n");
  const writeResult = await writeImplementation(options.workspace, implementResult.value, planText);
  if (!writeResult.ok) return writeResult;

  return { ok: true, value: implementResult.value };
}

async function implementAllPhaseSteps(
  ctx: PipelineContext<AIRequestEvent>,
  options: ResolvedVerifiedImplementStepOptions,
  steps: readonly Step[],
  baselineContext?: string,
): Promise<Result<string>> {
  const implementations: string[] = [];
  for (const step of steps) {
    const prompt = buildImplementationPrompt(options.languageConfig, step.body, baselineContext);
    const result = await implementAndWrite(ctx, options, prompt, "edit");
    if (!result.ok) return result;
    implementations.push(result.value);
  }
  return { ok: true, value: implementations.join("\n\n") };
}

/** Outcome of attempting a run of phase steps starting at a given index. */
type PhaseStepsOutcome =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly error: Error; readonly failedAtIndex: number };

/**
 * Implement phase steps starting at `startIndex`, using `buildStepPrompt` to
 * construct each step's prompt.
 *
 * On failure, reports the index of the failing step so the caller can retry
 * from exactly that step rather than re-sending already-applied steps. This
 * matters because a multi-step phase applies each step's patch immediately
 * as it succeeds: if a LATER step fails, re-sending ALL steps (including
 * ones already correctly applied) confuses the model -- having just been
 * shown that steps 1..N-1 are already present in the current file contents,
 * it tends to report "everything is already implemented" in prose instead
 * of fixing the one step that actually failed.
 */
async function implementPhaseSteps(
  ctx: PipelineContext<AIRequestEvent>,
  options: ResolvedVerifiedImplementStepOptions,
  steps: readonly Step[],
  startIndex: number,
  buildStepPrompt: (step: Step) => string,
  attempt: AttemptInfo,
  action: AIAction = "edit",
): Promise<PhaseStepsOutcome> {
  const phase = options.phaseNumber ?? 0;
  const implementations: string[] = [];
  for (let i = startIndex; i < steps.length; i++) {
    const step = steps[i] as Step;

    if (attempt.index > 0 && i === startIndex) {
      options.onProgress?.({
        kind: "step-retry",
        phase,
        step: step.number,
        index: attempt.index,
        max: attempt.max,
        retry: attempt.kind,
      });
    } else {
      options.onProgress?.({ kind: "step-start", phase, step: step.number, title: step.title });
    }

    const result = await implementAndWrite(ctx, options, buildStepPrompt(step), action);
    if (!result.ok) {
      options.onProgress?.({
        kind: "step-fail",
        phase,
        step: step.number,
        reason: result.error.message,
      });
      return { ok: false, error: result.error, failedAtIndex: i };
    }
    options.onProgress?.({ kind: "step-finish", phase, step: step.number });
    implementations.push(result.value);
  }
  return { ok: true, value: implementations.join("\n\n") };
}

/**
 * Read instruction-scoped current file contents for retries, preferring the
 * bounded referenced-first selection and falling back to the full source tree
 * only when that selection is empty.
 */
function readCurrentFileContents(
  workspace: string,
  config: DevCycleLanguageConfig,
  instruction: string,
): string {
  const bounded = renderBoundedFileContents(workspace, instruction);
  if (bounded !== "") return bounded;

  const roots = config.sourceRoots ?? ["."];
  const files = discoverSourceFiles(workspace, roots, config.sourceExtensions);

  if (files.length === 0) return "";

  const parts: string[] = [];
  for (const file of files) {
    const relPath = relative(workspace, file);
    const content = readFileSync(file, "utf8");
    parts.push(`// ${relPath}\n${content}`);
  }

  return `Current file contents:\n\n${parts.join("\n\n---\n\n")}`;
}

/** Create a composite step that implements, writes, verifies, and retries a phase step. */
export function createVerifiedImplementStep(
  name: string,
  baseOptions: VerifiedImplementStepOptions,
): PipelineStep<AIRequestEvent> {
  const maxLocalRetries = baseOptions.retryConfig?.maxLocalRetries ?? 3;
  const maxEscalationRetries = baseOptions.retryConfig?.maxEscalationRetries ?? 1;

  return {
    name,
    execute: async (ctx: PipelineContext<AIRequestEvent>): Promise<Result<StepResult>> => {
      const startedAt = Date.now();

      // Resolve the effective languageConfig ONCE, up front: when a devShell
      // `palette` is supplied it takes precedence and is composed into a
      // synthetic DevCycleLanguageConfig (see buildPaletteLanguageConfig) so
      // every line below -- prompt building, context discovery, verification,
      // retry/escalation -- runs completely UNCHANGED regardless of which
      // path produced `options.languageConfig`. Falls back to the legacy
      // fixed `languageConfig` when no palette is given (existing callers
      // are entirely unaffected by this branch).
      let languageConfig: DevCycleLanguageConfig;
      if (baseOptions.palette) {
        languageConfig = buildPaletteLanguageConfig(
          baseOptions.workspace,
          baseOptions.palette,
          baseOptions.coverage,
          baseOptions.diff,
          baseOptions.onGateOutput,
        );
      } else if (baseOptions.languageConfig) {
        languageConfig = baseOptions.languageConfig;
      } else {
        return {
          ok: false,
          error: new Error(
            `Verified implement step "${name}" requires either "languageConfig" or "palette" in its options`,
          ),
        };
      }
      const options: ResolvedVerifiedImplementStepOptions = { ...baseOptions, languageConfig };

      const originalInstruction = ctx.event.payload.input ?? "";
      const phaseSteps = options.steps;

      // Vacuous-pass guard: an empty verification set on a phase that is
      // expected to produce changes is NOT a pass. In palette mode, however,
      // an empty verification set is valid when the changed files are on the
      // explicit edit-only floor (for example docs or an unavailable
      // toolchain). The fixed-config path alone can prove that an empty set
      // is vacuous at this layer.
      // Fail loudly so the run never silently green on zero verification.
      //
      // This MUST be (re)computed fresh immediately before every
      // `runVerification` call below, never once up front: the palette-routed
      // union verification (`runUnionVerification`) is derived from the LIVE
      // git diff. Computing it before any implementation attempt has run
      // would see the diff as it stood BEFORE this phase touched anything --
      // typically empty on the normal, expected clean-tree start of a phase --
      // and would hard-fail every phase before it even had a chance to make
      // its changes. The guard is only meaningful AFTER an implementation
      // attempt has run and STILL produced nothing routable.
      const computeVerificationOrFail = ():
        | { readonly ok: true; readonly steps: readonly PipelineStep<AIRequestEvent>[] }
        | { readonly ok: false; readonly error: Error } => {
        const steps = options.languageConfig.toolchainSteps(
          options.workspace,
          options.coverage,
          options.diff,
          options.palette,
          options.onGateOutput,
        );
        if (steps.length === 0 && phaseSteps !== undefined && options.palette === undefined) {
          const reason =
            "no touched files routed to a verification toolchain — " +
            "verification would be vacuously empty";
          options.onProgress?.({
            kind: "vacuous-pass",
            phase: options.phaseNumber ?? 0,
            reason,
          });
          return phaseHardFail(options.phaseNumber ?? 0, PHASE_FAILURE_REASONS.vacuousPass, reason);
        }
        return { ok: true, steps };
      };

      /**
       * Single verification-decision helper routed through by every
       * verification call site in this function. In palette mode, first
       * checks whether any touched file maps to a known toolchain that is
       * unavailable in the devShell -- this check fires unconditionally on
       * the touched-set property, not gated on an empty step set, and
       * surfaces as a MappedToolchainUnavailableError (an environment
       * error, not an ordinary phase failure). Then runs the existing
       * legacy vacuous-pass check (computeVerificationOrFail), and finally
       * runs verification itself.
       */
      let lastVerificationFailure: VerificationFailure | undefined;
      const verifyOrFail = async (): Promise<
        | { readonly ok: true; readonly value: readonly StepResult[] }
        | { readonly ok: false; readonly error: Error }
      > => {
        lastVerificationFailure = undefined;
        if (options.palette !== undefined) {
          const mappedUnavailable = hasMappedButUnavailableTouchedFile(
            options.workspace,
            options.palette,
          );
          if (mappedUnavailable.hit) {
            return {
              ok: false,
              error: new MappedToolchainUnavailableError(
                `Touched file "${mappedUnavailable.filePath}" requires the "${mappedUnavailable.toolchain}" toolchain, which is unavailable in this workspace's devShell.`,
              ),
            };
          }
        }

        const verificationCheck = computeVerificationOrFail();
        if (!verificationCheck.ok) return verificationCheck;

        return runVerification(ctx, verificationCheck.steps, (failure) => {
          lastVerificationFailure = failure;
        });
      };

      const baselineContext = buildBaselineContext(options.workspace, options.languageConfig);
      let prompt = baselineContext
        ? buildImplementationPrompt(options.languageConfig, originalInstruction, baselineContext)
        : originalInstruction;
      let implementation = "";
      let lastError: Error | undefined;
      let attemptNumber = 0;
      // Only meaningful when phaseSteps is defined. Tracks how many of the
      // phase's steps have been successfully applied so far (0..steps.length).
      // A value less than steps.length means a retry should resume from
      // exactly that step rather than re-sending already-applied steps.
      let stepCursor = 0;
      let bestSoFar: BestSoFar | undefined;
      let previousFingerprint: string | undefined;
      let previousImplementError: string | undefined;
      let localAttemptsRun = 1 + maxLocalRetries;

      /** Record a verification failure and restore a prior better tree on regression. */
      const onVerificationFailed = (
        attempt: number,
        band: "local" | "escalation",
        error: Error,
      ): string | undefined => {
        if (lastVerificationFailure === undefined) return undefined;
        const score = scoreFailure(lastVerificationFailure);
        const fingerprint = fingerprintFailure(lastVerificationFailure);
        if (bestSoFar !== undefined && compareProgress(bestSoFar.score, score) === "worse") {
          const outcome = revertToBest({
            workspace: options.workspace,
            runId: options.runId,
            phase: options.phaseNumber ?? 0,
            planPath: options.planPath,
            attempt,
            band,
            best: bestSoFar,
            current: score,
          });
          if (outcome.snapshot !== undefined) {
            const snapshot = outcome.snapshot;
            const label = `worse-${band}-${attempt}`;
            options.onProgress?.(
              snapshot.ok
                ? {
                    kind: "snapshot",
                    phase: options.phaseNumber ?? 0,
                    label,
                    dir: snapshot.dir,
                    treeSha: snapshot.treeSha,
                  }
                : {
                    kind: "snapshot",
                    phase: options.phaseNumber ?? 0,
                    label,
                    reason: snapshot.reason,
                  },
            );
          }
          if (outcome.reverted) {
            options.onProgress?.({
              kind: "revert-to-best",
              phase: options.phaseNumber ?? 0,
              fromAttempt: attempt,
              fromBand: band,
              toAttempt: bestSoFar.attempt,
              toBand: bestSoFar.band,
            });
            implementation = computeWorkingTreeDiff(options.workspace);
            lastError = bestSoFar.error;
          }
        }
        bestSoFar = recordAttempt(options.workspace, score, error, attempt, band, bestSoFar);
        lastVerificationFailure = undefined;
        return fingerprint;
      };

      // Try the WHOLE-PHASE structured patch path first, ahead of the
      // incremental text loop below. `tryStructuredPhase` is a no-op for any
      // model/attempt that isn't structured-capable (it never touches
      // config.dispatchers directly -- see orchestratePatch) and never
      // mutates the workspace on failure (transactional apply with
      // rollback). If it succeeds and verification goes green, the phase is
      // done and the text loop below is never entered. If it succeeds but
      // verification is red, this is treated as if the local loop's FIRST
      // attempt (index 0) already ran and failed on verification -- the
      // loop below then starts at attemptNumber 1 with `implementation`/
      // `lastError`/`stepCursor`/`prompt` pre-populated exactly as the
      // bottom of the loop body would leave them after a failed verification
      // attempt, so every existing retry/escalation branch runs completely
      // UNCHANGED from here on. On any structured failure (not-capable,
      // dispatch error, conversion error, or apply failure), nothing is
      // touched and the loop below runs exactly as it does today.
      const structuredResult = await tryStructuredPhase(
        makeEvent(ctx, "edit", prompt),
        options.config,
        options.workspace,
        options.planPath,
        options.steps?.map((step) => step.body).join("\n\n"),
      );
      if (structuredResult.ok) {
        const verificationResult = await verifyOrFail();
        if (
          !verificationResult.ok &&
          verificationResult.error instanceof MappedToolchainUnavailableError
        ) {
          return verificationResult;
        }
        if (verificationResult.ok) {
          options.onProgress?.({
            kind: "attempt-result",
            phase: options.phaseNumber ?? 0,
            attempt: 0,
            retry: "structured",
            ok: true,
          });
          options.onProgress?.({
            kind: "patch-path",
            phase: options.phaseNumber ?? 0,
            path: "structured-applied",
            reason: "structured-applied",
          });
          return {
            ok: true,
            value: {
              stepName: name,
              output: "Verified implementation via structured whole-phase patch",
              durationMs: Date.now() - startedAt,
            },
          };
        }

        implementation = computeWorkingTreeDiff(options.workspace);
        lastError = verificationResult.error;
        stepCursor = phaseSteps?.length ?? 0;
        attemptNumber = 1;
        previousFingerprint = onVerificationFailed(0, "local", verificationResult.error);

        options.onProgress?.({
          kind: "attempt-result",
          phase: options.phaseNumber ?? 0,
          attempt: 0,
          retry: "structured",
          ok: false,
          error: verificationResult.error.message.slice(0, 4000),
        });
        options.onProgress?.({
          kind: "patch-path",
          phase: options.phaseNumber ?? 0,
          path: "fell-back-to-text",
          reason: "verification-red-after-structured",
          detail: verificationResult.error.message.slice(0, 4000),
        });

        const currentFileContents = readCurrentFileContents(
          options.workspace,
          options.languageConfig,
          originalInstruction,
        );
        prompt = buildVerificationFailurePrompt(
          phaseSteps === undefined ? originalInstruction : formatPhaseInstruction(phaseSteps),
          implementation,
          lastError.message,
          currentFileContents,
          options.assertionLines,
        );
      } else {
        // Only `anchor-unexpandable` — the well-understood
        // confirmed-rename-unresolvable class — hard-aborts; all other
        // structured failures keep the historical text-loop fallback.
        if (
          options.config.strict === true &&
          (structuredResult.error.reason === "dispatch-error" ||
            structuredResult.error.reason === "conversion-failed")
        ) {
          return phaseHardFail(
            options.phaseNumber ?? 0,
            structuredResult.error.reason === "dispatch-error"
              ? PHASE_FAILURE_REASONS.dispatchError
              : PHASE_FAILURE_REASONS.conversionFailed,
            `structured patch declined with ${structuredResult.error.reason} under --strict: ${structuredResult.error.detail ?? structuredResult.error.message}`,
          );
        }
        if (structuredResult.error.reason === "anchor-unexpandable") {
          options.onProgress?.({
            kind: "patch-path",
            phase: options.phaseNumber ?? 0,
            path: "structured-aborted",
            reason: "anchor-unexpandable",
            detail: structuredResult.error.message,
          });
          return {
            ok: false,
            error: new Error(
              `Phase ${options.phaseNumber ?? 0} aborted: structured patch declined with anchor-unexpandable (no aider-text fallback): ${structuredResult.error.message}`,
            ),
          };
        }

        options.onProgress?.({
          kind: "patch-path",
          phase: options.phaseNumber ?? 0,
          path: "fell-back-to-text",
          reason: structuredResult.error.reason,
          // Fall back to the decline message when no dedicated detail was
          // populated (only the dispatch-error reason carries its own detail),
          // so every decline reason renders a non-empty diagnostic.
          detail: structuredResult.error.detail ?? structuredResult.error.message,
        });
        options.onDegrade?.(
          options.phaseNumber ?? 0,
          structuredResult.error.detail ?? structuredResult.error.message,
        );
      }

      const totalImplementerAttempts = 1 + maxLocalRetries;
      for (; attemptNumber < totalImplementerAttempts; attemptNumber++) {
        let implementResult: Result<string>;

        if (phaseSteps === undefined) {
          implementResult =
            attemptNumber === 0
              ? await implementAndWrite(ctx, options, prompt, "edit")
              : await implementAndWrite(
                  ctx,
                  options,
                  buildImplementationPrompt(options.languageConfig, prompt),
                  "edit",
                );
        } else if (attemptNumber === 0) {
          const phaseResult = await implementPhaseSteps(
            ctx,
            options,
            phaseSteps,
            0,
            (step) => buildImplementationPrompt(options.languageConfig, step.body, baselineContext),
            { kind: "local", index: 0, max: maxLocalRetries },
          );
          if (phaseResult.ok) {
            stepCursor = phaseSteps.length;
            implementResult = phaseResult;
          } else {
            stepCursor = phaseResult.failedAtIndex;
            implementResult = phaseResult;
          }
        } else if (stepCursor < phaseSteps.length) {
          // Recovering from a step-level implement failure (not a
          // verification failure): retry ONLY the remaining steps, starting
          // at the one that failed, with the error and refreshed file
          // contents attached to that step's own instruction. Re-sending
          // already-applied steps here is what caused the model to
          // (incorrectly) report "everything is already implemented"
          // instead of fixing the one step that actually failed.
          const currentFileContents = readCurrentFileContents(
            options.workspace,
            options.languageConfig,
            originalInstruction,
          );
          const errorMessage = lastError?.message ?? "Implementation failed without diagnostics";
          const phaseResult = await implementPhaseSteps(
            ctx,
            options,
            phaseSteps,
            stepCursor,
            (step) =>
              buildImplementationPrompt(
                options.languageConfig,
                buildVerificationFailurePrompt(
                  formatPhaseInstruction([step]),
                  "",
                  errorMessage,
                  currentFileContents,
                  options.assertionLines,
                ),
              ),
            { kind: "local", index: attemptNumber, max: maxLocalRetries },
          );
          if (phaseResult.ok) {
            stepCursor = phaseSteps.length;
            implementResult = phaseResult;
          } else {
            stepCursor = phaseResult.failedAtIndex;
            implementResult = phaseResult;
          }
        } else {
          // All phase steps have been successfully applied at least once;
          // this retry is recovering from a VERIFICATION failure (not an
          // implement-level failure), so fall back to the full combined
          // instruction plus error -- a cross-step issue may require
          // revisiting any of the already-applied steps.
          options.onProgress?.({
            kind: "phase-attempt",
            phase: options.phaseNumber ?? 0,
            retry: "local",
            index: attemptNumber,
            max: maxLocalRetries,
          });
          implementResult = await implementAndWrite(
            ctx,
            options,
            buildImplementationPrompt(options.languageConfig, prompt),
            "edit",
          );
        }

        if (implementResult.ok) {
          implementation = implementResult.value;

          const verificationResult = await verifyOrFail();
          if (
            !verificationResult.ok &&
            verificationResult.error instanceof MappedToolchainUnavailableError
          ) {
            return verificationResult;
          }
          options.onProgress?.({
            kind: "attempt-result",
            phase: options.phaseNumber ?? 0,
            attempt: attemptNumber,
            retry: "local",
            ok: verificationResult.ok,
            ...(verificationResult.ok
              ? {}
              : { error: verificationResult.error.message.slice(0, 4000) }),
          });
          if (verificationResult.ok) {
            return {
              ok: true,
              value: {
                stepName: name,
                output: `Verified implementation after ${attemptNumber + 1} local attempt(s)`,
                durationMs: Date.now() - startedAt,
              },
            };
          }
          lastError = verificationResult.error;
          const fingerprint = onVerificationFailed(
            attemptNumber,
            "local",
            verificationResult.error,
          );
          if (fingerprint !== undefined && hasConverged(previousFingerprint, fingerprint)) {
            options.onProgress?.({
              kind: "convergence",
              phase: options.phaseNumber ?? 0,
              attempt: attemptNumber,
              fingerprint,
            });
            localAttemptsRun = attemptNumber + 1;
            break;
          }
          previousFingerprint = fingerprint;
        } else if (isNonRetryableLogicError(implementResult.error)) {
          // Logic (deterministic) failures are not retry-eligible: fail fast
          // rather than burning the local retry budget on an error that will
          // reproduce identically.
          return {
            ok: false,
            error: new Error(
              `Verified implement step "${name}" failed fast on a non-retryable logic error: ${implementResult.error.message}`,
            ),
          };
        } else {
          // The model returned prose instead of patches, or a SEARCH anchor
          // did not match the current file contents. This is retryable, not
          // fatal: feed the error back on the next attempt (with refreshed
          // file contents) instead of aborting the whole feature. Without
          // this, a single chatty or malformed response would kill an
          // otherwise-recoverable unattended run.
          //
          // If a PRIOR attempt in this run already wrote a successful
          // implementation (implementation !== ""), re-verify the CURRENT
          // (unchanged) tree before giving up: the model may be correctly
          // reporting that no further code changes are needed (e.g.
          // "already implemented"), in which case that prior write already
          // left the tree in a passing state and verification simply
          // hadn't been re-run since (it only runs after a successful
          // implement). Guarded on a prior successful write specifically
          // so this can never fire on a cold, never-implemented tree --
          // otherwise a baseline that happens to already pass its own
          // toolchain (e.g. existing tests unrelated to the new feature)
          // could cause a false "verified" result with nothing implemented.
          if (implementation !== "") {
            const recheck = await verifyOrFail();
            if (!recheck.ok && recheck.error instanceof MappedToolchainUnavailableError) {
              return recheck;
            }
            if (recheck.ok) {
              return {
                ok: true,
                value: {
                  stepName: name,
                  output: `Verified implementation after ${attemptNumber + 1} local attempt(s) (model reported no further changes needed; re-verified current state)`,
                  durationMs: Date.now() - startedAt,
                },
              };
            }
          }
          // Deterministic dead-end: an R2 scope-violation is deterministic for
          // identical model output. Two consecutive identical messages mean the
          // plan conflicts with the guard; stop instead of burning retries.
          if (
            implementResult.error.name === "PatchApplyError" &&
            implementResult.error.message.includes("non-ASCII") &&
            previousImplementError === implementResult.error.message
          ) {
            return phaseHardFail(
              options.phaseNumber ?? 0,
              PHASE_FAILURE_REASONS.planGuardConflict,
              implementResult.error.message,
            );
          }
          // Deterministic dead-end: a prose-only reply AFTER a red verification
          // means the model has no in-scope edit left. Stop immediately and
          // report the first failure plus whether each failing file lies inside
          // the files this phase's steps name.
          if (
            implementResult.error.name === "PatchProseReplyError" &&
            lastVerificationFailure !== undefined
          ) {
            const failure = lastVerificationFailure.message;
            const summary = summarizeGateFailure(failure, failure);
            const declared = options.steps?.map((step) => step.body).join("\n\n") ?? "";
            const failingPaths = [
              ...new Set(
                [...failure.matchAll(/[\w./-]+\.(?:rs|ts|tsx|js|py|hs|jl|cpp|hpp|c|h)\b/g)].map(
                  (match) => match[0],
                ),
              ),
            ].slice(0, 10);
            const scopeReport = failingPaths
              .map((path) => `${path}: ${declared.includes(path) ? "in phase" : "OUTSIDE phase"}`)
              .join("\n");
            return phaseHardFail(
              options.phaseNumber ?? 0,
              PHASE_FAILURE_REASONS.proseAfterRed,
              `${summary}\n${scopeReport}`,
            );
          }
          previousImplementError = implementResult.error.message;
          lastError = implementResult.error;
          previousFingerprint = undefined;
        }

        // Refresh current file contents on each retry for accurate SEARCH anchor matching
        const currentFileContents = readCurrentFileContents(
          options.workspace,
          options.languageConfig,
          originalInstruction,
        );
        prompt = buildVerificationFailurePrompt(
          phaseSteps === undefined ? originalInstruction : formatPhaseInstruction(phaseSteps),
          implementation,
          lastError.message,
          currentFileContents,
          options.assertionLines,
        );
      }

      for (
        let escalationAttempt = 0;
        escalationAttempt < maxEscalationRetries;
        escalationAttempt++
      ) {
        // Refresh current file contents before escalation attempt
        const currentFileContents = readCurrentFileContents(
          options.workspace,
          options.languageConfig,
          originalInstruction,
        );
        const errorMessage = lastError?.message ?? "Verification failed without diagnostics";

        let fixResult: Result<string>;

        if (phaseSteps !== undefined && stepCursor < phaseSteps.length) {
          // Local retries were exhausted while a specific step still hadn't
          // been successfully applied. Escalate on ONLY that remaining step
          // (same reasoning as the local loop above), rather than re-sending
          // already-applied steps.
          const phaseResult = await implementPhaseSteps(
            ctx,
            options,
            phaseSteps,
            stepCursor,
            (step) =>
              buildImplementationPrompt(
                options.languageConfig,
                buildVerificationFailurePrompt(
                  formatPhaseInstruction([step]),
                  "",
                  errorMessage,
                  currentFileContents,
                  options.assertionLines,
                ),
              ),
            { kind: "escalation", index: escalationAttempt + 1, max: maxEscalationRetries },
            "fix",
          );
          if (phaseResult.ok) {
            stepCursor = phaseSteps.length;
            fixResult = phaseResult;
          } else {
            stepCursor = phaseResult.failedAtIndex;
            fixResult = phaseResult;
          }
        } else {
          const fixPrompt = buildVerificationFailurePrompt(
            phaseSteps === undefined ? originalInstruction : formatPhaseInstruction(phaseSteps),
            implementation,
            errorMessage,
            currentFileContents,
            options.assertionLines,
          );
          options.onProgress?.({
            kind: "phase-attempt",
            phase: options.phaseNumber ?? 0,
            retry: "escalation",
            index: escalationAttempt + 1,
            max: maxEscalationRetries,
          });
          fixResult = await implementAndWrite(
            ctx,
            options,
            buildImplementationPrompt(options.languageConfig, fixPrompt),
            "fix",
          );
        }

        if (fixResult.ok) {
          implementation = fixResult.value;

          const verificationResult = await verifyOrFail();
          if (
            !verificationResult.ok &&
            verificationResult.error instanceof MappedToolchainUnavailableError
          ) {
            return verificationResult;
          }
          options.onProgress?.({
            kind: "attempt-result",
            phase: options.phaseNumber ?? 0,
            attempt: escalationAttempt + 1,
            retry: "escalation",
            ok: verificationResult.ok,
            ...(verificationResult.ok
              ? {}
              : { error: verificationResult.error.message.slice(0, 4000) }),
          });
          if (verificationResult.ok) {
            return {
              ok: true,
              value: {
                stepName: name,
                output: `Verified implementation after escalation attempt ${escalationAttempt + 1}`,
                durationMs: Date.now() - startedAt,
              },
            };
          }
          lastError = verificationResult.error;
          onVerificationFailed(escalationAttempt + 1, "escalation", verificationResult.error);
        } else if (isNonRetryableLogicError(fixResult.error)) {
          // Same fast-fail reasoning as the local retry loop above.
          return {
            ok: false,
            error: new Error(
              `Verified implement step "${name}" failed fast on a non-retryable logic error during escalation: ${fixResult.error.message}`,
            ),
          };
        } else {
          // Same reasoning as the local loop above: a parse/apply failure
          // during escalation is retryable, not fatal. Also, if a PRIOR
          // attempt already wrote a successful implementation, re-verify
          // the current (unchanged) state before giving up -- the model
          // may be correctly reporting that no further changes are needed.
          // Guarded on a prior successful write for the same reason as the
          // local loop: never let a cold, never-implemented tree pass by
          // coincidence of its own baseline already satisfying the
          // toolchain.
          if (implementation !== "") {
            const recheck = await verifyOrFail();
            if (!recheck.ok && recheck.error instanceof MappedToolchainUnavailableError) {
              return recheck;
            }
            if (recheck.ok) {
              return {
                ok: true,
                value: {
                  stepName: name,
                  output: `Verified implementation after escalation attempt ${escalationAttempt + 1} (model reported no further changes needed; re-verified current state)`,
                  durationMs: Date.now() - startedAt,
                },
              };
            }
          }
          lastError = fixResult.error;
        }
      }

      return {
        ok: false,
        error: new Error(
          `Verified implement step "${name}" failed after ${localAttemptsRun} local attempt(s) and ${maxEscalationRetries} escalation attempt(s): ${lastError?.message ?? "unknown error"}`,
        ),
      };
    },
  };
}
