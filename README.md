# ai-coding

A TypeScript monorepo for an AI coding OS that routes requests to different LLM models based on
task type and runs multi-step agent pipelines for planning, implementing, and verifying code.

## Architecture

- **Model profiles** -- named configurations mapping semantic roles (planner, implementer,
  debugger, fixer…) to model IDs. Default: `copilot-default` (all roles → GitHub Copilot's
  Claude Sonnet 5, internal id `copilot/claude-sonnet-5`; the `fixer` role escalates to the more
  capable `copilot/claude-sonnet-5.5`). Other built-in profiles: `local` (all roles → `gemma4:26b` via local
  Ollama; no cloud dependencies or API tokens required), `hybrid` (mixes Copilot and Ollama per
  role), `anthropic-sonnet` (all roles → `claude-sonnet-5` via the native Anthropic Messages
  API; requires `ANTHROPIC_API_KEY`), `bedrock-sonnet` (all roles → Claude Sonnet on Amazon
  Bedrock via the InvokeModel API; requires `AWS_BEDROCK_INFERENCE_PROFILE_ARN` and AWS
  credentials resolved through the AWS SDK's default provider chain, e.g. `aws sso login` +
  `AWS_PROFILE`), and `opencode-free` (all roles → a free OpenCode Zen model via the
  OpenAI-compatible chat/completions endpoint; requires `OPENCODE_ZEN_API_KEY` and
  `OPENCODE_ZEN_MODEL`, e.g. `deepseek-v4-flash-free` -- swapping the free model when it
  rotates out is a one-line `OPENCODE_ZEN_MODEL` change).
- **Structured patch output** -- capable backends (currently Copilot's
  `copilot/claude-sonnet-5`, confirmed live; Anthropic's
  `claude-sonnet-5`, confirmed via dry run) emit **whole-phase structured
  patches** (typed create/edit/move ops via a forced tool call) instead of
  free-text SEARCH/REPLACE, applied transactionally with automatic rollback on
  partial failure. Every other model is unaffected and keeps using the
  existing aider-style text patch path, which also remains the automatic
  fallback if a structured attempt fails for any reason. See
  [`docs/architecture.md`](docs/architecture.md#structured-patch-output-contract)
  for the full design.
- **Pipelines** -- plan-file driven workflows that implement steps, write files, verify with the
  language toolchain, retry locally, escalate fixes when needed, and commit each successful phase.
  `plan-cycle` auto-routes each touched file to a toolchain (rust, typescript, python, cpp,
  haskell, julia, nix, shell) based on what's available in the workspace's devShell
  (`flake.nix`); files with no matching or available toolchain are edit-only.
- **Scaffold pipelines** -- generate new Rust and C++ projects including a `flake.nix` dev shell
  and a lightweight `AGENTS.md` with build commands and a language-skill reference
- **Codebase indexer** -- indexes git repositories into a local LanceDB vector store using
  tree-sitter WASM chunking and Ollama embeddings, enabling semantic code retrieval across
  sessions. See [`docs/codebase-indexer.md`](docs/codebase-indexer.md) for full documentation

---

## Configuration

---

### Monorepo path (required for global OpenCode integration)

When invoking pipelines from a different project directory via OpenCode's slash
commands or the custom tool, the pipeline CLI needs to know where the
`ai-coding` monorepo lives.

If you use **Home Manager**, `AI_CODING_MONOREPO` is set automatically in
`home.sessionVariables` to the Nix store path of the built ai-coding package.
No manual export or local clone is needed.

For non-Home-Manager setups, set it to the absolute path of your local clone:

```bash
export AI_CODING_MONOREPO=/path/to/ai-coding
```

If the variable is not set, the slash commands will silently fail and the
custom tool will return an explicit error message.

---

### Output token budget (optional)

The implement/fix steps request up to 16,384 output tokens per attempt by
default. Override this with the `AI_CODING_MAX_OUTPUT_TOKENS` environment
variable, set to a positive integer:

```bash
export AI_CODING_MAX_OUTPUT_TOKENS=32000
```

Any missing, zero, negative, fractional, or non-numeric value falls back to the
16,384-token default.

### Retry context budget (optional)

The baseline project-file context in implement and retry prompts is capped at
120,000 characters in total (40,000 per file). Override the total with the
`AI_CODING_CONTEXT_CHAR_BUDGET` environment variable set to a positive integer,
for example `export AI_CODING_CONTEXT_CHAR_BUDGET=200000`. Any missing, zero,
negative, fractional, or non-numeric value falls back to the default.

---

### Dispatch timeouts (optional)

Each model dispatch attempt (including the single transient retry and the
structured-patch attempt) runs under a deadline. On expiry the attempt is
aborted and surfaced as a transient `TimeoutError`. Local Ollama dispatches
default to 15 minutes; cloud dispatches default to 5 minutes. Override the
deadline for all providers with `AI_CODING_DISPATCH_TIMEOUT_SECONDS`, a
positive integer number of seconds:

```bash
export AI_CODING_DISPATCH_TIMEOUT_SECONDS=120
```

Any missing, zero, negative, fractional, or non-numeric value falls back to the
per-provider default. Before the transient retry, a full-jitter backoff of up
to one second is awaited.

---

### Edit-scope guard (optional opt-out)

When applying a patch, the pipeline runs a conservative apply-time guard that
rejects a SEARCH/REPLACE edit which would silently destroy existing content:
an elision placeholder such as `// ... existing code ...`, a non-ASCII comment
line substituted for an invented placeholder, or an echo of the internal
`[ai-coding: truncated ...]` retry-context marker. A rejected patch is retried
with the reason fed back to the model, so correct edits are unaffected.

A non-ASCII comment rewrite is treated as intended when the plan's step bodies quote both the old
line and every newly introduced same-family comment line verbatim. The rejection message also
lists allowed alternatives: delete the line plainly, retain a non-ASCII character, or use a
different comment family.

In the rare case where the guard blocks a legitimate edit and the model cannot
get past it, disable the entire guard for a run:

```bash
export AI_CODING_EDIT_SCOPE_GUARD=off
```

Any other value (including unset) leaves the guard enabled.

---

### Rust gate wrapper (optional)

Rust plan-cycle gates run against the whole cargo workspace (`cargo check
--workspace --all-targets`, `cargo clippy --workspace --all-targets`, `cargo
test --workspace`, `cargo tarpaulin --workspace`). To run those cargo gates
under a containment wrapper such as a memory-capped systemd scope, set
`AI_CODING_RUST_GATE_WRAPPER` to a non-blank string:

```bash
export AI_CODING_RUST_GATE_WRAPPER="systemd-run --user --scope -p MemoryMax=8G -p MemorySwapMax=0"
```

The value is split on whitespace into argv tokens (no quoting support) and
prepended to every cargo gate command, after any `nix develop --command`
prefix. Unset or blank is a no-op; macOS has no `systemd-run`.

---

## Running pipelines

```bash
bun run pipeline <name> <workspace> [--plan <file> | --input "request text"] [--max-retries <n>] [--profile <name>] [-v | --verbose] [--parse-only] [--sandboxed]
bun run pipeline doctor [--sandboxed]
```

| Pipeline name     | Steps                                                                  | Language(s)   |
|-------------------|-------------------------------------------------------------------------|---------------|
| `plan-cycle`      | unattended plan execution with memory tracking and resumable failures  | rust, typescript, python, cpp, haskell, julia, nix, shell (auto-routed per file from the workspace's devShell) |
| `scaffold-rust`   | cargo init → generate flake.nix → write files → write AGENTS.md         | Rust          |
| `scaffold-cpp`    | generate files → write files → cmake configure → write AGENTS.md       | C++           |

Each phase's toolchain is auto-detected per file from the workspace's devShell (`flake.nix`) —
there is no language selection flag or directive. A file with no available toolchain in the
devShell (e.g. no `cargo` present) or no matching toolchain at all (e.g. `.md`/`.json`) is
treated as edit-only. See [`docs/plan-cycle-languages.md`](docs/plan-cycle-languages.md) for the
full per-language toolchain reference and Nix flake dev-shell prerequisites.

`-v` / `--verbose` streams a live per-phase/step progress feed (start, finish, retry, failure) to
**stderr** while a plan-cycle run executes, using nerd-font glyphs and color on a TTY (plain ASCII
otherwise, and honoring `NO_COLOR`). Off by default — the normal end-of-run summary on stdout is
unchanged either way.

`--parse-only` parses the plan file and prints a structured summary, then exits without running any
pipeline step. Useful for validating plan syntax before committing to a full unattended run. Exit
code 0 on a valid plan, non-zero on a parse error.

`--dry-run` is a superset of `--parse-only`: it validates the plan, runs read-only preflight
checks, and prints the predicted run shape, without dispatching to any model or mutating the
working tree. Preflight reports plan defects (a missing `Assert:` path, a delimiter-wrapped commit
message, an elided anchor, a step naming no file) and aborts with exit code 3 on any error; a
delimiter-wrapped commit subject is normalized away so it never reaches git history. Preflight
also simulates OLD/NEW edit pairs in memory to find unresolved or ambiguous anchors, checks them
against the edit-scope guard, and lints fragile or unsourced `Assert:` needles. These checks are
WARN severity; with `--strict`, preflight warnings are promoted to errors.

`--sandboxed` runs pipeline steps inside a sandboxed environment (restricted `nix develop` shell
with network access disabled). Individual steps opt in to sandbox enforcement; steps that do not
support sandboxing are unaffected.

**Pre-progress failure guarantee:** any input or environment error (bad plan file, wrong branch,
missing env var, unreachable Ollama) is always reported on **stderr** with a non-zero exit code,
even before the progress feed starts. No failure is ever silently swallowed.

### Doctor subcommand

```bash
bun run pipeline doctor
bun run pipeline doctor --sandboxed
```

Runs a self-diagnostic that dynamically imports every entrypoint module and reports any that fail
to load. Does not require a workspace argument, does not invoke any dispatcher, and does not
require network access or valid API tokens. Use it to verify the installation is intact after
`home-manager switch` or a dependency update. Exit code 0 when all checks pass, exit code 3 when
any check fails.

## Codebase indexer

Index a git repository for semantic code search:

```bash
# Via bun run (from the ai-coding monorepo directory)
bun run index-codebase <repo-path> [--force] [--ttl <days>] [--exclude <glob>]
bun run index-codebase --purge-repo <path>   # remove a specific repo (no Ollama needed)
bun run codebase-retrieval <query> [--workspace <path>] [--limit <n>] [--no-refresh]
```

Exclude files from vectorization with a root-level `.ai-coding-ignore` file
(gitignore syntax) — excluded files stay tracked in git and browsable, only
the vector index skips them. Exempt files from TTL purge with a root-level
`.ai-coding-keep` file. See
[`docs/codebase-indexer.md#ignore--keep-filters`](docs/codebase-indexer.md#ignore--keep-filters)
for full syntax and precedence rules.

If the shell wrappers are installed via Home Manager (`home-manager switch`),
you can run from any repository directory without referencing the monorepo:

```bash
# From inside any git repo
index-codebase              # index current directory
index-codebase --force      # force full re-index
index-codebase --purge-only          # purge stale rows only (no Ollama needed)
index-codebase --purge-repo /old/repo  # remove a specific repo (no Ollama needed)

codebase-retrieval "my query"              # search current repo
codebase-retrieval "my query" --no-refresh # skip incremental re-index
```

Requires Ollama running locally with the `nomic-embed-text` model:

```bash
ollama serve
ollama pull nomic-embed-text
```

See [`docs/codebase-indexer.md`](docs/codebase-indexer.md) for full CLI reference,
environment variables, and language support.

### Examples

```bash
# Scaffold a new Rust project
mkdir /tmp/my-rust-project
bun run pipeline scaffold-rust /tmp/my-rust-project

# Scaffold a new C++ project
mkdir /tmp/my-cpp-project
bun run pipeline scaffold-cpp /tmp/my-cpp-project

# Run an unattended plan-cycle
bun run pipeline plan-cycle ./my-project --plan ./plans/feature.md

# Run a polyglot plan (each touched file is auto-routed to its own toolchain)
bun run pipeline plan-cycle ./my-project --plan ./plans/rate-limit.md

# Run on native Anthropic Claude Sonnet (native Messages API; recommended for larger multi-file phases)
ANTHROPIC_API_KEY=sk-ant-... bun run pipeline plan-cycle ./my-project --plan ./plans/feature.md --profile anthropic-sonnet

# Run on Claude Sonnet via Amazon Bedrock (InvokeModel API; uses AWS SSO / credential chain)
aws sso login --profile my-company-profile
export AWS_PROFILE=my-company-profile
export AWS_BEDROCK_INFERENCE_PROFILE_ARN=arn:aws:bedrock:eu-west-1:123456789012:application-inference-profile/abc123
bun run pipeline plan-cycle ./my-project --plan ./plans/feature.md --profile bedrock-sonnet
```

All shell steps are nix-aware: if a `flake.nix` is detected in the workspace, commands are
wrapped in `nix develop --command`.

Pipelines require **Ollama** running locally with the required model:

```bash
ollama serve
ollama pull gemma4:26b       # required for the local profile (default)
ollama pull nomic-embed-text  # required for codebase indexing and skill retrieval
```

---

## Unattended Plan Cycle (`plan-cycle`)

The `plan-cycle` pipeline executes multi-phase, **multi-language** plans **unattended** with
automatic repair, memory tracking, and resumable failures. It is designed for CI/CD workflows and
autonomous agent execution. Each phase's toolchain is auto-routed per touched file from the
workspace's devShell — there is no way to force a specific language.

### Key Features

- **Unattended execution**: Runs all phases without human intervention
- **Multi-language**: auto-routes each touched file to a toolchain (rust, typescript, python, cpp,
  haskell, julia, nix, shell) based on what's available in the workspace's devShell
  (`flake.nix`). Files with no matching or available toolchain (e.g. `.md`/`.json`) are
  edit-only.
- **Automatic repair**: Retries failed steps locally with diagnostics; escalates to the fixer
  role if needed
- **Memory tracking**: Stores phase context and completion status for resumability
- **Resumable failures**: Exit code 2 indicates a phase exhausted its repair budget but can be resumed
- **Branch enforcement**: Must run on a dedicated feature branch (not main/master/develop)
- **Fatal coverage gate**: Rust only — coverage threshold is enforced; failures block the phase
- **Baseline-green precondition**: Nix and Shell run their whole-repo validator (`nix flake check`,
  `shellcheck`) once on the untouched tree before any implementation attempt; a pre-existing
  failure is an environment error (exit 3), not a retryable phase failure
- **Verbose progress feed**: `-v` / `--verbose` streams phase/step start, finish, retry, and
  failure events to stderr as the run executes; silent by default. A phase abort restores the
  working tree to the pre-phase HEAD; if that restore itself fails, a `restore-failed` event
  is emitted to the feed rather than failing silently.
  During retries the feed also surfaces `revert-to-best` (the working tree was
  reverted to an earlier attempt that failed at a later gate) and `convergence`
  (two consecutive identical failures triggered an early escalation) events.
- **Plan-file preservation**: during a working-tree restore (`git clean -fd`), files under
  `plans/` are always excluded from removal. When `--plan <file>` points to an explicit path
  outside `plans/`, that path is also excluded. This ensures the active plan file survives a
  phase abort so the next resume invocation can still read it.

### Usage

```bash
# Run from a feature branch (required)
git checkout -b feat/my-feature

# Execute a plan (each touched file is auto-routed to its own toolchain)
bun run pipeline plan-cycle ./my-project --plan ./plans/feature.md

# Execute a Rust plan
bun run pipeline plan-cycle ./my-rust-project --plan ./plans/feature.md

# Execute with a live progress feed on stderr
bun run pipeline plan-cycle ./my-project --plan ./plans/feature.md --verbose

# Exit codes:
#   0 = all phases passed
#   2 = phase exhausted repair budget (resumable — run again to continue)
#   3 = input/environment error (bad plan, wrong branch, missing toolchain, baseline check failure)
```

### Plan File Format

Create a plan file with phases and steps. A `Coverage:` directive is optional per phase:

```markdown
# Feature: Add authentication module

## Phase 1: Create auth module

Commit message: feat: add auth module structure

### Step 1: Create auth module

Create src/auth/mod.rs with basic module structure.

### Step 2: Add login function

Add a login function to src/auth/mod.rs.

## Phase 2: Add tests

Commit message: feat: add auth tests
Coverage: 85%

### Step 1: Add unit tests

Add comprehensive unit tests to src/auth/mod.rs.
```

Each phase is committed separately with a `Phase: N` trailer for resume tracking.

### Structural Assertions (`Assert:`)

A phase may optionally declare `Assert:` directives (alongside `Commit message:`
and `Coverage:`) to encode machine-checked, author-declared invariants about
the final state of the workspace. Seven grammars are supported:

```
Assert: contains <path> :: <needle>
Assert: not-contains <path> :: <needle>
Assert: exists <path>
Assert: not-exists <path>
Assert: matches <path> :: <regex>
Assert: toml-keys <path> :: <dotted.table> :: key1,key2,key3
Assert: test <path>
```

The ` :: ` separator splits the path from the needle (or regex) for the
content-checking verbs; the needle/regex may itself contain spaces (only the
*first* ` :: ` is treated as the separator).

`contains`/`not-contains` are plain substring checks. `matches` instead
checks the file's content against an anchored-capable regular expression
(compiled with `new RegExp`), so a plan author can express exact structural
invariants that a substring `contains` cannot — e.g. "this table has
*exactly* this one key" — closing the false-green loophole where unrelated
surrounding content still happens to satisfy a plain substring needle. A
missing/unreadable file, or an invalid regex, is a FAILURE for `matches`,
never a silent pass.

`toml-keys` goes further for TOML files specifically: it parses the file
in-process via `smol-toml`, walks the dotted table path (e.g.
`lints.workspace`), and checks that the table's keys are set-equal to the
comma-separated key list — a superset, a subset, or a missing table all
FAIL; only an exact key-set match passes. This closes the loophole a plain
substring or regex check on raw TOML text cannot: distinguishing "this table
has exactly these keys" from "this table has these keys plus others" (a
superset would still satisfy a substring/regex check). A table segment that
resolves to an array, a primitive, or a TOML datetime (parsed as a JS `Date`)
is a descriptive FAILURE, never a throw. Note the accepted limitation: a
table that exists but has zero keys cannot be expressed by this grammar
(empty-keys is rejected at parse time) — that check is out of scope.

A missing/unreadable file is also a FAILURE for `not-contains` (as well as
`contains`) — absence of a needle cannot be proven for a file that cannot be
read.

Assertions are **runner-enforced**: they are checked by the pipeline itself
after the phase's verification (build/test/lint) succeeds and *before* the
phase commits. A violated assertion fails the phase with a non-zero exit and
**no commit is made** — the branch is left exactly as-is for inspection.
This closes a "false-green" failure mode where a phase's toolchain passes
even though the phase's intended edits never actually landed.

Plans with no `Assert:` lines are entirely unaffected — the feature is fully
backward compatible.

### Verification-only phases

Use `Mode: verify-only` in a phase that should validate existing state without asking
the model to edit files. Place it alongside the phase's `Commit message:` and
`Assert:` directives. The phase must include at least one assertion; it runs those
assertions only, is exempt from the net-change gate, and creates no commit. Its
zero-step verification-only shape is visible through `--parse-only`, so plan authors
can validate it before running the plan.

Worked example — a documentation phase asserting that its own directive name
made it into the README it just edited:

```markdown
## Phase 5: Documentation

Commit message: docs: document the Assert directive
Assert: contains README.md :: Assert:

### Step 1: ...
```

### Resume Workflow

If a phase fails and exhausts its repair budget (exit code 2):


```bash
# Fix the issue manually or wait for the next retry
# Then resume from where it left off
bun run pipeline plan-cycle ./my-project --plan ./plans/feature.md

# The pipeline detects the last completed phase and skips to the next one
# No need to manually reset or specify a starting phase
```

The resume mechanism uses git commit trailers (`Phase: N`) to detect the last completed phase.
If the working directory is dirty, the pipeline resets to the last phase commit before resuming.

### Memory Client Integration

Phase context and completion status are stored in a two-tier memory system (Synapse + Cortex)
via the Cerebrum MCP server. This enables:

- **Phase tracking**: Each phase stores its context (number, title, commit message, step count)
- **Completion tracking**: Completion status with timestamp and steps completed
- **Resumability**: Memory is consulted during resume to understand prior progress
- **Salience-based prioritization**: Phase context (0.8) and completion (0.9) are high-priority

Memory is optional — if the Cerebrum server is unavailable, the pipeline continues with
git-based resume only.

### Exit Code Contract

| Exit Code | Meaning | Action |
|-----------|---------|--------|
| 0 | All phases passed | Feature is complete |
| 2 | Phase exhausted repair budget | Fix the issue and run again to resume |
| 3 | Input/environment error (incl. baseline check failure) | Fix the error and retry |

### Troubleshooting

**"Error: plan-cycle must run on a dedicated feature branch"**
- You are on main, master, or develop
- Create a feature branch: `git checkout -b feat/my-feature`

**"Phase N uses unregistered language"**
- The toolchain auto-routed from the workspace's devShell doesn't match a known toolchain
- See [`docs/plan-cycle-languages.md`](docs/plan-cycle-languages.md)

**"Baseline check failed... before any implementation attempt"**
- Nix or Shell phase — the whole-repo validator was already failing before this run started
- Fix the pre-existing issue directly, then re-run

**"Phase exhausted repair budget (exit code 2)"**
- The phase failed after local retries and fixer escalation
- Review the error message and fix the issue manually
- Run the pipeline again to resume from the next phase

**"Coverage gate failed"** (Rust only)
- Test coverage is below the threshold (default 90%)
- Add more tests or adjust the `Coverage:` directive in the plan file
- See [`docs/plan-cycle.md`](docs/plan-cycle.md) for coverage directives

See [`docs/plan-cycle.md`](docs/plan-cycle.md) for full documentation and
[`docs/plan-cycle-languages.md`](docs/plan-cycle-languages.md) for the per-language toolchain
reference and Nix flake dev-shell prerequisites.

---

## OpenCode integration

Pipelines can be invoked directly from the OpenCode TUI in two ways.

### Slash commands (explicit)

Type a slash command in the TUI to run a pipeline. The pipeline output is fed
back to the LLM, which summarises what happened.

| Command | What it does |
|---------|-------------|
| `/scaffold-rust <path>` | Scaffold a Rust project with Nix flake |
| `/scaffold-cpp <path>` | Scaffold a C++ project with CMakeLists.txt and Nix flake |
| `/pipeline <name> <path> [--input "..."]` | Run any pipeline by name |

Examples:

```
/scaffold-rust /tmp/my-rust-project
/scaffold-cpp /tmp/my-cpp-project
/pipeline plan-cycle ./my-project --plan ./plans/feature.md
```

Command files are deployed globally to `~/.config/opencode/commands/` via Home Manager.
Add new ones in `~/Projects/home-manager/opencode/commands/` and run `home-manager switch`.

---

### Custom tool (conversational)

A custom tool deployed globally at `~/.config/opencode/tools/pipeline.ts` via Home Manager lets the LLM call
pipelines autonomously during a conversation. Instead of typing a slash command,
describe your intent naturally:

```
Scaffold me a new Rust project at /tmp/my-rust-project
```

OpenCode will call the `pipeline` tool with `name="scaffold-rust"` and
`workspace="/tmp/my-rust-project"` and report the result.

The tool accepts all registered pipeline names (`plan-cycle`,
`scaffold-rust`, `scaffold-cpp`) and an optional `input`/`plan` argument for
`plan-cycle` runs.

### Using a file as pipeline input

Instead of typing a request inline, you can point the pipeline at a file
containing the plan or instructions. Three approaches work today -- no code
changes required.

**1. `@` file reference (simplest)**

OpenCode automatically injects the contents of any `@`-referenced file into
the prompt. Works in both slash commands and conversational messages:

```
/pipeline scaffold-rust /tmp/my-project --input "@docs/my-plan.md"
```

```
Scaffold a Rust project at /tmp/my-project, using the plan described in @docs/my-plan.md
```

**2. Shell substitution in a slash command**

Use the `!`command`` syntax to inject file contents at invocation time, before
the LLM sees the prompt:

```
/pipeline scaffold-rust /tmp/my-project --input "!`cat docs/my-plan.md`"
```

**3. Conversational -- ask the LLM to read first (most natural)**

Just describe intent. OpenCode's built-in `read` tool handles the file, and the
LLM passes the content to the `pipeline` tool automatically:

```
Read the instructions in docs/scaffold-plan.md and scaffold a Rust project
at /tmp/my-project following those instructions.
```

> **Which to use:** Option 3 is the most natural for general use. Options 1 and
> 2 give more direct control over exactly what text reaches the `--input` flag.

---

## Skills

OpenCode agents use the `skill-retrieval` tool to load curated instructions
from SKILL.md files. Skills are auto-selected based on the task type
(action) and project language (workspace type).

| Category | Skills |
|----------|--------|
| Task skills | `programmer`, `debugger`, `architect`, `explorer`, `analyst`, `reviewer`, `tester` |
| Language skills | `rust`, `cpp` |
| Utility skills | `context-audit` |

Task and language skills are auto-injected for matching sessions. Utility skills
are loaded on demand when the agent recognises the user's intent.

See [`docs/skills.md`](docs/skills.md) for the full architecture, routing
tables, and API reference. See [`docs/context-audit.md`](docs/context-audit.md)
for the context audit skill reference.

---

## Strict mode and degradation

### `--strict` flag

Pass `--strict` to the pipeline CLI to opt into stricter structured-patch behaviour:

```bash
bun run pipeline plan-cycle ./my-project --plan ./plans/feature.md --strict
```

By default, when the structured whole-phase patch path declines with a `dispatch-error` or
`conversion-failed` reason, the pipeline degrades gracefully to the aider-text retry loop and
the run continues. Under `--strict`, those two decline classes are instead routed through a
non-resumable phase hard-fail (exit code 3), making structured-patch failures visible immediately
rather than silently falling back.

All other structured-patch decline reasons (`not-capable-text-mode`, `not-capable-no-dispatch-patch`,
`apply-failed`, `verification-red-after-structured`, etc.) always fall back to the text loop
regardless of `--strict`.

### `DEGRADED` exit code (4)

| Exit Code | Meaning |
|-----------|---------|
| 4 | One or more phases degraded from the structured patch path to the text loop |

When one or more phases fall back from the structured path to the aider-text loop, the run still
completes and phases are committed normally. After the final phase, degradation warnings are printed
as `WARN` lines on stdout and the process exits with code `4` instead of `0`. This is a non-fatal
signal — the feature is complete, but the caller can detect that the structured path was not used
end to end.

Resuming a branch whose reset-target phase commit was completed by hand degrades the run by default and hard-fails under strict mode, and such a commit is called an `unverified phase commit` because its `Phase:` trailer was typed by a person rather than stamped by the runner.

## Development

```bash
# Install dependencies
bun install

# Type-check
bun run typecheck

# Lint and format
bunx biome check --write .

# Run tests with coverage
bun test --coverage
```

Target: ≥ 90% coverage. All three checks must pass before merging.
