# AI Coding OS - Agent Instructions

## Project Overview

TypeScript monorepo for an AI coding OS that routes requests to LLM models via
named **model profiles** and runs multi-step agent pipelines. Uses **Bun** as
runtime and package manager. LLM calls route through one of five providers
depending on the active profile: **GitHub Copilot** (`copilot/claude-sonnet-5`
for `copilot-default`, whose `fixer` role escalates to `copilot/claude-sonnet-5.5`;
`copilot/claude-sonnet-5` for `hybrid`, whose `fixer` also escalates to
`copilot/claude-sonnet-5.5`), local **Ollama**
(`gemma4:26b`, via `local`), native
**Anthropic** (`claude-sonnet-5`, via `anthropic-sonnet`), **Claude on
Amazon Bedrock** (via `bedrock-sonnet`, invoked through an application
inference profile ARN using the AWS SDK credential chain), or **OpenCode
Zen** (via `opencode-free`, an OpenAI-compatible chat/completions endpoint
resolved from the `OPENCODE_ZEN_MODEL` env var). The `hybrid`
profile mixes Copilot and Ollama per role.

### Directory Structure

```
ai-coding/
  packages/
    embeddings/            - Shared embedding abstraction (@ai-coding/embeddings)
                             Embedder, EmbeddingResult, OllamaEmbedder, isOllamaReachable
    pipeline/              - Generic pipeline infrastructure (@ai-coding/pipeline)
                             runPipeline, PipelineStep, ShellStep, NixShellStep, CoverageGateStep
    skills/                - Skill retrieval system (@ai-coding/skills)
                             resolveSkill, mergeSkills, FileBackend, VectorBackend, LanceStore, chunkSkill
    codebase/              - Codebase RAG indexer (@ai-coding/codebase)
                             CodebaseBackend, indexCodebase, CodebaseStore, ParserPool, chunkFile,
                             resolveTreeSitterWasm, TreeSitterRuntimeError (core runtime wasm
                             resolved via module resolution; layout-independent)
  ai-system/
    config/
      model-profiles.ts    - ModelRole, ModelProfile, copilot-default, hybrid, anthropic-sonnet, bedrock-sonnet, and opencode-free profiles
      pipeline-registry.ts - Single source of truth for pipeline metadata
    core/
      model-router/        - action → ModelRole; role + profile → model ID
      mode-router/         - source → AIMode ("editor" | "agentic")
      orchestrator/        - Single LLM call lifecycle; CopilotDispatcher (sends the durable GITHUB_COPILOT_TOKEN OAuth token DIRECTLY as the chat Bearer credential — NO copilot_internal/v2/token exchange, which is WAF-blocked for opencode-minted tokens — with an honest User-Agent and X-GitHub-Api-Version: 2026-06-01 mirroring opencode), OllamaDispatcher, AnthropicDispatcher, OpenCodeZenDispatcher; orchestratePatch() (structured-patch facade, see below); patch-contract.ts, patch-capability.ts
      pipeline/
        steps/             - OrchestratorStep, SkillResolverStep, VerifiedImplementStep, structured-implement.ts (tryStructuredPhase: whole-phase structured patch attempt with transactional apply/rollback, tried ahead of the aider-text retry loop); prompt-context.ts (bounded referenced-first retry context), output-budget.ts (implement/fix output-token resolver), edit-scope-guard.ts (conservative apply-time pre-pass guard: elision placeholders, substituted non-ASCII lines, truncation-marker echo; AI_CODING_EDIT_SCOPE_GUARD=off opt-out); verification-failure.ts (classifyVerificationFailure: gate/exit/timeout classification), progress-score.ts (scoreFailure/compareProgress first-failing-gate ranking), convergence.ts (fingerprintFailure/hasConverged consecutive-failure detection), best-so-far.ts (recordAttempt/revertToBest keep-and-revert to the best non-regressed tree)
        definitions/       - dev-cycle language configs (interactive), PLAN_CONFIG_FACTORIES
                             toolchain registry for plan-cycle (rust, typescript, python, cpp,
                             haskell, julia, nix, shell), scaffold-*; Rust gates run
                             workspace-wide and honour the optional AI_CODING_RUST_GATE_WRAPPER
                             argv prefix (rustGateCommand)
        routing/           - route.ts: auto-routes each touched file to a toolchain based on the
                             workspace's devShell palette; unmatched/unavailable files are edit-only;
                             rust-gate-coverage.ts: flags touched .rs files outside every cargo
                             workspace member (fail-open gate-coverage-warning)
        progress.ts        - ProgressEvent model + pure formatProgressEvent (--verbose feed)
        git-clean-args.ts  - buildGitCleanArgs: constructs the git-clean argv, always excluding
                             plans/ and optionally an explicit --plan path; single source of
                             truth for the plan-file exclusion contract used by restoreWorkingTree
    cli/
      parse-args.ts        - CLI args (--profile, --input, --plan, --verbose/-v flags)
      load-config.ts       - Builds OrchestratorConfig with selected profile
      select-pipeline.ts   - Instantiates pipeline by name
    shared/
      event-types.ts       - Shared type definitions (AIRequestEvent, AIAction, etc.); also the
                             HARD RULE zero-import root of the dependency graph (@ai-coding/shared
                             alias target) — hosts PatchOp, PATCH_TOOL_NAME, PATCH_OPS_JSON_SCHEMA,
                             and the optional ModelDispatcher.dispatchPatch? channel. This file must
                             NEVER import from patch-contract.ts or parse-patch.ts (would create a
                             cycle); patch-contract.ts depends on both, never the reverse.
  opencode/
    mappings/              - OpenCode provider/model configs (symlinked by Home Manager)
  docs/                    - Project documentation
  scripts/
    probe-copilot-toolcalls.ts - One-shot diagnostic (v8-ignore excluded from coverage) probing
                             whether a backend's proxy honors forced tool_calls for the structured
                             patch schema. See docs/adr/ for probe results per backend.
```

---

## Build Commands

All commands run from the repository root (`ai-coding/`).

```bash
# Install dependencies
bun install

# Type-check (no emit)
bun run typecheck           # runs: bunx tsc --noEmit

# Build
bun run build

# Lint (Biome)
bun run lint                # runs: bunx biome check .
bun run lint:fix            # runs: bunx biome check --write .

# Format (Biome)
bun run format              # runs: bunx biome format .
bun run format:fix          # runs: bunx biome format --write .

# Lint + format in one pass
bunx biome check --write .
```

### Testing

```bash
# Run all tests
bun test

# Run a single test file (path relative to repo root)
bun test ai-system/core/model-router/select-model.test.ts

# Run tests matching a name pattern
bun test --grep "selectModel"

# Run with coverage
bun test --coverage

# Watch mode
bun test --watch
```

Target **90% code coverage**. Exclude untestable code with:

```typescript
/* v8 ignore start */
// ... untestable code (e.g., UI callbacks, network startup paths) ...
/* v8 ignore stop */
```

`bunfig.toml` preloads `test/setup/sandbox-home.ts` for every `bun test` run.
The preload redirects `HOME` to a temporary directory before test modules load,
so tests must never write ledger or forensic-snapshot files into the real
`~/.local/share/ai-coding`. Individual tests may temporarily override and
restore `process.env.HOME` in `beforeEach`/`afterEach` when they need to assert
the exact snapshot location.

---

## Agent Workflow Rules

1. **Always work on a feature branch** created from `main` — never commit
   directly to `main`. Branch names: `feat/...`, `fix/...`, `refactor/...`, etc.
2. **Before opening a PR**, run in order:
   - `bun run typecheck`
   - `bunx biome check --write .`
   - `bun test --coverage`
3. All three must pass with no errors and coverage must be ≥ 90%.
4. **Never leave `TODO` comments** — either implement the thing or open a
   tracked issue.
5. **Never leave commented-out code** in the codebase.
6. **Keep the Home Manager repo in sync** — when modifying agents, skills, or
   commands, update the source in `~/Projects/home-manager/opencode/` and run
   `home-manager switch --flake ~/Projects/home-manager#<machine>`.
7. **Update documentation with every change** — when adding, modifying, or
   removing any feature, agent, pipeline, skill, or configuration in this
   repository, update the corresponding documentation in the same commit:
   - `docs/agent-reference.md` — for agent changes (tables, descriptions, workflows,
      file listings)
   - `docs/architecture.md` — for structural or pipeline changes (includes working-tree
     restore behavior and the plan-file exclusion contract: `plans/` and the active
     `--plan` path are excluded from `git clean` during a phase abort)
   - `docs/ai-coding-os-setup.md` — for setup-facing changes (agent tables,
     daily workflow steps)
   - `README.md` — for user-facing pipeline or configuration changes
   - `AGENTS.md` — for changes to conventions, rules, or directory structure

   Documentation must never lag behind the code. A PR that adds a feature
   without updating docs is incomplete and must not be merged.

   The canonical reference for each area:

   | Area | Doc file |
   |------|----------|
   | Agents (tables, descriptions, workflows) | `docs/agent-reference.md` |
   | Architecture or pipeline structure | `docs/architecture.md` |
   | Setup / daily workflow | `docs/ai-coding-os-setup.md` |
   | Codebase indexer | `docs/codebase-indexer.md` |
   | User-facing pipelines / configuration | `README.md` |
   | Conventions, rules, directory structure | `AGENTS.md` |

---

## OpenCode Permissions

Defaults in `opencode.json`: `edit: ask`, `write: ask`, `bash: deny` (except read-only git).
Named agents override via frontmatter `permission` block. See `docs/agent-reference.md → Permission Model`.

## Code Style & Testing

Conventions for TypeScript formatting (Biome), naming, imports, type rules,
error handling, and test structure are in the `typescript` skill — loaded
automatically via `skill-retrieval` for any workspace with a `package.json`.

---

## Git Workflow

Feature branches from `main` (`feat/…`, `fix/…`). [Conventional Commits](https://www.conventionalcommits.org/): `feat:`, `fix:`, `refactor:`, `test:`, `docs:`, `chore:`. Imperative mood, atomic commits.

---

## Doctor Subcommand and Sandbox Mode

### `doctor --sandboxed`

```bash
bun run pipeline doctor
bun run pipeline doctor --sandboxed
```

The `doctor` subcommand dynamically imports every entrypoint module and reports any that fail to
load. It does not require a workspace argument, does not invoke any dispatcher, and does not
require network access or valid API tokens.

- **`--sandboxed`** runs pipeline steps inside a sandboxed environment (restricted `nix develop`
  shell with network access disabled). Individual steps opt in to sandbox enforcement; steps that
  do not support sandboxing are unaffected. When passed to `doctor`, it signals that the health
  check should validate sandbox-compatible entrypoints.
- **`--parse-only`** parses the plan file and prints a structured summary, then exits without
  running any pipeline step. Exit code 0 on a valid plan, non-zero on a parse error.
- **`--dry-run`** is a superset of `--parse-only`: it also runs a read-only preflight report over
  the parsed plan (missing `Assert:` paths, delimiter-wrapped commit messages, elided anchors,
  steps naming no file), simulates OLD/NEW edit pairs in memory for unresolved or ambiguous
  anchors, checks them against the edit-scope guard, and lints fragile or unsourced `Assert:`
  needles. These new checks have WARN severity. It predicts the run shape without any model
  dispatch or working-tree mutation. Any preflight error exits 3; `--strict` promotes warnings to
  errors. Commit messages wrapped in matching backticks/quotes are normalized during parsing so
  they never leak into git history. Preflight also reports `assert-near-miss` (ERROR: a
  known-verb Assert directive that is indented, bulleted or backticked, or a bulleted bare verb
  form, outside fenced blocks, which the parser would silently ignore), `assert-normalized`
  (WARN: an Assert path or needle had a wrapping pair stripped) and `verbatim-prohibition`
  (WARN: step prose such as verbatim or do-not-modify wording, which is not enforced and blocks
  repair; use Assert lines for invariants).

Use `doctor` to verify the installation is intact after `home-manager switch` or a dependency
update. Exit code 0 when all checks pass, exit code 3 when any check fails.

### `assertGrammarVersion` Grammar Forward-Compat Policy

The `assertGrammarVersion` constant (exported from
`ai-system/core/pipeline/phase-assertions.ts`) is a positive integer representing the current
`Assert:` directive grammar version. The forward-compat policy is:

> **Anything grammar version N accepts, grammar version N+1 also accepts.**

This guarantees that plan files authored against an older grammar version continue to parse and
execute correctly after a grammar bump. The policy is enforced by the
`assert-grammar-version.test.ts` fixture suite, which re-validates every `Assert:` line in all
legacy fixture files under the current `assertGrammarVersion`. When adding a new assertion verb
or grammar feature, increment `assertGrammarVersion` and add a corresponding fixture file — never
remove or tighten an existing verb's parse rules.

Supported assertion verbs (all backward-compatible):

```
Assert: contains <path> :: <needle>
Assert: not-contains <path> :: <needle>
Assert: not-contains-outside-tests <path> :: <needle>
Assert: exists <path>
Assert: not-exists <path>
Assert: matches <path> :: <regex>
Assert: toml-keys <path> :: <dotted.table> :: key1,key2,key3
Assert: test <path>
```

`contains` is whitespace-tolerant (whitespace runs are collapsed on both sides) and reports the
closest line on failure; `not-contains` stays an exact substring check.
`not-contains-outside-tests` checks only the text before the first line whose trimmed content
starts with `#[cfg(test)]` (the whole file if none) and is intended for Rust files with in-file
test modules. `assertGrammarVersion` is 5.

`parseAssertion` strips ONE enclosing pair of backticks or matching quotes from an Assert path
and, only when the path was wrapped, from the text after the first ` :: `. This never rejects a
spec that grammar version 5 accepted, so the version is unchanged and no new fixture is needed.

## Strict Mode, Degraded Exit Code, and `test` Assertion

### `--strict` flag
Pass `--strict` (or set `strict: true` in `loadConfig`) to treat structured-patch
decline reasons `dispatch-error` and `conversion-failed` as hard failures instead of
falling back to the aider-text loop. Useful in CI to surface wiring problems early.

### `DEGRADED` exit code (4)
When a plan-cycle run completes but accumulated non-fatal degradations (e.g.
structured-patch fell back to the text loop), the CLI exits with code **4**
rather than 0. All phases committed successfully; the degradation list is
printed to stdout as `WARN:` lines.

Hand-completing a failed phase is a legitimate, documented recovery workflow, but commits made that way are not gate-verified even when they carry a `Phase:` trailer — resume therefore reports them rather than silently trusting them as having `verified provenance`.

### `Assert: test <path>` assertion verb
A phase directive that runs a single test file and fails the phase if the test
does not pass:
```
Assert: test <relative-or-absolute-path-to-test-file>
```
The file is executed with `bun test <path>` inside a `NixShellStep` (respecting
the workspace's devShell). A missing file, a syntax error, or any failing test
assertion causes the phase to fail before commit. Useful for encoding a
machine-checked "this specific test must be green" invariant alongside the
other structural assertion verbs. A test file that executes zero tests — because it is empty, or contains only skipped or todo tests — is ALSO a failure: the verb requires at least one executed (pass or fail) test, so a truncated or stubbed-out test file can no longer commit green.

### `Mode: verify-only` phase directive
Declare `Mode: verify-only` within a phase to run only that phase's `Assert:` lines.

- A verify-only phase must declare at least one `Assert:` line.
- It skips the implement/verify step and the net-change gate, and commits nothing.
- It stamps no `Phase: N` trailer, making it transparent to resume; this is safe because
  verify-only phases are idempotent by construction.

## Models and Routing

See `docs/architecture.md` for the action → role → model routing table.
