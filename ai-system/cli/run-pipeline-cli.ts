import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { runPipeline } from "@ai-coding/pipeline";
import type { AIRequestEvent } from "@ai-coding/shared";
import { $ } from "bun";

import { devShellPalette } from "@ai-coding/pipeline";
import { buildGateOutput } from "../../src/gates/gate-output";
import { createLedgerWriter, progressEventToLedgerLine } from "../../src/ledger/ledger-writer";
import { mintRunId } from "../../src/run/run-id";
import { resolvePlanRef } from "../core/orchestrator/cerebrum-plan-source";
import { CANDIDATE_TOOLS } from "../core/pipeline/definitions/language-configs";
import {
  formatPredictedRunShape,
  predictRunShape,
  runShapeToLedgerPayload,
} from "../core/pipeline/dry-run-shape";
import {
  DevShellPaletteError,
  MappedToolchainUnavailableError,
  runFeature,
} from "../core/pipeline/feature-runner";
import { BaselineCheckError } from "../core/pipeline/phase-runner";
import { parsePlanFile } from "../core/pipeline/plan-parser";
import { planAfterResume, runPreflight } from "../core/pipeline/preflight";
import type { OnProgress } from "../core/pipeline/progress";
import { buildTheme, formatProgressEvent } from "../core/pipeline/progress";
import { detectResumeState } from "../core/pipeline/resume";
import { loadConfig } from "./load-config";
import { parseArgs } from "./parse-args";
import { reportParseOnly } from "./parse-only";
import { reportPreflight } from "./report-preflight";
import { selectPipeline } from "./select-pipeline";

const PREVIEW_MAX_CHARS = 200;

function isPlanCycle(name: string): boolean {
  return name === "plan-cycle";
}

function previewOutput(output: string): string {
  const trimmed = output.trim();
  if (trimmed.length <= PREVIEW_MAX_CHARS) return trimmed;
  return `${trimmed.slice(0, PREVIEW_MAX_CHARS)}…`;
}

function buildEvent(input: string): AIRequestEvent {
  return {
    id: `cli-${Date.now()}`,
    timestamp: Date.now(),
    source: "cli",
    modeHint: "agentic",
    action: "task",
    payload: { input: input || undefined },
  };
}

function buildSingleStepPlan(input: string): string {
  return [
    "# Feature: CLI input request",
    "",
    "## Phase 1: Implement request",
    "",
    "Commit message: feat: implement CLI request",
    "",
    "### Step 1: Implement request",
    "",
    input,
    "",
  ].join("\n");
}

/**
 * Get the current git branch name.
 *
 * @param workspace - The workspace directory
 * @returns The branch name, or undefined if unable to determine
 */
async function getCurrentBranch(workspace: string): Promise<string | undefined> {
  try {
    const result = await $`git rev-parse --abbrev-ref HEAD`.cwd(workspace).text();
    return result.trim();
  } catch {
    return undefined;
  }
}

/**
 * Check if the current branch is a protected branch (main, master, develop, etc.).
 *
 * @param branch - The branch name to check
 * @returns true if the branch is protected, false otherwise
 */
function isProtectedBranch(branch: string): boolean {
  const protectedBranches = ["main", "master", "develop", "development"];
  return protectedBranches.includes(branch.toLowerCase());
}

/**
 * Exit code contract for plan-cycle:
 *   - 0: all phases pass
 *   - 2: aborted-but-resumable failure (phase exhausted repair budget)
 *   - 3: input/environment errors (bad plan file, wrong branch, missing toolchain)
 */
const EXIT_CODES = {
  SUCCESS: 0,
  RESUMABLE_FAILURE: 2,
  ENVIRONMENT_ERROR: 3,
  DEGRADED: 4,
} as const;

/**
 * Build a diagnostic message and exit code for a failed `runFeature` result.
 *
 * INVARIANT: `message` is always non-null so pre-progress failures cannot be
 * swallowed. The `verbose` flag may enrich the message with additional
 * detail (e.g. stack trace) but MUST NOT gate whether a message is produced.
 *
 * @param error   - The error from a failed `runFeature` result.
 * @param verbose - Whether to enrich the message with additional detail.
 */
export function reportFeatureFailure(
  error: Error,
  verbose: boolean,
): { message: string; exitCode: number } {
  const isEnvironmentError =
    error instanceof DevShellPaletteError ||
    error instanceof BaselineCheckError ||
    error instanceof MappedToolchainUnavailableError;
  const exitCode = isEnvironmentError ? EXIT_CODES.ENVIRONMENT_ERROR : EXIT_CODES.RESUMABLE_FAILURE;

  const base = `Feature failed: ${error.message}`;
  const message = verbose && error.stack ? `${base}\n${error.stack}` : base;

  return { message, exitCode };
}

/* v8 ignore start */
async function main(): Promise<void> {
  const argsResult = parseArgs(process.argv.slice(2));
  if (!argsResult.ok) {
    console.error(`Error: ${argsResult.error.message}`);
    process.exit(EXIT_CODES.ENVIRONMENT_ERROR);
  }
  const {
    pipelineName,
    workspace,
    input,
    planPath,
    planRef,
    maxRetries,
    profileName,
    verbose,
    parseOnly,
    strict,
    dryRun,
  } = argsResult.value;

  if (argsResult.value.doctor) {
    const { runDoctorSandboxed } = await import("./doctor");
    const doctorResult = await runDoctorSandboxed();
    if (!doctorResult.ok) {
      for (const failure of doctorResult.failures) {
        console.error(`[fail] ${failure.specifier}: ${failure.message}`);
      }
      process.exit(EXIT_CODES.ENVIRONMENT_ERROR);
    }
    console.log("doctor: all checks passed");
    process.exit(EXIT_CODES.SUCCESS);
  }

  const configResult = await loadConfig(profileName, undefined, strict);
  if (!configResult.ok) {
    console.error(`Error: ${configResult.error.message}`);
    process.exit(EXIT_CODES.ENVIRONMENT_ERROR);
  }

  // Enforce isolated run branch for plan-cycle pipelines
  let currentBranchForDryRun: string | undefined;
  if (isPlanCycle(pipelineName)) {
    const currentBranch = await getCurrentBranch(workspace);
    if (currentBranch === undefined) {
      console.error("Error: unable to determine current git branch");
      process.exit(EXIT_CODES.ENVIRONMENT_ERROR);
    }
    currentBranchForDryRun = currentBranch;
    if (isProtectedBranch(currentBranch)) {
      console.error(
        `Error: plan-cycle must run on a dedicated feature branch, not "${currentBranch}"`,
      );
      process.exit(EXIT_CODES.ENVIRONMENT_ERROR);
    }
    // Guard: plan-cycle requires --plan, --plan-ref, or --input
    if (planPath === undefined && planRef === undefined && input === "") {
      console.error('Error: plan-cycle requires --plan <file>, --plan-ref <id>, or --input "..."');
      process.exit(EXIT_CODES.ENVIRONMENT_ERROR);
    }
  }

  if (
    isPlanCycle(pipelineName) &&
    (planPath !== undefined || planRef !== undefined || input !== "")
  ) {
    let planContent: string;
    if (planRef !== undefined) {
      const resolved = await resolvePlanRef(planRef, {
        cerebrumBin: process.env.CEREBRUM_BIN ?? "",
      });
      if (!resolved.ok) {
        console.error(`Error: ${resolved.error.message}`);
        process.exit(EXIT_CODES.ENVIRONMENT_ERROR);
      }
      planContent = resolved.value;
    } else if (planPath !== undefined) {
      planContent = readFileSync(planPath, "utf8");
    } else {
      planContent = buildSingleStepPlan(input);
    }

    if (parseOnly) {
      const parseResult = parsePlanFile(planContent);
      const { output, exitCode } = reportParseOnly(parseResult);
      console.log(output);
      process.exit(exitCode);
    }

    if (dryRun) {
      // --dry-run is a superset of --parse-only: validate the plan file,
      // then run ONLY read-only pre-flight blocks. Never dispatch to any
      // model and never mutate the working tree (no stash, no reset).
      const parseResult = parsePlanFile(planContent);
      const { output, exitCode } = reportParseOnly(parseResult);
      console.log(output);
      if (exitCode !== 0) {
        process.exit(EXIT_CODES.ENVIRONMENT_ERROR);
        return;
      }
      if (!parseResult.ok) return;

      console.log(`Current branch:  ${currentBranchForDryRun ?? "(unknown)"}`);
      console.log(
        `loadConfig:      ok (profile "${configResult.value.profile?.name ?? profileName}")`,
      );

      const paletteResult = await devShellPalette(workspace, CANDIDATE_TOOLS);
      if (!paletteResult.ok) {
        console.error(
          `Error: unable to detect the workspace's devShell toolchain palette: ${paletteResult.error.message}`,
        );
        process.exit(EXIT_CODES.ENVIRONMENT_ERROR);
      }
      console.log(`devShell palette: ${Array.from(paletteResult.value).join(", ") || "(none)"}`);

      const resumeState = await detectResumeState(workspace);
      console.log(
        resumeState.needsResume
          ? `Resume:          would resume after phase ${resumeState.lastPhaseNumber}`
          : "Resume:          fresh run (no resume detected)",
      );

      const predictedShape = predictRunShape(parseResult.value, paletteResult.value);
      console.log(formatPredictedRunShape(predictedShape));

      const dryRunPreflight = runPreflight({
        plan: planAfterResume(parseResult.value, resumeState.lastPhaseNumber),
        planText: planContent,
        fileExists: (p) => existsSync(resolve(workspace, p)),
        readFile: (p) => {
          try {
            return readFileSync(resolve(workspace, p), "utf8");
          } catch {
            return undefined;
          }
        },
      });
      const dryRunReport = reportPreflight(dryRunPreflight, strict === true);
      for (const line of dryRunReport.lines) {
        console.log(line);
      }
      if (dryRunReport.abort) {
        process.exit(EXIT_CODES.ENVIRONMENT_ERROR);
        return;
      }

      const shapeRunId = mintRunId();
      const shapeLedgerResult = createLedgerWriter(shapeRunId);
      if (shapeLedgerResult.ok) {
        shapeLedgerResult.value.write({
          schema_version: 1,
          runId: shapeRunId,
          ts: new Date().toISOString(),
          kind: "run-shape",
          payload: runShapeToLedgerPayload(predictedShape),
        });
      }

      console.log("Dry run complete. No model dispatch and no working-tree mutation occurred.");
      process.exit(EXIT_CODES.SUCCESS);
    }

    const collectedEvents: import("../core/pipeline/progress").ProgressEvent[] = [];

    const runId = mintRunId();
    const ledgerResult = createLedgerWriter(runId);
    const ledger = ledgerResult.ok ? ledgerResult.value : undefined;

    // Emit the stable stdout locator line — parsed by choragos to correlate
    // this run's ledger file. Printed unconditionally, before the first event.
    if (ledger) {
      console.log(`CHORAGOS-LEDGER runId=${runId} path=${ledger.path}`);
    }

    // Events are always constructed and collected (unconditionally).
    // The ledger writer subscribes here; verbose is a separate formatter view.
    const onProgress: OnProgress = (event) => {
      collectedEvents.push(event);
      ledger?.write(progressEventToLedgerLine(event, runId));
      if (verbose) {
        const useColor =
          !process.env.NO_COLOR &&
          (process.env.FORCE_COLOR === "1" || process.stderr.isTTY === true);
        const theme = buildTheme(useColor);
        console.error(formatProgressEvent(event, theme));
      }
    };

    // Persist real gate stdout/stderr/exitCode to the ledger for every
    // verification gate, correlated by runId and phase — closes the
    // observability gap where a false-green on a real toolchain gate (e.g.
    // a cross-crate Rust compile break) could not be forensically diagnosed
    // after the fact, since only synthetic unit-test fixtures previously
    // exercised the gate-output ledger writer. phase is threaded in
    // per-phase by runPhase (which knows phase.number); this closure only
    // needs to close over ledger/runId.
    const onGateOutput = (
      name: string,
      stdout: string,
      stderr: string,
      exitCode: number,
      durationMs: number,
      phase?: number,
    ): void => {
      const go = buildGateOutput(name, stdout, stderr, exitCode, durationMs);
      ledger?.writeGateOutput(go, runId, phase);
    };

    const preflightParse = parsePlanFile(planContent);
    if (preflightParse.ok) {
      // Validate only the phases this run will execute: on resume, phases that
      // are already committed must not fail preflight against today's tree.
      const preflightResume = await detectResumeState(workspace);
      const preflightReport = runPreflight({
        plan: planAfterResume(preflightParse.value, preflightResume.lastPhaseNumber),
        planText: planContent,
        fileExists: (p) => existsSync(resolve(workspace, p)),
        readFile: (p) => {
          try {
            return readFileSync(resolve(workspace, p), "utf8");
          } catch {
            return undefined;
          }
        },
      });
      const rendered = reportPreflight(preflightReport, strict === true);
      onProgress({
        kind: "preflight",
        errors: rendered.errorCount,
        warnings: rendered.warnCount,
        violations: preflightReport.violations.map((v) => `${v.rule}: ${v.message}`),
      });
      for (const line of rendered.lines) {
        console.error(line);
      }
      if (rendered.abort) {
        process.exit(EXIT_CODES.ENVIRONMENT_ERROR);
        return;
      }
    }

    const outcome = await runFeature(planContent, {
      config: { ...configResult.value, runId },
      workspace,
      planPath,
      runId,
      retryConfig: { maxLocalRetries: maxRetries },
      onProgress,
      onGateOutput,
    });

    if (!outcome.ok) {
      const { message, exitCode } = reportFeatureFailure(outcome.error, verbose);
      console.error(message);
      process.exit(exitCode);
      return;
    }

    console.log(`Running feature: ${outcome.value.feature}`);
    console.log(`Workspace:       ${workspace}`);
    for (const phase of outcome.value.phases) {
      console.log(`[ok] Phase ${phase.phaseNumber}: ${phase.commitMessage}`);
    }

    const degradations = outcome.value.degradations;
    if (degradations.length > 0) {
      // Emit a degraded-exit ledger line before printing and exiting
      ledger?.write({
        schema_version: 1,
        runId,
        ts: new Date().toISOString(),
        kind: "degraded-exit",
        payload: { degradations: [...degradations] },
      });
      for (const warn of degradations) {
        console.warn(`WARN: ${warn}`);
      }
      process.exit(EXIT_CODES.DEGRADED);
    }
    process.exit(EXIT_CODES.SUCCESS);
  }

  const pipelineResult = await selectPipeline(pipelineName, configResult.value, workspace);
  if (!pipelineResult.ok) {
    console.error(`Error: ${pipelineResult.error.message}`);
    process.exit(EXIT_CODES.ENVIRONMENT_ERROR);
  }

  const event = buildEvent(input);

  console.log(`Running pipeline: ${pipelineName}`);
  console.log(`Workspace:        ${workspace}`);
  if (input) console.log(`Input:            ${input}`);
  console.log("");

  const outcome = await runPipeline(pipelineResult.value, event);

  if (!outcome.ok) {
    console.error(`Pipeline failed: ${outcome.error.message}`);
    process.exit(EXIT_CODES.RESUMABLE_FAILURE);
  }

  for (const step of outcome.value.steps) {
    const duration = `${step.durationMs}ms`;
    const preview = previewOutput(step.output);
    console.log(`[ok] ${step.stepName.padEnd(20)} ${duration.padStart(8)}  ${preview}`);
  }

  console.log("");
  console.log(`Done in ${outcome.value.totalDurationMs}ms.`);
  process.exit(EXIT_CODES.SUCCESS);
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Unexpected error: ${message}`);
    process.exit(EXIT_CODES.ENVIRONMENT_ERROR);
  });
}
/* v8 ignore stop */
