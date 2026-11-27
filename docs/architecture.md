# Architecture

## Overview

The AI Coding OS is a multi-layer system that routes coding requests to the
most appropriate LLM model. At the top is a **pipeline layer** that coordinates
multi-step agent workflows. Below that is the **AI layer** which handles a
single LLM call lifecycle. Both layers delegate to **dispatchers** that talk to
the actual model backends.

---

## Retry prompt context and output budget

`createVerifiedImplementStep` builds every verification-failure retry prompt
from a **bounded file context** (`steps/prompt-context.ts`): the union of
touched and instruction-referenced regular files inside the workspace, ordered
**referenced-first** and capped by a total and per-file character budget.
Generated/lock artifacts (lockfiles, anything under `node_modules/`) are
excluded from the touched set unless the instruction names them explicitly. The
implement/fix output-token budget is resolved by `resolveMaxOutputTokens`
(`steps/output-budget.ts`) and defaults to 16,384, overridable via the
`AI_CODING_MAX_OUTPUT_TOKENS` environment variable. On the structured-red
fallback the prompt carries the real `git diff HEAD` working-tree diff instead
of a placeholder, and every prompt lists the phase's rendered `Assert:`
directives.

The retry and baseline prompts are bounded as well. `buildBaselineContext`
de-duplicates files reached through overlapping `sourceRoots` (for example the
Rust plan config's `["src", "crates", "."]`), caps each file at
`DEFAULT_PER_FILE_CHAR_CAP`, stops adding files once the total budget is spent
(`DEFAULT_CONTEXT_CHAR_BUDGET`, overridable via
`AI_CODING_CONTEXT_CHAR_BUDGET`, resolved by `resolveContextCharBudget`), and
caps the `git diff`. `buildVerificationFailurePrompt` caps the previously
written code at 40,000 characters and the error output at 16,000 characters
(`capErrorOutput`: head plus a 4,000-character tail; a first-failure block
that lies past the head is re-prepended). Every cut carries the non-comment
`truncationMarker` text. Its rules are listed in precedence
order: gate output first, then test expectations as the specification (an
expected value may change only when the instruction contains the word
hand-traced for it), then the listed Assert lines, then minimal edits, then
byte-for-byte preservation of unrelated lines.

---

## Component Layering

```mermaid
graph TD
    subgraph Definitions["Pipeline Definitions (ai-system/core/pipeline/definitions/)"]
        Dev["createDevCyclePipeline\nparameterized by language config"]
        Lang["TYPESCRIPT_CONFIG · RUST_CONFIG · CPP_CONFIG\n(dev-cycle, interactive)"]
        PlanFactories["PLAN_CONFIG_FACTORIES\n9 languages: rust · typescript · python · cpp · docs\nhaskell · julia · nix · shell\n(plan-cycle, unattended)"]
        Doc["doc-cycle sketch"]
    end

    subgraph PipelineSteps["Pipeline Steps (ai-system/core/pipeline/steps/)"]
        OrcStep["createOrchestratorStep"]
        SkillStep["createSkillResolverStep"]
        VerifyStep["createVerifiedImplementStep"]
    end

    subgraph SkillsPkg["@ai-coding/skills (packages/skills/)"]
        ResolveSkill["resolveSkill()"]
        MergeSkills["mergeSkills()"]
        FileBack["FileBackend"]
    end

    subgraph PipelinePkg["@ai-coding/pipeline (packages/pipeline/)"]
        Runner["runPipeline()"]
        ShellStep["createShellStep"]
        NixStep["createNixShellStep"]
        CoverageGate["createCoverageGateStep"]
    end

    subgraph AILayer["AI Layer (ai-system/core/)"]
        Orchestrator["orchestrate()"]
        ModeRouter["resolveMode()"]
        ModelRouter["selectModel()"]
    end

    subgraph Dispatchers["Dispatchers (ai-system/core/orchestrator/)"]
        Ollama["OllamaDispatcher\nlocalhost:11434"]
    end

    Dev --> Lang
    Dev --> Runner
    Doc --> Runner
    PlanFactories --> Runner

    Runner --> OrcStep
    Runner --> SkillStep
    Runner --> VerifyStep
    Runner --> ShellStep
    Runner --> NixStep
    Runner --> CoverageGate

    SkillStep --> ResolveSkill
    ResolveSkill --> FileBack

    OrcStep --> Orchestrator
    VerifyStep --> Orchestrator
    Orchestrator --> ModeRouter
    Orchestrator --> ModelRouter
    Orchestrator --> Ollama

    style SkillsPkg fill:#2d6a4f,color:#fff
    style SkillStep fill:#457b9d,color:#fff
```

---

## Package Dependency Graph

The `@ai-coding/pipeline` package has **zero dependency** on `@ai-coding/shared`
or any AI-specific types. It is a pure TypeScript library for sequencing steps
and threading context. The AI-specific coupling only appears in `ai-system/`,
which imports from both packages.

```mermaid
graph LR
    Shared["@ai-coding/shared\nAIRequestEvent · AIAction\nModelDispatcher · Result"]
    Embeddings["@ai-coding/embeddings\nEmbedder · EmbeddingResult\nOllamaEmbedder · isOllamaReachable"]
    Skills["@ai-coding/skills\nresolveSkill · mergeSkills\nFileBackend · VectorBackend\ncreateBestBackend · LanceStore\nchunkSkill"]
    Codebase["@ai-coding/codebase\nCodebaseBackend · indexCodebase\nCodebaseStore · ParserPool\nchunkFile · discoverFiles"]
    Pipeline["@ai-coding/pipeline\nrunPipeline · PipelineStep\nShellStep · NixShellStep\nCoverageGateStep"]
    AISystem["ai-system/core/pipeline\nOrchestratorStep · SkillResolverStep · VerifiedImplementStep\nplan-cycle (auto-routed toolchains) · scaffold-rust · scaffold-cpp"]

    AISystem --> Pipeline
    AISystem --> Shared
    AISystem --> Skills
    Skills --> Shared
    Skills --> Embeddings
    Codebase --> Embeddings
    Pipeline -.->|"no dependency"| Shared
    Pipeline -.->|"no dependency"| Skills

    style Pipeline fill:#2d6a4f,color:#fff
    style Shared fill:#1d3557,color:#fff
    style Skills fill:#2d6a4f,color:#fff
    style Embeddings fill:#2d6a4f,color:#fff
    style Codebase fill:#457b9d,color:#fff
    style AISystem fill:#457b9d,color:#fff
```

---

## Full Request Flow

This sequence shows how a pipeline run flows from the caller all the way to a
model backend and back, for a pipeline that contains an `OrchestratorStep`
followed by a `NixShellStep`.

```mermaid
sequenceDiagram
    participant Caller
    participant Runner as runPipeline()
    participant OrcStep as OrchestratorStep
    participant Orch as orchestrate()
    participant Mode as resolveMode()
    participant Model as selectModel()
    participant Disp as Dispatcher (OllamaDispatcher)
    participant Nix as NixShellStep
    participant Shell as Bun.spawn

    Caller->>Runner: runPipeline(steps, event)

    Note over Runner: Validate: non-empty, no duplicate names

    Runner->>OrcStep: step.execute(ctx)
    OrcStep->>Orch: orchestrate(modifiedEvent, config)
    Orch->>Mode: resolveMode(source)
    Mode-->>Orch: AIMode ("agentic" | "editor")
    Orch->>Model: selectModel(event, mode)
    Model-->>Orch: model string (e.g. "claude-sonnet")
    Orch->>Disp: dispatch({ model, prompt, context })
    Disp-->>Orch: Result<string>
    Orch-->>OrcStep: Result<AIResponse>
    OrcStep-->>Runner: Result<StepResult>

    Runner->>Runner: store in ctx.results["step-name"]

    Runner->>Nix: step.execute(ctx)
    Nix->>Nix: check for flake.nix in cwd
    alt flake.nix present
        Nix->>Shell: Bun.spawn(["nix","develop","--command",...cmd])
    else no flake.nix
        Nix->>Shell: Bun.spawn(cmd)
    end
    Shell-->>Nix: stdout, stderr, exit code
    Nix-->>Runner: Result<StepResult>

    Runner-->>Caller: Result<PipelineOutcome>
```

---

## Directory Structure

```
ai-coding/
  packages/
    embeddings/                     Shared embedding abstraction (@ai-coding/embeddings)
      src/
        embedder-types.ts            Embedder, EmbeddingResult interfaces
        ollama-embedder.ts           OllamaEmbedder — POST /api/embed (nomic-embed-text)
        index.ts                     Barrel export
    pipeline/                       Generic pipeline infrastructure
      src/
        pipeline-types.ts            PipelineStep<T>, PipelineContext<T>, Result, StepResult
        run-pipeline.ts              Linear runner with early exit
        steps/
          shell-step.ts              Fixed command execution via Bun.spawn
          nix-shell-step.ts          Auto-detecting nix develop wrapper
          coverage-gate-step.ts      Parses coverage %, fails below threshold
        index.ts                     Barrel export
    skills/                         Shared skill retrieval abstraction
      src/
        skill-types.ts               RetrievalContext, ResolvedSkill, SkillBackend, WorkspaceType
        resolve-skill.ts             resolveSkill() — stable public API
        merge-skills.ts              mergeSkills() — concatenate for system prompt injection
        skill-map.ts                 ACTION_SKILLS, WORKSPACE_SKILLS, resolveSkillNames()
        detect-workspace-type.ts     Filesystem probe → WorkspaceType
        backends/
          file-backend.ts            Phase 1: reads SKILL.md files from disk
          vector-backend.ts          Phase 2: semantic ANN search via LanceDB
          create-backend.ts          createBestBackend() — auto-selects best available backend
        chunking/
          markdown-chunker.ts        chunkSkill() — H2-section splitting with paragraph overflow
        store/
          lance-store.ts             LanceStore — LanceDB open/upsert/search/delete wrapper
        indexer/
          index-skills.ts            indexSkills() — hash-based staleness, chunk+embed+upsert
          cli.ts                     bun run skill-index CLI
        cli/
          skill-retrieval-cli.ts     bun run skill-retrieval CLI (used by OpenCode tool)
        index.ts                     Barrel export
    codebase/                       Codebase RAG indexer (@ai-coding/codebase)
      src/
        chunk-types.ts               CodeChunk interface
        discovery/
          detect-language.ts         Extension → tree-sitter grammar name
          discover-files.ts          git ls-files walker; resolveFilePath helper
        chunking/
          parser-pool.ts             ParserPool — lazy WASM init + grammar caching
          node-extractors.ts         CHUNK_NODES map + extractChunks (AST walk)
          code-chunker.ts            chunkFile — tree-sitter or fallback dispatch
          fallback-chunker.ts        Heading-aware paragraph splitter
        store/
          codebase-store.ts          CodebaseStore — LanceDB codebase table wrapper
        indexer/
          index-codebase.ts          indexCodebase — hash-based incremental indexer
          purge.ts                   purgeStale · purgeDeadRepos · runPostIndexPurge
          cli.ts                     bun run index-codebase CLI
        backends/
          codebase-backend.ts        CodebaseBackend — search with query-time refresh
        cli/
          codebase-retrieval-cli.ts  bun run codebase-retrieval CLI
        index.ts                     Barrel export
  ai-system/
    shared/
      event-types.ts                 AIRequestEvent, AIAction, AIMode, Result (re-exported)
    core/
      mode-router/
        resolve-mode.ts              source → AIMode
      model-router/
        select-model.ts              (event, mode) → model string
      orchestrator/
        orchestrate.ts               Single LLM call lifecycle (profile-aware routing)
          ollama-dispatcher.ts         HTTP transport for local Ollama
          copilot-dispatcher.ts        HTTP transport for GitHub Copilot
          anthropic-dispatcher.ts      HTTP transport for native Anthropic Messages API
      pipeline/
        steps/
          orchestrator-step.ts       LLM step wrapping orchestrate()
          skill-resolver-step.ts     Skill resolution step (resolves + merges skills into context)
          verified-implement-step.ts implement → write files → verify → retry/escalate
        definitions/
          dev-cycle.ts               Unified [skills →] implement → write-files factory (Tier B: optional deletion)
          language-configs.ts        DevCycleLanguageConfig + PLAN_CONFIG_FACTORIES (toolchain registry:
                                       rust, typescript, python, cpp, haskell, julia, nix, shell)
          doc-cycle.ts               Deferred documentation pipeline sketch
        plan-parser.ts               Structured markdown plan parser (Feature/Phase/Step + per-phase
                                       Coverage: directive)
        phase-runner.ts              Per-phase toolchain auto-routing (from devShell), baseline check, execution, auto-commit
        feature-runner.ts            Parses plan and runs phases sequentially
        progress.ts                  ProgressEvent model + pure formatProgressEvent (--verbose feed)
    config/
      model-profiles.ts              ModelRole, ModelProfile, copilot-default, hybrid, anthropic-sonnet, bedrock-sonnet, and opencode-free profiles
      pipeline-registry.ts           Single source of truth for pipeline metadata
  opencode/
    mappings/                        OpenCode provider/model configs
  docs/                              Documentation (you are here)
```

---

## Plan-Cycle: Plan File Format and Toolchain Auto-Routing

`plan-cycle` executes structured plan files unattended. Each touched file is auto-routed to a
toolchain based on what's available in the workspace's devShell (`flake.nix`) — there is no
per-phase language directive or CLI flag. A phase may still declare its own coverage directive:

```markdown
# Feature: <name>

## Phase N: <title>

Commit message: <conventional commit>
Coverage: skip | N% | (omitted for default 90%, Rust only)

### Step N: <title>

<instruction>
```

For failed shell steps, `summarizeGateFailure` extracts a first-failure summary when possible;
when both stdout and stderr are present, the message also includes a bounded 4,000-character
stdout tail. Structural `contains` assertions accept collapsed whitespace and report a closest-line
hint on failure. Grammar v5 adds `not-contains-outside-tests`, which checks only before the first
trimmed `#[cfg(test)]` line, or the whole file when none is present.

Toolchain resolution per touched file: `route()` maps each file's extension to a toolchain that
is both registered and present in the workspace's devShell palette (via `devShellPalette`). A
file whose toolchain isn't available in the devShell, or which has no matching toolchain at all
(e.g. `.md`/`.json`/`.toml`), falls back to an edit-only "floor" — the patch is still applied and
committed, but no compiler, linter, or coverage gate runs against it.

### Route classification and the mapped-but-unavailable guard

`classifyRoute(filePath, palette)` (`ai-system/core/pipeline/routing/route.ts`) is the single
source of truth for how a touched file's floor status is decided, and `route()` is implemented in
terms of it. Every file classifies as exactly one of:

- **`unmapped`** — the extension has no `EXTENSION_TO_TOOLCHAIN` entry at all (`.md`, `.toml`,
  `.json`, ...). This is a legitimate, permanent edit-only floor: no toolchain will ever exist for
  these extensions, so committing them with zero verification is correct and expected.
- **`mapped-unavailable`** — the extension IS registered to a toolchain (e.g. `.rs` → `rust`), but
  none of that toolchain's `driverTools` are present in the current devShell palette. This is a
  transient environment gap, not a legitimate floor: the file *should* have been verified, but the
  devShell doesn't currently expose the tool needed to do so.
- **`routed`** — the extension is mapped and its toolchain's driver tool is present; normal
  verification runs.

A phase whose ENTIRE touched-file set floors on `unmapped` files still commits normally (the
existing edit-only behavior). But if ANY touched file classifies as `mapped-unavailable` — even
when OTHER touched files in the same phase produced non-empty, passing verification steps — the
phase is aborted with a `MappedToolchainUnavailableError` (`ai-system/core/pipeline/feature-runner.ts`),
mapped by the CLI to `EXIT_CODES.ENVIRONMENT_ERROR` (exit 3), non-retryable, aborting the whole
run rather than just the phase. Retrying cannot help: the palette is workspace-global, so every
subsequent Rust phase would hit the identical fault. This check runs unconditionally on the
touched-file set (via `hasMappedButUnavailableTouchedFile`), not gated on the verification step
list being empty — a phase touching both a `.rs` file (mapped-unavailable, no cargo) and a `.ts`
file (routed, real steps) must still abort, since the non-empty `.ts` steps would otherwise mask
the completely unverified `.rs` change.

This closes a real false-green found dogfooding a Rust workspace: `cargo` was briefly absent from
a probed devShell palette (a cold `nix develop` realization can under-report a driver tool within
the probe's timeout window while the probe process itself still exits 0), so `.rs` files silently
floor-routed with zero verification and a non-compiling commit landed as `[ok]`. This is the Rust
analog of the same false-green class the vacuous-pass guard and the reflexivity self-test close
for the TypeScript-only case — but keyed on "a mapped toolchain's driver tool is unavailable",
not "the verification step list happens to be empty", since the latter is neither necessary nor
sufficient once multiple toolchains can be routed in the same phase.

`devShellPalette` (`packages/pipeline/src/steps/devshell-palette.ts`) is hardened as a second,
defense-in-depth layer against the same root cause: the flake.nix probe path uses a raised default
`timeoutMs` (300s vs. 60s for the bare-PATH path) to tolerate a cold toolchain realization, and
runs a best-effort `nix develop --command true` warm-up before the actual `command -v` probe so
the probe itself races an already-realized shell. This reduces how often the probe under-reports a
tool in the first place; the mapped-but-unavailable guard above is what guarantees correctness even
when it still does.

### Rust clippy autofix step and quiet nix develop

The plan-cycle Rust config (`createRustPlanConfig`) always runs a
non-gating `clippy-fix` step (`cargo clippy --fix --allow-dirty
--allow-staged --no-deps --workspace --all-targets`, 600 s timeout,
`failOnNonZero: false`) between `check` and the `clippy -D warnings` gate,
so machine-applicable suggestions are applied before the gate judges. The
interactive dev-cycle `RUST_CONFIG` is unchanged. Every `nix develop`
invocation (`createNixShellStep`, the `devShellPalette` warm-up and probe,
and the `cargo metadata` call in `phase-runner.ts`) uses the shared
`NIX_DEVELOP_PREFIX`, which passes `--option warn-dirty false`.

### `PLAN_CONFIG_FACTORIES` registry

`ai-system/core/pipeline/definitions/language-configs.ts` exports a `PlanConfigFactory` type —
`(coverage, diff) => DevCycleLanguageConfig` — and a registry mapping each toolchain name to its
factory:

| Language | Toolchain | Coverage gate | `baselineCheck` |
|----------|-----------|:---:|:---:|
| `rust` | fmt → check → clippy-fix (non-gating) → clippy → test → (if gated) tarpaulin → coverage | ✅ fatal when gated | — |
| `typescript` | typecheck → lint → test | — | — |
| `python` | format → lint → typecheck (warn-only) → test | — | — |
| `cpp` | configure → build → test | — | — |
| `haskell` | build (= typecheck) → lint → test | — | — |
| `julia` | test (weak — no separate format/lint) | — | — |
| `nix` | format → flake check | — | ✅ |
| `shell` | format → guarded shellcheck | — | ✅ |

Any touched file with an extension that doesn't match one of the toolchains above (e.g. a
README edit) — or whose toolchain's tools aren't present in the workspace's devShell — is treated
as edit-only: the phase still applies its patch and commits normally, but no compiler, linter, or
coverage gate runs, since there's nothing available to build or test it with.

`baselineCheck` languages (Nix, Shell) run their toolchain once on the untouched tree before any
implementation attempt, since their whole-repo validators (`nix flake check`, repo-wide
`shellcheck`) can't be scoped to a diff. A pre-existing failure there is a `BaselineCheckError`
(environment error, exit code 3), not a retryable phase failure.

See [`docs/plan-cycle.md`](plan-cycle.md) and
[`docs/plan-cycle-languages.md`](plan-cycle-languages.md) for the full user-facing guide and
per-language prerequisites.

### Resume-aware preflight and Assert normalisation

Before preflight runs, the CLI calls `detectResumeState` and passes only the
phases numbered after the last committed phase (`planAfterResume`), for both
`--dry-run` and real runs. Preflight itself stays pure. `assert-path-missing`
compares whitespace-separated prose tokens (stripped of backticks, quotes,
brackets and trailing punctuation) against the Assert path instead of raw
substrings. Assert paths wrapped in backticks or quotes are normalised by
`parseAssertion`, so they no longer fail after apply with "could not be read".

### Preflight near-miss and prohibition rules

Three preflight rules close silent plan defects. `assert-near-miss` (error)
flags lines outside fenced blocks that the parser will not consume as an
assertion but clearly are one: an indented, bulleted or backticked
`Assert:` followed by a known verb, a bulleted content verb with the ` :: `
separator, or a bulleted `exists`/`not-exists`/`test` with a single
file-like argument. Headings such as `Asserts:` and prose bullets never
fire. `assert-normalized` (warn) reports Assert lines whose path or needle
had a wrapping pair stripped. `verbatim-prohibition` (warn) reports step
prose outside fences matching verbatim, exactly-as-written or
do-not-modify wording, because prose prohibitions are not enforced and
block repair.

### Commit-guard sequence in `runPhase` (false-green hardening)

After a phase's verified-implement step reports verification success, `runPhase`
(`ai-system/core/pipeline/phase-runner.ts`) runs two guards, in order, before it is
allowed to commit:

1. **Net working-tree change gate** (`hasNetWorkingTreeChange`, via `git status
   --porcelain`, fail-open on git error) — refuses to commit a phase that left the
   working tree provably clean. This closes the false-green failure mode where a
   phase reports `[ok]` even though its declared edits never actually landed (e.g. a
   partial or mis-applied patch), since a clean tree can never legitimately
   represent a completed implementation phase.
2. **`checkAssertions`** (`ai-system/core/pipeline/phase-assertions.ts`) — enforces
   any author-declared `Assert:` directives parsed onto the phase (see the plan file
   format above and the README's Structural Assertions section). A violated
   assertion fails the phase with a clear message naming the assertion; no commit is
   made.

Author-declared `Assert:` directives are the primary mechanism for expressing a
plan's structural intent as a machine-checked invariant; the aider-text fallback and
structured-patch apply paths are otherwise unchanged by this hardening. Plans with
no `Assert:` lines are unaffected (`phase.assertions ?? []` is checked trivially).

#### Verify-only phases

A phase can declare `Mode: verify-only` when it must measure or validate existing
workspace state rather than make an implementation change. At the top of `runPhase`,
the runner branches for this mode and calls `checkAssertions` directly:

- The phase must have at least one assertion; an omitted assertion list hard-fails with
  the `structuralAssertion` reason rather than passing vacuously.
- It skips both the implement/verify step and the net working-tree change gate.
- On an assertion violation, it restores the working tree before returning a
  `structuralAssertion` hard-fail.
- On success, it returns `stepsCompleted: 0`, creates no commit, and writes no
  `Phase: N` trailer. It is therefore transparent to resume and safe to repeat.

The assertion vocabulary includes a `matches <path> :: <regex>` verb alongside
`contains`/`not-contains`/`exists`/`not-exists`: it checks a file's content against
an anchored-capable regular expression (compiled with `new RegExp`), rather than a
plain substring, so a plan author can express exact structural invariants a
substring `contains` cannot (e.g. "this table has exactly this one key") — closing
the false-green loophole where unrelated surrounding content still satisfies a
substring needle. An unreadable file, an invalid regex, or a non-match are each a
FAILURE for `matches`, never a silent pass. `not-contains` likewise now treats a
missing/unreadable file as a FAILURE (previously satisfied trivially) — absence of a
needle cannot be proven for a file that cannot be read.

A further `toml-keys <path> :: <dotted.table> :: key1,key2,...` verb targets TOML
files specifically: it parses the file in-process via `smol-toml`, walks the dotted
table path, and requires the table's keys to be set-equal to the given
comma-separated list — a superset, a subset, or a missing table are all a FAILURE,
closing the loophole where a malformed `Cargo.toml` `[lints]` table with an
unexpected extra key would still satisfy a substring/regex-based check. A table
segment that resolves to an array (e.g. a TOML array-of-tables), a primitive, or a
TOML datetime (parsed by `smol-toml` as a JS `Date`) fails descriptively rather than
throwing. The accepted limitation: a table that exists but has zero keys is
unexpressible by this grammar (an empty key list is rejected at parse time) — that
check is explicitly out of scope.

`runPhase` also restores the working tree to the pre-phase HEAD
(`restoreWorkingTree`: `git reset --hard HEAD` + `git clean -fd`, honoring
`.gitignore`) on every non-commit abort return — the `attributePhaseFailure`
path (including the `BaselineCheckError` case), the net working-tree change
gate, and the structural assertion gate. The successful commit path is never
restored, since a committed phase's HEAD is the new state. `restoreWorkingTree`
never throws; a restore failure (e.g. a non-git workspace) emits a
`restore-failed` progress event rather than masking the original phase
failure, so a dirty tree after abort is observable instead of silent.

**Plan-file protection during `git clean` (`git-clean-args.ts`).** All three
`git clean -fd` callsites in the pipeline — `restoreWorkingTree`
(`phase-runner.ts`), the structured-patch rollback
(`gitRestoreWorkingTree` in `steps/structured-implement.ts`), and the
resume-to-phase cleanup (`resetToPhaseCommit` in `resume.ts`) — build their
`git clean` argv through the shared leaf module
`ai-system/core/pipeline/git-clean-args.ts` (`buildGitCleanArgs(repoRoot,
planPath?)`). This module has ZERO pipeline-internal imports (only
`node:path`), specifically so it is safely importable by both
`phase-runner.ts` and `steps/structured-implement.ts` without reintroducing
the `structured-implement → phase-runner` import cycle those two files
otherwise avoid by duplicating their restore logic. It always excludes the
`plans/` directory (`-e plans/`) — the conventional home for on-disk
`--plan` files — and, when the resolved `--plan` path is supplied and lies
inside `repoRoot`, additionally excludes that specific repo-relative path
(`-e <path>`) as a belt-and-suspenders guard for plan files kept outside
`plans/`. `-x` is deliberately never added, so `.gitignore`d artifacts keep
their existing survive-behaviour. The resolved `--plan` path is threaded
optionally end-to-end from the CLI (`run-pipeline-cli.ts`) through
`RunFeatureOptions`/`RunPhaseOptions` (an optional field, so
`--plan-ref`/`--input` runs simply fall back to the blanket `plans/` guard)
into `restoreWorkingTree`, and separately as an optional trailing
positional parameter through `createVerifiedImplementStep` →
`tryStructuredPhase` → `gitRestoreWorkingTree` for the structured-patch
rollback path. Because the specific `--plan` path is protected wherever it
resides, any generated artifacts should not be written under `plans/` — the
blanket exclusion means such artifacts would silently survive a rollback
and could leak stale state across phases/resumes.

A previously-proposed alternative fix — tightening the verified-implement step's
recheck escape hatches in `verified-implement-step.ts` — was evaluated and rejected
as provably inert: in phase mode, `implementation !== ""` already implies
`stepCursor === phaseSteps.length`, so that guard would never change behavior. It is
not part of this change.

### Forensic snapshots before working-tree reset

Every `restoreWorkingTree` call site in `runPhase` (`phase-runner.ts`) — the
verify-only assertion failure, the verification failure, the no-net-change
gate, and the (non-verify-only) structural assertion gate — and
`resetToPhaseCommit` (`resume.ts`) capture a durable forensic snapshot of the
working tree immediately BEFORE the destructive `git reset --hard` / `git
clean`, whenever a `runId` is present (tests that omit `runId` skip snapshot
capture entirely, so unit tests exercising restore behavior in isolation are
unaffected).

Mechanism (`ai-system/core/pipeline/snapshot.ts`): `writeWorkingTreeObject`
copies the real git index into a throwaway temp-dir copy (`mkdtempSync` under
`tmpdir()`, never inside the workspace) and runs `git add -A` + `git
write-tree` against that copy via `GIT_INDEX_FILE`, producing a tree SHA for
the CURRENT working-tree state (including untracked, `.gitignore`-respecting
files) WITHOUT touching the real index or working tree. `captureSnapshot`
then writes `git diff --binary HEAD <tree>` to `changes.patch` and `git
status --porcelain=v1` to `status.txt`. Both functions never throw; a
failure (e.g. a non-git workspace) is returned as data (`{ ok: false, reason
}`) and surfaced as a `snapshot` progress event carrying the reason instead
of a `dir`/`treeSha`.

Directory layout: `~/.local/share/ai-coding/ledger/snapshots/<runId>/phase-<N>-<label>/`,
with `<label>` one of `verification-failed`, `no-net-change`,
`assertion-failed`, `verify-only-assertion-failed` (all from
`phase-runner.ts`), and `resume-reset` (from `resetToPhaseCommit`). Every one
of these restore sites — now including `resetToPhaseCommit` — honors the
plan-file exclusion contract described above (`plans/` plus the active
`--plan` path excluded from `git clean`).

`writeWorkingTreeObject` is reused, unchanged, by a later plan's best-so-far
restore mechanism — it is the general-purpose "capture the current tree as a
git object without disturbing anything" primitive, not snapshot-specific.

### Commit provenance ledger record

On every gate-verified phase commit, the pure progress-to-ledger mapper emits a ledger line whose payload carries the commit `sha`, the `commitMessage`, and the `runId`, so an operator can map any commit SHA back to the run that produced it. The payload's `runId` intentionally duplicates the required top-level `runId` so an extracted standalone provenance payload is self-contained — this must not be deduped by a future cleanup. A verify-only phase emits no such record because it commits nothing.

### Unverified phase commit resume policy

A hand-typed `Phase: N` trailer is indistinguishable from a gate-verified one, so resume inspects ONLY the reset target — the commit carrying the highest `Phase: N`, the commit it would reset to. If that target lacks a `Run-Id` trailer the run degrades by default, surfacing the DEGRADED exit code, and hard-fails only under the existing strict mode. Commits elsewhere in the scanned range are deliberately not inspected, to avoid alarm fatigue. This policy is called `verified-or-degrade`. Known out-of-scope caveat: the exit-code table in `docs/pipeline-tool.md` lists only 0, 2 and 3, so a DEGRADED run currently surfaces to the tool as an unexpected error; this is a pre-existing defect not addressed by this change.

### Real gate-output ledger persistence (`onGateOutput`)

Every verification gate — `fmt`/`check`/`clippy`/`test`/`typecheck`/`lint`/etc, run via
either `createShellStep` or `createNixShellStep` (the latter delegates to the former) —
now persists a real `gate-output` ledger line per invocation, carrying the gate's
actual name, exit code, pass/fail status, full stdout/stderr, and duration, correlated
by `runId` and `phase`. The seam is a single optional callback,
`onGateOutput?: (name, stdout, stderr, exitCode, durationMs) => void`, fired
unconditionally in `createShellStep` immediately after execution completes — before
the `failOnNonZero` branch decision — so it observes the true outcome of every gate
regardless of pass/fail/soft-gate status.

The callback is threaded six layers deep, always as an optional, additive parameter:
CLI (`run-pipeline-cli.ts`, where a closure over `ledger`/`runId` calls
`buildGateOutput` + `ledger.writeGateOutput`) → `RunFeatureOptions`/`RunPhaseOptions`
→ a per-phase closure built in `runPhase` that curries in `phase.number` →
`VerifiedImplementStepOptions` → both the palette path
(`buildPaletteLanguageConfig` → `runUnionVerification`) and the legacy
fixed-`languageConfig` path (`computeVerificationOrFail`'s `toolchainSteps` call) →
`DevCycleLanguageConfig.toolchainSteps`/`ToolchainDescriptor.toolchainSteps` (widened
with a trailing optional parameter) → every `create*PlanConfig` factory's
`createNixShellStep` calls, across all eight toolchains (Rust, TypeScript, Python,
C++, Haskell, Julia, Nix, Shell).

This closes the observability gap where a false-green on a real toolchain gate (for
example, a cross-crate Rust compile break that should have failed `cargo check` but
didn't) could not be forensically diagnosed after the fact: previously, only
`test/gates/gate-output-persistence.test.ts`'s hand-built `GateOutput` fixtures ever
exercised the ledger writer — no real gate's stdout/stderr/exitCode was ever actually
persisted during a real run. `test/gates/gate-output-e2e.test.ts` proves the wiring
end-to-end by running a real passing and a real failing `createShellStep` invocation
and reading the resulting ledger lines back with `parseLedgerLine`.

**`opId` correlation remains deliberately deferred and out of scope.** `mintOpId`/
`lowerPatchOp` (`src/lower/event-types.ts`) exist but are not yet wired into the real
patch-apply path (`structured-implement.ts`/`apply-patch-step.ts`), and verification
currently runs once per phase over the whole touched tree rather than per-op, so there
is no honest per-op correlation key available yet. A future subplan would need to
both lower real ops with `lowerPatchOps` AND restructure verification to run per-op
before an `opId` on a `gate-output` ledger line would be meaningful; today's
`gate-output` lines carry `phase` but never `opId`.

Until `feat/rust-gates-workspace-scope`, every `TOOLCHAIN_DESCRIPTORS` lambda dropped
the trailing `onGateOutput` parameter (TypeScript method-parameter bivariance hid the
omission), so no real run ever wrote a `gate-output` line. Each descriptor now forwards
`onGateOutput` to its `create*PlanConfig` factory, pinned by a regression test in
`definitions/language-configs.test.ts`. Related: after a green Rust phase, `runPhase`
emits a fail-open `gate-coverage-warning` progress event (never a degradation, never
exit code 4) when a touched `.rs` file lies outside every cargo workspace member
directory -- see `routing/rust-gate-coverage.ts`.

---

## Progress Reporting (`--verbose`)

`plan-cycle` is silent by default: it prints only a per-phase summary once the whole feature
completes. Passing `-v` / `--verbose` streams a live progress feed to **stderr** while phases and
steps execute — phase/step start, finish, retry, and failure — without touching the normal
stdout result summary.

### Design principles

- **Opt-in and honest.** The `--verbose` flag decides whether an `onProgress` callback is
  threaded into the runners at all. When absent, no `ProgressEvent`s are constructed — zero
  overhead, zero output. When present, the feed reflects reality, including retries and
  failures, rather than hiding them.
- **Separation of concerns.** Runners (`feature-runner.ts`, `phase-runner.ts`,
  `verified-implement-step.ts`) only emit structured `ProgressEvent`s; `ai-system/core/pipeline/progress.ts`
  owns formatting (glyphs, color); the CLI owns where the formatted lines are written.
- **Convention-correct I/O.** Progress goes to stderr (matching `git`, `cargo`, `curl`,
  `docker build`); the existing stdout result summary is unchanged. Nerd-font glyphs and ANSI
  color are used only when stderr is a TTY and `NO_COLOR` is unset (`FORCE_COLOR=1` overrides);
  otherwise a plain ASCII theme with no escape codes is used.

### Event flow

```mermaid
sequenceDiagram
    participant CLI as main() (verbose gate)
    participant FR as runFeature
    participant PR as runPhase
    participant VIS as verified-implement-step
    participant OP as onProgress

    CLI->>FR: runFeature(plan, { onProgress })
    loop each phase
        FR->>OP: phase-start
        FR->>PR: runPhase(phase)
        PR->>VIS: execute()
        VIS->>OP: patch-path (structured-applied | fell-back-to-text)
        loop attempts (local, then escalation)
            alt steps remaining
                loop step i
                    alt first attempt at step i
                        VIS->>OP: step-start
                    else retrying step i
                        VIS->>OP: step-retry
                    end
                    alt applied
                        VIS->>OP: step-finish
                    else failed
                        VIS->>OP: step-fail
                    end
                end
            else all steps applied, retrying verification
                VIS->>OP: phase-attempt
            end
        end
        PR->>PR: commit
        FR->>OP: phase-finish
    end
```

The `patch-path` event fires once per phase attempt, before the step loop, reporting whether
the whole-phase structured `emit_patch` attempt applied (with verification green) or the run
fell back to the incremental step loop (with a machine-readable reason) — see "Observable
structured-patch fallback" below.

### Certainty ladder

```mermaid
flowchart LR
    S["step-finish\npatch applied to disk"] --> V["(phase toolchain runs once)"] --> P["phase-finish\nverified + committed"]
```

`step-finish` means a step's patch was written to disk — not that it was verified. Verification
runs once per phase (after all steps), so only `phase-finish` implies the toolchain passed and
the commit landed. A phase that never succeeds ends in `phase-fail` instead, reporting the local
and escalation attempt counts exhausted.

---

## Skill System

OpenCode **skills** provide on-demand, language-specific guidance loaded only
when the agent is working in a relevant context. They complement the always-loaded
`AGENTS.md` files by keeping language rules out of the global config.

### Skill types

| Category | Skills | Loaded when |
|----------|--------|-------------|
| **Role skills** | `programmer`, `tester`, `reviewer`, `debugger`, `analyst`, `architect`, `documenter`, `explorer` | Agent recognises a role-specific task (implement, review, debug, document, etc.) |
| **Language skills** | `rust`, `cpp` | Agent recognises language-specific keywords (cargo, cmake, Cargo.toml, etc.) |

### Where skills live

All skills are deployed globally via Home Manager:

```
~/.config/opencode/skills/
  programmer/SKILL.md   — coding standards (language-agnostic)
  tester/SKILL.md       — testing conventions (language-agnostic)
  reviewer/SKILL.md     — review checklist (language-agnostic)
  debugger/SKILL.md     — debugging workflow (language-agnostic)
  rust/SKILL.md         — Rust-specific: cargo, clippy, tarpaulin, safety
  cpp/SKILL.md          — C++-specific: cmake, clang-format, clang-tidy, ctest
  ...
```

### Language skill dispatch

The role skills (programmer, tester, reviewer) delegate language-specific rules
to the language skills rather than duplicating them. Each role skill contains a
`## Language-Specific Rules` section that instructs the agent to load `rust` or
`cpp` when working in those languages.

### Project-local AGENTS.md

Scaffold pipelines (`scaffold-rust`, `scaffold-cpp`) write a lightweight
`AGENTS.md` into each new project containing:

- Project-specific build commands
- An explicit instruction to load the relevant language skill

This ensures the correct language skill is loaded even when trigger keywords
are not prominent in the conversation.

---

## Model Routing

Model selection uses the **role/profile** system. Each pipeline step declares a
semantic `ModelRole`; the active `ModelProfile` maps that role to a concrete model
ID and the dispatcher handles the HTTP transport.

### local profile (default)

All roles route to `gemma4:26b` via local Ollama:

| Role          | Model                | Backend       |
|---------------|----------------------|---------------|
| `planner`     | `gemma4:26b`         | Ollama        |
| `implementer` | `gemma4:26b`         | Ollama        |
| `debugger`    | `gemma4:26b`         | Ollama        |
| `fixer`       | `gemma4:26b`         | Ollama        |
| `reviewer`    | `gemma4:26b`         | Ollama        |
| `tester`      | `gemma4:26b`         | Ollama        |
| `scaffolder`  | `gemma4:26b`         | Ollama        |
| `explorer`    | `gemma4:26b`         | Ollama        |
| `default`     | `gemma4:26b`         | Ollama        |

### anthropic-sonnet profile

All roles route to `claude-sonnet-5` via the native Anthropic Messages API
(`https://api.anthropic.com/v1/messages`, authenticated with an `x-api-key` +
`anthropic-version` header pair rather than Copilot's `Authorization: Bearer`
scheme). Requires the `ANTHROPIC_API_KEY` environment variable.

| Role          | Model             | Backend                          |
|---------------|-------------------|-----------------------------------|
| `planner`     | `claude-sonnet-5` | Anthropic (native Messages API)  |
| `implementer` | `claude-sonnet-5` | Anthropic (native Messages API)  |
| `debugger`    | `claude-sonnet-5` | Anthropic (native Messages API)  |
| `fixer`       | `claude-sonnet-5` | Anthropic (native Messages API)  |
| `reviewer`    | `claude-sonnet-5` | Anthropic (native Messages API)  |
| `tester`      | `claude-sonnet-5` | Anthropic (native Messages API)  |
| `scaffolder`  | `claude-sonnet-5` | Anthropic (native Messages API)  |
| `explorer`    | `claude-sonnet-5` | Anthropic (native Messages API)  |
| `default`     | `claude-sonnet-5` | Anthropic (native Messages API)  |

The `plan-cycle` pipeline parses its plan from a file rather
than generating it via an LLM, so the `planner` role never fires on that path —
only `implementer` (action `edit`) and `fixer` (action `fix`) roles actually
dispatch to Sonnet during a plan-cycle run.

### bedrock-sonnet profile

All roles route to a Claude Sonnet model hosted on **Amazon Bedrock** via the
`InvokeModel` API. Unlike the other three profiles, the model key
(`bedrock-sonnet`) is a stable *logical* token, not a real model ID: the
actual invoke target is a Bedrock **application inference profile ARN**,
resolved from the `AWS_BEDROCK_INFERENCE_PROFILE_ARN` environment variable at
`load-config.ts` time and injected into the `BedrockDispatcher` constructor.
This keeps the profile portable across AWS accounts — the ARN embeds an
account ID and must never be committed to source.

Authentication uses the AWS SDK's default credential provider chain (e.g. an
`aws sso login` session selected via `AWS_PROFILE`), not an API key. The
target region is parsed from the ARN itself, so `AWS_REGION` is optional.
The Bedrock client is configured with the SDK's standard retry strategy
(`maxAttempts`), which automatically retries `ThrottlingException` and
`ModelNotReadyException` with exponential backoff — important because a
shared, quota-limited inference profile can throttle mid-run, and
`plan-cycle`'s retry loop only retries *verification* failures, not
transport errors.

| Role          | Model             | Backend                                 |
|---------------|-------------------|-------------------------------------------|
| `planner`     | `bedrock-sonnet`  | Amazon Bedrock (InvokeModel API)        |
| `implementer` | `bedrock-sonnet`  | Amazon Bedrock (InvokeModel API)        |
| `debugger`    | `bedrock-sonnet`  | Amazon Bedrock (InvokeModel API)        |
| `fixer`       | `bedrock-sonnet`  | Amazon Bedrock (InvokeModel API)        |
| `reviewer`    | `bedrock-sonnet`  | Amazon Bedrock (InvokeModel API)        |
| `tester`      | `bedrock-sonnet`  | Amazon Bedrock (InvokeModel API)        |
| `scaffolder`  | `bedrock-sonnet`  | Amazon Bedrock (InvokeModel API)        |
| `explorer`    | `bedrock-sonnet`  | Amazon Bedrock (InvokeModel API)        |
| `default`     | `bedrock-sonnet`  | Amazon Bedrock (InvokeModel API)        |

Requires `AWS_BEDROCK_INFERENCE_PROFILE_ARN` plus valid AWS credentials
(`aws sso login` + `AWS_PROFILE`, or any other AWS SDK credential source).
SSO session credentials are time-bounded (commonly 1–8 hours); a long
unattended `plan-cycle` run should start right after a fresh login, since
expiry mid-run surfaces as a dispatch error (not retried by the backoff
above — it is not transient).

### opencode-free profile

All roles route to a free model on **OpenCode Zen** via an OpenAI-compatible
`chat/completions` endpoint (`https://opencode.ai/zen/v1/chat/completions`).
As with `bedrock-sonnet`, the model key (`opencode-free`) is a stable
*logical* token, not a real model ID: the concrete model (e.g.
`deepseek-v4-flash-free`) is resolved from the `OPENCODE_ZEN_MODEL`
environment variable at `load-config.ts` time and injected into the
`OpenCodeZenDispatcher` constructor — mirroring how Bedrock's ARN is
resolved from `AWS_BEDROCK_INFERENCE_PROFILE_ARN`. This makes swapping the
free model when it rotates out a one-line env change, never a source edit.

Authentication is a Bearer API key from the `OPENCODE_ZEN_API_KEY`
environment variable. Unlike Anthropic's top-level `system` field, the
system prompt is sent as a `system`-role message, and the response is read
from `choices[0].message.content` (standard OpenAI chat shape).

| Role          | Model             | Backend                                    |
|---------------|-------------------|---------------------------------------------|
| `planner`     | `opencode-free`   | OpenCode Zen (OpenAI-compatible endpoint)  |
| `implementer` | `opencode-free`   | OpenCode Zen (OpenAI-compatible endpoint)  |
| `debugger`    | `opencode-free`   | OpenCode Zen (OpenAI-compatible endpoint)  |
| `fixer`       | `opencode-free`   | OpenCode Zen (OpenAI-compatible endpoint)  |
| `reviewer`    | `opencode-free`   | OpenCode Zen (OpenAI-compatible endpoint)  |
| `tester`      | `opencode-free`   | OpenCode Zen (OpenAI-compatible endpoint)  |
| `scaffolder`  | `opencode-free`   | OpenCode Zen (OpenAI-compatible endpoint)  |
| `explorer`    | `opencode-free`   | OpenCode Zen (OpenAI-compatible endpoint)  |
| `default`     | `opencode-free`   | OpenCode Zen (OpenAI-compatible endpoint)  |

Requires `OPENCODE_ZEN_API_KEY` and `OPENCODE_ZEN_MODEL`. Sign in at
https://opencode.ai/auth to obtain a Zen API key.

### Profile resolution

```
AIAction → actionToRole() → ModelRole → resolveModelForRole(role, profile) → model ID → dispatcher
```

The active profile is set in `OrchestratorConfig.profile`. The CLI resolves it via
`--profile <name>` flag, `AI_CODING_MODEL_PROFILE` env var, or the built-in default.

Provider selection is captured entirely in the profile: the `dispatchers` map
built by `load-config.ts` is provider-agnostic, binding each model-ID string to
its dispatcher (`claude-sonnet-5` → Anthropic native, `copilot/claude-sonnet-5`
→ Copilot-served Sonnet 5 (namespaced to stay distinct from the Anthropic-native
bare id; the CopilotDispatcher strips the `copilot/` prefix on the wire),
`gemma4:26b` → Ollama, `copilot/claude-sonnet-5.5`
→ Copilot (the `fixer`-role escalation target under `copilot-default`)). The CopilotDispatcher
sends the durable GitHub OAuth token from `GITHUB_COPILOT_TOKEN` DIRECTLY to
`https://api.githubcopilot.com/chat/completions` as the `Authorization: Bearer`
credential — there is NO `copilot_internal/v2/token` exchange, because that
exchange was observed to be blocked by GitHub's anti-scraping WAF (403) for
opencode-minted OAuth tokens as of the last verification, whereas the durable
token authenticates directly (HTTP 200); re-verify before assuming this still
holds. Requests carry ai-coding's own honest `User-Agent`
(`ai-coding-os/1.0.0`) plus `X-GitHub-Api-Version: 2026-06-01`, modeled on
opencode's own observed behaviour at the time of writing; `Copilot-Integration-Id`
and `Editor-Version` are deliberately NOT sent (those belong to the VS Code editor profile). There is no separate
model-override flag; adding a new
provider mix is pure data — define another `ModelProfile` and register it.

Every dispatch attempt in `orchestrate()`/`orchestratePatch()` is wrapped in a
central abortable deadline (`withAbortableDeadline` in `src/retry/timeouts.ts`):
a fresh `AbortSignal` is passed through `DispatchRequest.signal` to each
dispatcher's transport (fetch `signal` / Bedrock `abortSignal`), and on expiry a
transient `TimeoutError` is returned even if a dispatcher ignores the signal.
The deadline resolves from `AI_CODING_DISPATCH_TIMEOUT_SECONDS`, then the
dispatcher's `defaultTimeoutMs` (Ollama 15 min), then the 5-minute network
default. Before the single transient retry, a full-jitter backoff
(`computeBackoffMs(0, { baseMs: 1000 })`) is awaited.

### Legacy fallback

When no profile is set, the legacy `selectModel(event, mode)` heuristic is used
(preserved for backward compatibility). New code should always pass a profile.

---

## Doctor Subcommand and Offline-Import Invariant

### Doctor offline import-graph guard

The `doctor` subcommand (`bun run pipeline doctor`) runs a self-diagnostic that dynamically imports a **fixed hardcoded list** of entrypoint specifiers and reports any that fail to load. It does not invoke any dispatcher, does not call `loadConfig()`, and does not require network access or valid API tokens — it is safe to run in a sandboxed environment with no outbound connectivity.

The offline-import invariant states: every module in the doctor's entrypoint list must be importable offline without performing any I/O at import time. Network calls, token validation, and Ollama reachability probes must be deferred to call-time (i.e., only executed when a function is actually invoked), never triggered as a module-level side effect.

### Fixed hardcoded entrypoint list — never glob

The doctor's entrypoint list is **fixed and hardcoded** in `ai-system/cli/doctor.ts`. It must never use a glob, `readdir`, or any directory-scan walker. Rationale: a glob-based scan would inevitably pick up CLI entry-point files (e.g. `run-pipeline-cli.ts`, `indexer/cli.ts`) that contain top-level I/O and process-exit calls, which would fire at import time inside the doctor and produce spurious failures or side effects in a sandboxed environment.

The sandboxed doctor (`bun run pipeline doctor --sandboxed`) exercises the same fixed list in a restricted `nix develop` shell with network access disabled, verifying the offline-import invariant holds under real sandbox constraints. Exit code 0 when all imports succeed; exit code 3 when any import fails.

## Phase Hard-Fail Seam

`phaseHardFail` (in `ai-system/core/pipeline/phase-hard-fail.ts`) is the single factory for non-resumable phase failures. It returns `{ ok: false; error }` with `error.name === "PhaseHardFailError"` so callers can identify the class without a fragile `instanceof` check across module boundaries.

### `PhaseFailureReason` vocabulary

| Token | Meaning |
|-------|---------|
| `noNetChange` | Phase produced no net working-tree change; refusing to commit an empty phase (possible false-green partial apply) |
| `structuralAssertion` | A post-verification `Assert:` directive was violated; no commit is made |
| `dispatchError` | Structured-patch dispatch failed (e.g. truncated tool call); only a hard-fail under `--strict` |
| `conversionFailed` | `patchOpsToEdits` rejected the structured ops (e.g. empty search anchor); only a hard-fail under `--strict` |
| `planGuardConflict` | Two consecutive identical R2 non-ASCII edit-scope violation messages |
| `proseAfterRed` | A prose-only reply after verification remains red on recheck; reports failure and recognized path scope |

### `--strict` escalation

By default, a structured `dispatch-error` or `conversion-failed` result causes the phase to silently degrade to the aider-text fallback loop — the structured attempt failed but the phase can still succeed via the text path. Under `--strict` (`loadConfig` third argument, forwarded as `config.strict`), these two decline classes are escalated to a `PhaseHardFailError` via `phaseHardFail`, making them non-resumable and mapping to exit code 2 (the same as any other phase exhausting its repair budget). Use `--strict` in CI contexts where silent structured-path degradation must be surfaced as a hard failure.

### Bounded-payload parse diagnostics

Dispatcher parse failures (both `AnthropicDispatcher.dispatchPatch` and `CopilotDispatcher.dispatchPatch`) embed the raw tool-call payload in the returned error message via `boundedPayload` (in `ai-system/core/orchestrator/patch-parse-diagnostic.ts`), capped at 2 000 characters with a trailing `…`. This surfaces malformed tool-call content in `--verbose` progress feeds and logs without flooding them. The underlying parse error is preserved as `error.cause` for downstream consumers.


## Structured Patch Output Contract

The `plan-cycle`/`dev-cycle` implement step traditionally asks the model for
raw **aider-style SEARCH/REPLACE/MOVE patch text** (parsed by
`parse-patch.ts`'s `parsePatch`), which breaks when a chatty model interleaves
prose or code fences into the patch body.

**Patch robustness (P3).** Three guards harden this path:

- `stripStrayFences` (in `parse-patch.ts`) runs after `stripEnclosingFence` in
  `verified-implement-step.ts`'s `writeImplementation`. It drops fence-only
  lines appearing OUTSIDE any SEARCH/REPLACE or MOVE block body (tracked by a
  marker state machine), so stray fences around/between blocks no longer derail
  parsing. Lines inside a block body are preserved verbatim.
- A **prose-only reply** (no `<<<<<<< SEARCH` and no `<<<<<<< MOVE` anywhere,
  including an empty or whitespace-only reply) returns a distinct
  `PatchParseError` with `prose: true` and an actionable message.
  `writeImplementation` names it `PatchProseReplyError`, registered in
  `PATCH_RESPONSE_ERROR_NAMES` so it stays retryable. A near-miss marker such as
  `<<<<<<< SEARCH:` or `<<<<<<<SEARCH` no longer matches the exact-marker check,
  so it now yields this prose-reply message (which shows the exact required
  format) rather than a per-file marker hint.
- The **edit-scope guard** (`edit-scope-guard.ts`'s `checkEditScope`) runs as a
  single all-or-nothing PRE-PASS at the top of `applyPatch`, before any edit is
  written, over every modification edit (not a move, not a create). Because the
  whole patch is rejected before the first write, the non-transactional text
  loop never leaves a partially-applied batch. It rejects (R1) a REPLACE that
  introduces a phrase-level elision-placeholder comment absent from SEARCH, (R2)
  a non-ASCII SEARCH comment line that is dropped and REPLACED by a new
  same-comment-token-family line (plain deletions and different-family rewrites
  are allowed; comment tokens are compared by FAMILY -- the `//` family covers
  `//`, `///`, `//!`; the block family covers `/*`, `/**`, `*`, `*/`; and `#`,
  `--`, `<!--` are each their own family), and (R3) a REPLACE that echoes the P2
  prompt-context truncation marker `[ai-coding: truncated ...]` not already
  present in SEARCH. R1 and R2 are skipped for prose files (`.md`, `.mdx`,
  `.markdown`, `.txt`); R3 applies everywhere. The whole pre-pass is disabled
  when `AI_CODING_EDIT_SCOPE_GUARD` is set to `off`. A violation is a
  `PatchApplyError` with `reason: "scope-violation"`.

**How a scope-violation flows.** In the aider-text loop, `applyPatch` returns
`reason: "scope-violation"`; `writeImplementation` wraps it as an `Error` named
`PatchApplyError`, which `PATCH_RESPONSE_ERROR_NAMES` exempts from the
logic-error fast-fail gate, so the step retries with the violation message fed
back as corrective context. On the structured path, `structured-implement.ts`
collapses every non-`anchor-unexpandable` apply failure to an `apply-failed`
decline, which falls back to the aider-text loop (including under `--strict`,
since `apply-failed` is not in the strict hard-fail set). A scope-violation is
therefore retryable and never fast-failed as a logic error; if the model keeps
producing violating patches the phase can still exhaust its retries, which is
when the `AI_CODING_EDIT_SCOPE_GUARD=off` opt-out applies.

A **provider-agnostic structured
patch output contract** was added as a parallel, preferred path for backends
that can *guarantee* valid structured output — with the aider-text path
**always retained as the fallback**, so no backend is ever hard-excluded.

### The contract

`ai-system/shared/event-types.ts` (the `@ai-coding/shared` alias target, which
imports nothing — see the hard rule at the top of that file) defines:

- **`PatchOp`** — a discriminated union on `kind`: `create` (`filePath`,
  `contents`), `move` (`filePath`, `toPath`), `edit` (`filePath`, `search`,
  `replace`). This is the WIRE shape a structured-capable model emits.
- **`PATCH_TOOL_NAME`** (`"emit_patch"`) — the name of the forced
  tool/function every structured-capable dispatcher exposes.
- **`PATCH_OPS_JSON_SCHEMA`** — one provider-neutral JSON Schema describing
  `{ ops: PatchOp[] }`, reused verbatim as Anthropic's `input_schema`,
  Copilot/OpenAI's `function.parameters`, and (planned) Ollama's `format`.
- **`ModelDispatcher.dispatchPatch?`** — an OPTIONAL sibling to `dispatch()`,
  additive so every existing dispatcher stays valid unchanged. Present only on
  backends that can guarantee structured output; called ONLY by
  `orchestratePatch()`, never directly by pipeline steps.

`ai-system/core/orchestrator/patch-contract.ts` converts between the wire
shape and the applier's internal shape:

- `parsePatchOps(raw: unknown)` — structurally validates an already-parsed
  JSON value against `{ ops: PatchOp[] }` (the guard for backends whose
  "structured" output is actually a JSON string, e.g. Copilot's tool_calls
  `arguments`).
- `patchOpsToEdits(ops)` — converts `PatchOp[]` into the exact `PatchEdit[]`
  flags-on-one-struct shape `applyPatch` already consumes (`isCreate`,
  `isMove`, `toPath`) — the applier's verbs are never changed by this work.

### Per-model capability registry

`ai-system/core/orchestrator/patch-capability.ts` keys structured-patch
capability by the bare **model-ID string** (never per-profile, never
per-role), because `HYBRID_PROFILE` mixes providers per-role and the same
profile's `implementer`/`fixer` roles can resolve to different models with
different capabilities:

```ts
type PatchMode = "text" | "anthropic-tool-use" | "openai-tool-calls";
```

| Model-ID                    | PatchMode             | Status                        |
|------------------------------|-----------------------|-------------------------------|
| `claude-sonnet-5`             | `anthropic-tool-use`  | Confirmed (dry-run, plumbing) |
| `copilot/claude-sonnet-5`     | `openai-tool-calls`   | **Confirmed live** (real Copilot call, see `docs/adr/0001-copilot-structured-patch.md`) |
| everything else (default)    | `text`                | Unchanged aider-text path     |

The default is always `"text"`, so every model not explicitly registered
keeps using the existing aider-text + `parsePatch` path, byte-for-byte
unchanged.

### `orchestratePatch()` facade

`ai-system/core/orchestrator/orchestrate.ts` adds `orchestratePatch()`
alongside the existing `orchestrate()`, sharing model/dispatcher resolution
(`resolveDispatcher`) and the memory side-effect (`writeMemory`) so neither is
ever forked between the string and structured paths. It:

1. Resolves the model-ID from the action + profile identically to
   `orchestrate()`.
2. Checks `patchModeForModel(model)` and feature-detects `dispatcher.dispatchPatch`
   — **recomputed fresh on every call**, never cached, so a profile whose
   per-role model mix flips backends mid-run (e.g. `HYBRID_PROFILE`'s
   `implementer` vs. `fixer`) is handled correctly with no extra plumbing.
3. Returns `{ kind: "not-capable" }` (not an error) when the model/attempt
   isn't structured-capable — the sentinel telling the caller to fall back to
   the string `orchestrate()` path.
4. Otherwise calls `dispatchPatch`, and on success writes the same memory
   record `orchestrate()` writes.

This is the **only** seam that reaches `config.dispatchers` for the structured
path; pipeline steps must go through this facade, never index
`config.dispatchers` directly.

### Whole-phase structured attempt in the implement step

`ai-system/core/pipeline/steps/structured-implement.ts` (`tryStructuredPhase`)
is tried **once per phase, ahead of** the existing incremental aider-text
retry/escalation loop in `createVerifiedImplementStep`:

1. Calls `orchestratePatch()` for the whole phase at once — a single forced
   tool call returning **all** ops for the phase, not one call per step.
2. Converts ops via `patchOpsToEdits`, then normalizes them via
   `coerceCreatesToEdits` (see "Deterministic create→edit coercion" below).
   Table-header rename anchors are NOT expanded up front here — see
   mitigation 3 below and ADR 0004 for why that expansion now happens at
   apply time instead.
3. Applies them via `applyEditsTransactionally`, which branches on whether any
   touched path (source or destination for moves) resolves to an EXISTING
   DIRECTORY:
   - **File-only edits** (no touched path is a directory): applies the
     original IN-PROCESS content-snapshot path — snapshots every touched path
     before calling `applyPatch`, and on any failure (including a partial
     apply, e.g. op 3 of 5) **rolls back every touched path** to its
     pre-attempt state — restoring edited/moved files, deleting newly-created
     ones, reversing partial moves — before returning an error. This works
     without a git repository and is deliberately different from the
     applier's idempotent no-op semantics (byte-identical create /
     already-satisfied move), which exist to make the *text* loop's re-issued
     edits safe to retry.
   - **Directory-touching edits** (e.g. a whole-directory move): applies via a
     GIT-TRANSACTIONAL path instead, since the file-content snapshot model
     cannot represent or restore a directory. If `workspace` is not a git
     repository, declines gracefully with `directory-declined` (no mutation).
     Otherwise calls `applyPatch` (whose `renameSync`-based move verb natively
     supports directories) and, on failure, restores the tree via
     `git reset --hard HEAD` + `git clean -fd` (omitting `-x`, so
     `.gitignore`d build artifacts survive) before returning an `apply-failed`
     error. This relies on a verified invariant: `tryStructuredPhase` runs
     exactly once per phase, before any step edits are applied and before the
     text loop starts, and `runPhase` commits at each phase boundary — so the
     working tree is provably a clean committed HEAD at structured-apply
     time, meaning `git reset --hard HEAD` can never destroy earlier-step
     uncommitted work. `assertInsideWorkspace` still gates every op on both
     paths, including move destinations. The git-restore helper deliberately
     duplicates `phase-runner.ts`'s `restoreWorkingTree` locally rather than
     importing it, to avoid an import cycle
     (`phase-runner` → `verified-implement-step` → `structured-implement` →
     `phase-runner`).
4. Directory-touching edits in a non-git workspace decline cleanly without
   mutating rather than crashing: the original file-content
   `snapshotTouchedPaths` guard remains as a defensive backstop on the
   file-only path (it should never see a directory path in practice, since
   `applyEditsTransactionally` routes those to the git-transactional branch
   above), preventing any future caller from reintroducing an `EISDIR` crash.
   The decline returns an error `Result` that triggers the aider-text
   fallback, never a crash.
5. Never throws. Any thrown error — including a rejected `dispatchPatch`
   propagating up through `orchestratePatch` (which does not itself guard
   against a rejecting dispatcher) — is converted into an error `Result`, so
   the caller's fallback-to-text-loop contract always holds.

On success + green verification, the phase is done and the text loop is never
entered. On success + red verification, the attempt is treated as if the text
loop's first iteration already ran and failed on verification — state
(`implementation`, `lastError`, `stepCursor`, `prompt`) is pre-populated
exactly as that failure path would leave it, and the loop resumes from its
second iteration, so every existing retry/escalation branch runs completely
unchanged. On ANY structured failure (not-capable, dispatch error, conversion
error, or apply failure), nothing is touched and the loop runs exactly as it
does today.

Within that text loop, each failing verification attempt is classified and
scored by first-failing-gate index (`verification-failure.ts`,
`progress-score.ts`); the most recent non-regressed tree is retained
(`best-so-far.ts`), and an attempt that fails at an earlier gate than the best
is reverted back to it before the next prompt is built. The revert leaves the
real git index at HEAD so best-only files reappear untracked, while `plans/` and
the active plan path are preserved by the clean. Two consecutive identical
failures are detected via a normalized fingerprint (`convergence.ts`) and
short-circuit the remaining local retries into escalation, which keeps its full
budget. Reverts and convergence are reported as `revert-to-best` and
`convergence` progress events; neither fires on a green path, so all-green event
sequences are unchanged.

### Deterministic create→edit coercion and structured-patch prompt guidance

Two defense-in-depth mitigations close a run-to-run instability observed when
the structured path's whole-phase attempt touches a file that ALREADY EXISTS
on disk (e.g. relocated there by an earlier `move` op in the same phase): the
model sometimes emitted a `create` op for that path (declined by the applier
with `"already exists; cannot create"`, forcing a fallback to the flaky
aider-text loop), and sometimes emitted an `edit` op whose `search` anchor was
too narrow (an additive edit that left stale content dangling alongside new
content — a malformed-but-cargo-tolerated result in the observed case).

1. **`coerceCreatesToEdits`** (`ai-system/core/pipeline/steps/coerce-create-to-edit.ts`)
   is a new, deliberately filesystem-aware normalization pass that runs
   between `patchOpsToEdits` (which is filesystem-blind by design) and
   `applyEditsTransactionally` inside `tryStructuredPhase`. It is
   **batch-aware**: rather than checking each edit independently against
   current disk state, it walks the whole-phase batch in order and
   simulates the predicted post-op content of every touched in-workspace
   path, so a `create` op whose target already exists on disk — OR is
   produced (non-empty) by a preceding in-batch `move`/`create` op — is
   deterministically coerced into a whole-file-replace `edit` (`search` =
   the entire predicted file content, `replace` = the create's contents) —
   a string cannot contain two non-overlapping copies of its own entirety,
   so this `search` is guaranteed to match exactly once and the applier's
   edit branch applies it cleanly instead of declining. A `create`
   targeting an EXISTING EMPTY (0-byte) file is left unchanged and instead
   relies on a
   companion relaxation in the applier (`apply-patch-step.ts`): the CREATE
   branch now overwrites an empty existing target instead of declining,
   since an empty file has no content to conflict with. A `create` whose
   target is byte-identical to its contents, or whose path resolves outside
   the workspace, is passed through unchanged in both cases —
   `assertInsideWorkspace` (inside `applyPatch`) remains the SOLE
   path-safety gate; `coerceCreatesToEdits` never performs path-safety
   checks itself, and skips reading the filesystem entirely for any path
   that resolves outside the workspace. The coercion runs BEFORE
   `applyEditsTransactionally`, so the existing transactional apply/rollback
   semantics still fully cover the coerced edits. The in-order predicted-content
   fold that walks the batch now lives in a shared module,
   `ai-system/core/pipeline/steps/predict-batch-state.ts` (exporting
   `resolveInWorkspace`, `createBatchStatePredictor`, and
   `predictBatchStates`), and coerced whole-file-replace edits are tagged
   `wholeFileReplace: true` so that shared fold can seed their predicted
   content deterministically instead of re-detecting the shape heuristically.

2. **`STRUCTURED_PATCH_SYSTEM`** (`ai-system/core/orchestrator/patch-guidance.ts`)
   is a provider-agnostic system prompt now forwarded from
   `tryStructuredPhase` to `orchestratePatch` via `LLMOptions.system` — the
   structured path previously sent NO system prompt at all (unlike the
   aider-text path, which passes `implementSystem`/`buildPatchSystem`). It
   instructs the model to use `edit` for existing files, `create` only for
   genuinely new files, and to make an `edit`'s `search` cover the entire
   region being replaced. This applies to ALL structured-capable providers
   (Anthropic, Copilot).

3. **Apply-time table-header rename anchor expansion** (`expandTableHeaderAnchorAgainstContent`
   in `ai-system/core/pipeline/steps/expand-table-anchor.ts`, invoked from
   `applyPatch` via `options.expandTableAnchors` — see ADR 0004) directly
   targets the narrow-anchor defect that mitigation (2) can only nudge
   against non-deterministically. When a model emits an `edit` whose
   `search` is just a bare TOML table-header line (e.g. `[lints.clippy]`)
   while `replace` is a DIFFERENT table header restructuring it (e.g.
   `[lints]\nworkspace = true`), a naive substitution only replaces the
   header line and leaves the old table's body (its key/value lines)
   dangling in the file, orphaned under whatever header follows — the exact
   malformed-but-cargo-tolerated `[lints]` shape mitigation (2) was written
   to discourage. `expandTableHeaderAnchorAgainstContent` detects this shape
   and deterministically EXPANDS `search` to cover the anchor's full table
   body: it locates the single exact-match header line in the file, then
   scans forward for a FULL-LINE table-header boundary (a genuine next
   header, not a multi-line array element like `[1, 2],` which fails the
   anchored full-line boundary regex) whose stripped table path is NEITHER
   equal to nor a descendant of the anchor's table path — descendant
   sub-tables (e.g. `[lints.clippy]` under a `[lints]` anchor) are INCLUDED
   in the expansion, and the scan runs to EOF (preserving the file's final
   trailing newline) if no such boundary exists. A REPLACE-VS-APPEND
   DISCRIMINATOR guards against over-expansion: when the CANONICAL
   (comment/whitespace-stripped, via `canonicalizeHeader`) leading header
   line of `replace` is EQUAL to the canonical `search` header (an
   append-a-key-to-the-same-table edit), the edit is passed through
   UNCHANGED, since expanding would delete the table body the model intended
   to preserve and append to.

   **CRITICAL: this expansion runs AT APPLY TIME, against the file content
   `applyPatch` just read from disk for that edit — not against a predicted
   approximation computed up front.** (See ADR 0004 for the full history:
   an earlier design ran this pass up front against `predict-batch-state.ts`
   PREDICTED content, which could diverge from the actual on-disk bytes
   `applyPatch` searched, producing an intermittent `"Search anchor not
   found"` apply failure on certain batch shapes — e.g. `move` → an
   append-same-header body mutation → this rename, all in one phase. That
   divergence is now structurally impossible: `expandTableHeaderAnchorAgainstContent`
   is a PURE function operating on an explicit `fileContent` argument, and
   `applyPatch` supplies the SAME bytes it is about to search, reflecting
   every preceding edit/move already applied sequentially earlier in the
   batch.)

   **`expandTableHeaderAnchorAgainstContent` returns `Result<PatchEdit | null,
   AnchorExpansionError>`** (`Result` from `@ai-coding/shared`). The function
   is pure — it never throws and never touches the filesystem. Every non-header
   or non-rename shape (creates, moves, non-header search, append-same-header)
   returns `{ ok: true, value: null }` (meaning: pass the original edit
   through unchanged). But the CONFIRMED-RENAME shape — a canonical bare
   `search` header AND a canonical bare `replace` header that differ — HARD
   DECLINES with `{ reason: "anchor-unexpandable" }` instead of silently
   passing the edit through unchanged when its anchor cannot be uniquely
   resolved against the actual current bytes: either the target's content is
   `null` (known absent — e.g. an edit emitted against a pre-move source
   path), or the canonical header matches zero or more than one line. This is
   a deliberate behavior change from "degrade to pass-through, let the
   applier's own not-found handling catch it" to "fail loudly and
   specifically" for exactly this well-understood defect class. `applyPatch`
   surfaces this as `PatchApplyError.reason: "anchor-unexpandable"`;
   `structured-implement.ts`'s `applyEditsTransactionally` maps it through
   verbatim to the same-named `StructuredDecline.reason` — see "Observable
   structured-patch fallback" below for how `anchor-unexpandable` is treated
   differently from every other decline reason at the
   `verified-implement-step.ts` layer.

   The original batch-level `expandTableHeaderAnchors` function is RETAINED
   as a non-authoritative up-front diagnostic (it loops over
   `predict-batch-state.ts`'s PREDICTED-content fold and delegates each edit
   to `expandTableHeaderAnchorAgainstContent`), but it is **no longer on the
   production correctness path** — `tryStructuredPhase` does not call it.
   Do not rely on its output as what will actually be searched at apply time;
   only the apply-time invocation inside `applyPatch` is authoritative.

4. **`simulatePartialEdits`** (opt-in option on `predictBatchStates` /
   `createBatchStatePredictor`, `ai-system/core/pipeline/steps/predict-batch-state.ts`,
   default `false`) extends the shared predicted-state fold's fifth rule: when
   ON and an edit is a plain partial edit (not move/create/whole-file-replace)
   with a non-empty `search`, the fold reads the current predicted content,
   counts LITERAL occurrences of `edit.search`, and — only when the count is
   EXACTLY 1 — updates the prediction to the post-replace content (using a
   function replacer so a `replace` containing `$&`/`$1` is inserted
   literally, not interpreted as a `RegExp` special replacement pattern).
   **M4 bare-header self-skip guard:** when `canonicalizeHeader(edit.search)`
   is itself a bare table header, the fold explicitly does NOT simulate. This
   option is consumed only by the now-non-authoritative diagnostic
   `expandTableHeaderAnchors` pass described above (opted in via
   `simulatePartialEdits: true`); `coerceCreatesToEdits` never opts in, so its
   behavior is byte-for-byte unchanged by this flag's introduction.

5. **Tolerant anchor matching for paraphrased EDIT search anchors**
   (`matchTolerantAnchor` in `ai-system/core/pipeline/steps/tolerant-anchor-match.ts`,
   invoked from `applyPatch` via `options.tolerantAnchorMatch` — see
   `docs/adr/0005-hardened-tolerant-anchor-matching.md`) targets a DIFFERENT
   defect class than mitigation (3): a model's `search` anchor that is a
   PARAPHRASE of the on-disk bytes — most commonly, comment lines physically
   present on disk but dropped from the anchor. When the exact-match search
   (post table-header expansion) yields zero occurrences, and this option is
   enabled, `applyPatch` retries against a pure, language-agnostic matcher
   that walks the RAW `edit.search` (never the table-expander's derived
   anchor, to avoid stacking two paraphrase-recovery mechanisms on the same
   shape) against the file, absorbing interleaved extra lines but never
   crossing a blank line (the authoritative boundary that prevents overshoot
   into a following blank-separated block) and never relaxing leading
   indentation (kept strict for Haskell/Python safety). A match is accepted
   only when exactly one region resolves; any ambiguity or absence fails
   closed with the existing `PatchApplyError` reasons (`ambiguous` /
   `not-found` — no new reason is introduced). Only `structured-implement.ts`'s
   `applyEditsTransactionally` opts in (`{ expandTableAnchors: true,
   tolerantAnchorMatch: true }`); the aider-text incremental retry loop in
   `verified-implement-step.ts` passes no options and is unaffected. The
   `ANCHOR_DEBUG=1`-gated stderr diagnostic in `apply-patch-step.ts` is
   retained permanently (not a temporary probe) and now also reports the
   tolerant-match outcome.

6. **Uniform-indent hypothesis hint on `not-found` errors**
   (`computeHypothesisHint` in
   `ai-system/core/pipeline/steps/compute-hypothesis-hint.ts`, invoked from `applyPatch`
   in `apply-patch-step.ts`) fires **only on the `not-found` branch** — after
   exact-match and tolerant-match have both declined. It inspects the raw
   `edit.search` string and, when every non-empty line shares an identical
   non-zero leading-whitespace prefix (spaces and/or tabs), appends an
   advisory hypothesis to the error message: that the anchor may be uniformly
   indented relative to the target, and that the applier compares exact leading
   whitespace. This is **diagnostic only** — it does not alter apply behaviour,
   attempt a dedent-and-reapply, or change the `reason` field. The hint is
   deliberately phrased as a hypothesis (not an assertion) because the heuristic
   can produce false positives on legitimately-indented anchors that failed for
   an unrelated reason. No dedent recovery is attempted: this is consistent
   with the language-agnostic strict-indentation invariant enforced by
   mitigations (5) and (4) — a silent dedent in Python/Haskell/YAML would
   produce incorrect indentation. Fires on both the structured and aider-text
   paths since it is a read-only message enrichment on the shared `applyPatch`
   not-found return point.

**Scope note:** mitigation (2) addresses the additive/malformed-edit failure
mode non-deterministically (a prompt nudge, not an applier guard) for the
general case — a generic deterministic guard there would false-positive on
legitimate edits that intentionally retain part of their `search` text
inside `replace`. Mitigation (3) closes the narrow, common, and
deterministically-detectable TOML-table-header-anchor sub-case of that
failure mode outright, so it is NO LONGER out of scope for this
normalization layer. Broader manifest/structural output validity beyond
table-header anchors (e.g. other malformed-but-silently-tolerated shapes)
remains OUT OF SCOPE here and is owned by the separate
structural-assertion-vocabulary plan (`plan:false-green-gate-assert-v1`).
See `docs/adr/0002-structured-create-over-existing-coercion.md` for the full
decision record, including the residual risk and the
**live-reverification** gate: because the runner's green unit tests prove
wiring only (not live tool adherence), this change must be treated as
PROVISIONAL until a human/coordinator re-runs the live Copilot forced-tool
structured path (parlang plan-cycle, profile `copilot-default`) and confirms
`emit_patch` still fires and applies correctly WITH the new system prompt
present. See `docs/adr/0003-anchor-unexpandable-hard-abort.md` for the
`anchor-unexpandable` hard-abort decision record, and
`docs/adr/0004-apply-time-table-header-anchor-expansion.md` for why table-header
rename anchor expansion moved from an up-front prediction-based pass to an
apply-time, on-disk-bytes pass (closing a predicted-vs-disk anchor divergence
that could otherwise produce an intermittent `"Search anchor not found"`
apply failure on certain batch shapes). See
`docs/adr/0005-hardened-tolerant-anchor-matching.md` for the blank-line-bounded,
indentation-preserving, fail-closed tolerant anchor matcher (mitigation (5)
above) and the per-iteration fresh-read invariant it depends on.

### Patch header normalisation and the tolerant-match deletion guard

`parsePatch` skips prose only before the first block; after a block has been
parsed, a line not directly followed by a `<<<<<<< SEARCH` or
`<<<<<<< MOVE` marker is a missing-marker parse error that names the line.
`normalizePatchHeader` strips a leading code fence with an optional language
tag, a leading `//`, `#` or `--` comment prefix, and surrounding backticks
from the line directly before a marker. A header that is empty, a bare
language tag, or still contains a backtick or whitespace is a retryable parse
error, so a fence-glued header can never create a directory named after the
fence. On the structured path, a tolerant anchor match that would delete a
line absent from the replacement is declined unless that line is a comment
for the file's language (see ADR 0005, amendment).

### Observable structured-patch fallback (`patch-path` progress event)

Every non-error outcome of `tryStructuredPhase` (declined or applied) is now
attributed with a machine-readable reason rather than an opaque `Error`, and
surfaced through the `--verbose` progress feed, so the choice between the
structured `emit_patch` path and the incremental aider-text loop is never
silent:

- `StructuredDeclineReason` and `StructuredPatchReason` live in
  `ai-system/shared/event-types.ts` (the zero-import graph root) as bare
  string-literal unions — `not-capable-text-mode`, `not-capable-no-dispatch-patch`,
  `dispatch-error`, `conversion-failed`, `apply-failed`, `directory-declined`,
  `threw`, `verification-red-after-structured`, and `anchor-unexpandable` (all
  declines), plus `structured-applied` (the honest phase-succeeded-via-structured
  marker). `tryStructuredPhase` returns `Result<"applied", StructuredDecline>`,
  where `StructuredDecline` pairs a `StructuredDeclineReason` with a
  human-readable `message`. `anchor-unexpandable` signals a confirmed
  table-header rename anchor (see mitigation 3 above) that
  `expandTableHeaderAnchorAgainstContent` could not uniquely resolve against
  the actual on-disk bytes at apply time — the caller
  (`verified-implement-step.ts`) treats this ONE reason specially: see the
  hard-abort branch below.
- `orchestratePatch()`'s `not-capable` outcome carries its own two-value
  `reason: "text-mode" | "no-dispatch-patch"`, discriminating a text-mode
  model-ID from a structured-capable model whose resolved dispatcher lacks a
  `dispatchPatch` channel — previously collapsed into a single
  undifferentiated `{ kind: "not-capable" }`.
- `ai-system/core/pipeline/progress.ts` defines a `patch-path` `ProgressEvent`
  variant (`{ kind: "patch-path"; phase; step?; path: "structured-applied" |
  "fell-back-to-text" | "structured-aborted"; reason: StructuredPatchReason }`),
  rendered by `formatProgressEvent` alongside the other event kinds. The
  `structured-aborted` path renders as `Phase ${phase}  structured patch
  ABORTED (${reason})`, and (like `fell-back-to-text`) appends `: ${detail}`
  when a non-empty `detail` is present.
- `createVerifiedImplementStep` (`verified-implement-step.ts`) emits exactly
  three honest `patch-path` events at the structured/text decision point:
  1. `path: "structured-applied"`, `reason: "structured-applied"` — ONLY after
     the structured patch applies AND verification goes green (the phase is
     done; the text loop is never entered).
  2. `path: "fell-back-to-text"`, `reason: "verification-red-after-structured"`
     — the structured patch applied but verification failed, so the text loop
     resumes from its second iteration (the ambiguous case this feature exists
     to disambiguate: the model DID emit valid structured ops, but the result
     didn't verify).
  3. For every OTHER decline reason EXCEPT `anchor-unexpandable`:
     `path: "fell-back-to-text"`, `reason: structuredResult.error.reason` — the
     structured attempt declined outright, and the text loop runs from the
     start.
  4. **`anchor-unexpandable` HARD-ABORTS instead of (3):** when
     `structuredResult.error.reason === "anchor-unexpandable"`, the step emits
     `path: "structured-aborted"`, `reason: "anchor-unexpandable"`, `detail:
     structuredResult.error.message`, then returns a loud, named error
     `Result` (`Phase ${n} aborted: structured patch declined with
     anchor-unexpandable (no aider-text fallback): ${message}`) WITHOUT
     entering the aider-text retry loop at all. Per `phase-runner.ts`, a
     returned error `Result` from a step is terminal — there is no outer
     per-step retry that re-invokes the step. This is the one reason
     considered well-understood enough that silently degrading to the
     text-loop risks reproducing the exact dangling-table-body defect
     `expandTableHeaderAnchors` exists to prevent; every OTHER decline reason
     (`apply-failed`, `directory-declined`, `dispatch-error`,
     `conversion-failed`, `threw`, the two not-capable reasons) keeps the
     historical text-loop fallback unchanged.

Every structured decline now surfaces a diagnostic detail in the verbose
feed: the `fell-back-to-text` progress line forwards
`structuredResult.error.detail ?? structuredResult.error.message`, so an
`apply-failed` (or `conversion-failed`, `threw`, `directory-declined`)
fallback appends its underlying error message as a `: <detail>` suffix after
the reason — e.g. `(apply-failed): Failed to apply structured patch to
"crates/parlang/Cargo.toml": File "crates/parlang/Cargo.toml" already
exists; cannot create`. The `dispatch-error` reason keeps its dedicated
transport-failure detail (derived from the dispatch error's cause, e.g.
`ECONNREFUSED`); every other `patch-path` line — including
`structured-applied` — renders exactly as before, with no trailing detail.

This is **observability only** — none of these three emission points change
which branch executes; they report a decision that was already being made
silently.

### Structured-path output budget and cause rendering

`tryStructuredPhase` sends the same output-token budget as the text loop
(`maxTokens: resolveMaxOutputTokens(process.env)`), so Copilot receives an
explicit `max_tokens` instead of the provider default. A declined dispatch
renders its `cause` through `describeCause`: an `Error` contributes its
message, a plain object with a string `message` (such as `PatchOpsParseError`)
contributes that message, and anything else is rendered as bounded JSON, so
the `--verbose` feed never shows `[object Object]`. `STRUCTURED_PATCH_SYSTEM`
also tells the model that a wider outer fence around an instruction block is
not content and that inner fence backtick counts must be reproduced exactly.

### Per-backend implementations

- **Anthropic** (`anthropic-dispatcher.ts`) — forces a single `tool_choice`
  naming `emit_patch`, with `input_schema: PATCH_OPS_JSON_SCHEMA`. The
  response's `content` array is a `text | tool_use` discriminated union;
  `dispatchPatch` selects the `tool_use` block by name (never assumes
  position — a response may contain both a text and a tool_use block), treats
  `stop_reason === "max_tokens"` as an unrecoverable truncation (never
  attempts to parse partial JSON), and passes the tool_use block's `input`
  (already a parsed object) through `parsePatchOps`.
- **Copilot** (`copilot-dispatcher.ts`) — forces the same `emit_patch` call via
  OpenAI-shaped `tools`/`tool_choice` (`function.parameters:
  PATCH_OPS_JSON_SCHEMA`), reusing the exact auth path `dispatch()` uses
  (direct `GITHUB_COPILOT_TOKEN` Bearer, honest `User-Agent`,
  `X-GitHub-Api-Version` header). Unlike Anthropic's pre-parsed `input`,
  Copilot's `tool_calls[0].function.arguments` is a JSON-encoded **string**
  that must be `JSON.parse`d (never throws; a malformed string is a Result
  err) before `parsePatchOps` validates it. **Empirically confirmed against
  live Copilot** — see `docs/adr/0001-copilot-structured-patch.md` and
  `scripts/probe-copilot-toolcalls.ts` — the proxy reliably honors forced
  `tool_calls` and returns schema-valid arguments.
- **Ollama, OpenCode Zen, Bedrock** — not yet wired to a `dispatchPatch`
  implementation; all three remain on the `"text"` default (unchanged
  aider-text path). Ollama's constrained-decoding `format` field and Zen's
  best-effort JSON mode are planned; Bedrock shares Anthropic's `tool_use`
  seam and can be folded in later as a one-file mirror of the Anthropic
  implementation.

### Empty completions are transient

A provider reply that succeeds at the HTTP level but carries no usable text
(no `choices` field, an empty `choices` array, or a message without text
content) is returned as an `EmptyCompletionError`
(`src/errors/classify-error.ts`). Its name is in the transient set of
`classifyError`, so `orchestrate` retries it once with backoff and the
verified-implement loop keeps it retry-eligible (local retry and escalation)
instead of fail-fasting it as a logic error. The Copilot message says
`no choices`, or `no text content (tool_calls present)` when the text reply
carried only tool calls, and adds `finish_reason`, the `usage` token counts
when present, and the prompt length in characters. Non-ok Copilot responses
read `Copilot returned <status> (prompt <N> chars): <body>`. There is no
separate consecutive-empty cap; retries stay within the existing budget.

### Empty completions on the other backends

The Anthropic, Bedrock and OpenCode Zen dispatchers return the same
`EmptyCompletionError` when a reply carries no text. Their messages keep the
`no content` substring and add the provider's `stop_reason` (Anthropic,
Bedrock) or `finish_reason` (Zen) plus the prompt length in characters.
Non-ok Anthropic and Zen responses read
`<Provider> returned <status> (prompt <N> chars): <body>`. An absent Zen
`choices` field no longer throws a `TypeError`. Success-path prompt-size
telemetry needs a ledger schema change and is deferred.

### Verification status

The dual path has been verified two ways so far:

1. **Plumbing verification** (real filesystem, real
   `createVerifiedImplementStep`/`applyPatch`/`orchestratePatch` chain, fake
   dispatcher standing in only for the network call) — covers
   structured-green, structured-red-then-fallback, partial-apply rollback,
   and not-capable-model-unaffected scenarios. All passed.
2. **Live end-to-end verification against Copilot** — a real network call
   through the real `CopilotDispatcher.dispatchPatch`, driving the real
   `createVerifiedImplementStep`, successfully created and verified a file via
   the structured whole-phase path (confirmed by the step's own output
   string: `"Verified implementation via structured whole-phase patch"`).

Live end-to-end verification against **Anthropic** is still outstanding
(requires `ANTHROPIC_API_KEY` in a session that has it) — the code path is the
same shape already proven live for Copilot, but Anthropic's forced
`tool_choice` behavior has only been confirmed via the plumbing-level dry run,
not a live call.
