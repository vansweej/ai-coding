import { readdir } from "node:fs/promises";
import { join } from "node:path";

import type { WorkspaceType } from "./skill-types";

/** A workspace type and the root-level evidence that identifies it. */
interface WorkspaceMarker {
  /** Workspace type reported when this marker matches. */
  readonly type: WorkspaceType;
  /** Paths relative to the workspace root; any existing path matches. */
  readonly files: readonly string[];
  /** File-name suffixes matched against root-level entries only (no recursion). */
  readonly extensions: readonly string[];
}

/**
 * Markers used to detect workspace project type, ordered by priority.
 * First match wins. Specific build files come before the generic
 * `package.json`, and `rails` comes before `ruby` because every Rails app
 * also has a `Gemfile`.
 */
const WORKSPACE_MARKERS: readonly WorkspaceMarker[] = [
  { type: "rust", files: ["Cargo.toml"], extensions: [] },
  { type: "cpp", files: ["CMakeLists.txt"], extensions: [] },
  { type: "go", files: ["go.mod"], extensions: [] },
  { type: "haskell", files: ["stack.yaml", "cabal.project"], extensions: [".cabal"] },
  { type: "julia", files: ["Project.toml"], extensions: [] },
  { type: "rails", files: ["config/application.rb"], extensions: [] },
  { type: "ruby", files: ["Gemfile"], extensions: [] },
  { type: "python", files: ["pyproject.toml", "setup.py", "requirements.txt"], extensions: [] },
  { type: "latex", files: ["latexmkrc", ".latexmkrc"], extensions: [".tex"] },
  { type: "typescript", files: ["package.json"], extensions: [] },
];

/**
 * List the entry names in the workspace root.
 * Returns an empty list when the directory cannot be read (e.g. it does not exist).
 */
async function listRootEntries(workspace: string): Promise<readonly string[]> {
  try {
    return await readdir(workspace);
  } catch {
    return [];
  }
}

/**
 * Check whether a single marker matches the workspace.
 * A marker matches when any of its `files` exists or any root-level entry
 * ends with one of its `extensions`.
 */
async function matchesMarker(
  workspace: string,
  marker: WorkspaceMarker,
  entries: readonly string[],
): Promise<boolean> {
  for (const file of marker.files) {
    if (await Bun.file(join(workspace, file)).exists()) {
      return true;
    }
  }
  return entries.some((entry) => marker.extensions.some((ext) => entry.endsWith(ext)));
}

/**
 * Detect the project type of a workspace by probing for well-known marker files.
 *
 * Resolution order (first match wins):
 *   1. `Cargo.toml`                                     → "rust"
 *   2. `CMakeLists.txt`                                 → "cpp"
 *   3. `go.mod`                                         → "go"
 *   4. `stack.yaml`, `cabal.project`, `*.cabal`         → "haskell"
 *   5. `Project.toml`                                   → "julia"
 *   6. `config/application.rb`                          → "rails"
 *   7. `Gemfile`                                        → "ruby"
 *   8. `pyproject.toml`, `setup.py`, `requirements.txt` → "python"
 *   9. `latexmkrc`, `.latexmkrc`, `*.tex`               → "latex"
 *  10. `package.json`                                   → "typescript"
 *  11. (no match)                                       → "unknown"
 *
 * Extension markers (`*.cabal`, `*.tex`) only inspect root-level entries.
 *
 * When `workspace` is undefined, returns "unknown" immediately without any
 * filesystem access.
 *
 * @param workspace - Absolute path to the workspace directory, or undefined.
 * @returns The detected workspace type.
 */
export async function detectWorkspaceType(workspace: string | undefined): Promise<WorkspaceType> {
  if (workspace === undefined) {
    return "unknown";
  }

  const entries = await listRootEntries(workspace);
  for (const marker of WORKSPACE_MARKERS) {
    if (await matchesMarker(workspace, marker, entries)) {
      return marker.type;
    }
  }

  return "unknown";
}
