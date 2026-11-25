import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { detectWorkspaceType } from "./detect-workspace-type";

const TMP_DIR = "/tmp/opencode/detect-workspace-type-tests";

function makeDir(path: string): void {
  mkdirSync(path, { recursive: true });
}

function makeFile(path: string): void {
  writeFileSync(path, "");
}

function cleanup(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

describe("detectWorkspaceType", () => {
  beforeEach(() => makeDir(TMP_DIR));
  afterEach(() => cleanup(TMP_DIR));

  it("returns 'unknown' when workspace is undefined", async () => {
    expect(await detectWorkspaceType(undefined)).toBe("unknown");
  });

  it("returns 'rust' when Cargo.toml exists", async () => {
    makeFile(join(TMP_DIR, "Cargo.toml"));
    expect(await detectWorkspaceType(TMP_DIR)).toBe("rust");
  });

  it("returns 'cpp' when CMakeLists.txt exists", async () => {
    makeFile(join(TMP_DIR, "CMakeLists.txt"));
    expect(await detectWorkspaceType(TMP_DIR)).toBe("cpp");
  });

  it("returns 'typescript' when package.json exists", async () => {
    makeFile(join(TMP_DIR, "package.json"));
    expect(await detectWorkspaceType(TMP_DIR)).toBe("typescript");
  });

  it("returns 'unknown' when no marker files exist", async () => {
    expect(await detectWorkspaceType(TMP_DIR)).toBe("unknown");
  });

  it("prefers 'rust' over 'cpp' when both markers exist", async () => {
    makeFile(join(TMP_DIR, "Cargo.toml"));
    makeFile(join(TMP_DIR, "CMakeLists.txt"));
    expect(await detectWorkspaceType(TMP_DIR)).toBe("rust");
  });

  it("prefers 'rust' over 'typescript' when both markers exist", async () => {
    makeFile(join(TMP_DIR, "Cargo.toml"));
    makeFile(join(TMP_DIR, "package.json"));
    expect(await detectWorkspaceType(TMP_DIR)).toBe("rust");
  });

  it("prefers 'cpp' over 'typescript' when both markers exist", async () => {
    makeFile(join(TMP_DIR, "CMakeLists.txt"));
    makeFile(join(TMP_DIR, "package.json"));
    expect(await detectWorkspaceType(TMP_DIR)).toBe("cpp");
  });

  it("returns 'unknown' for a non-existent directory", async () => {
    expect(await detectWorkspaceType("/tmp/opencode/does-not-exist-xyz")).toBe("unknown");
  });

  it("returns 'go' when go.mod exists", async () => {
    makeFile(join(TMP_DIR, "go.mod"));
    expect(await detectWorkspaceType(TMP_DIR)).toBe("go");
  });

  it("returns 'haskell' when stack.yaml exists", async () => {
    makeFile(join(TMP_DIR, "stack.yaml"));
    expect(await detectWorkspaceType(TMP_DIR)).toBe("haskell");
  });

  it("returns 'haskell' when a root *.cabal file exists", async () => {
    makeFile(join(TMP_DIR, "demo.cabal"));
    expect(await detectWorkspaceType(TMP_DIR)).toBe("haskell");
  });

  it("returns 'julia' when Project.toml exists", async () => {
    makeFile(join(TMP_DIR, "Project.toml"));
    expect(await detectWorkspaceType(TMP_DIR)).toBe("julia");
  });

  it("returns 'ruby' when Gemfile exists", async () => {
    makeFile(join(TMP_DIR, "Gemfile"));
    expect(await detectWorkspaceType(TMP_DIR)).toBe("ruby");
  });

  it("prefers 'rails' over 'ruby' and 'typescript' for a Rails app", async () => {
    makeDir(join(TMP_DIR, "config"));
    makeFile(join(TMP_DIR, "config", "application.rb"));
    makeFile(join(TMP_DIR, "Gemfile"));
    makeFile(join(TMP_DIR, "package.json"));
    expect(await detectWorkspaceType(TMP_DIR)).toBe("rails");
  });

  it("returns 'python' when requirements.txt exists", async () => {
    makeFile(join(TMP_DIR, "requirements.txt"));
    expect(await detectWorkspaceType(TMP_DIR)).toBe("python");
  });

  it("prefers 'python' over 'typescript' when both markers exist", async () => {
    makeFile(join(TMP_DIR, "pyproject.toml"));
    makeFile(join(TMP_DIR, "package.json"));
    expect(await detectWorkspaceType(TMP_DIR)).toBe("python");
  });

  it("returns 'latex' when a root *.tex file exists", async () => {
    makeFile(join(TMP_DIR, "main.tex"));
    expect(await detectWorkspaceType(TMP_DIR)).toBe("latex");
  });

  it("returns 'latex' when .latexmkrc exists", async () => {
    makeFile(join(TMP_DIR, ".latexmkrc"));
    expect(await detectWorkspaceType(TMP_DIR)).toBe("latex");
  });

  it("prefers 'latex' over 'typescript' when both markers exist", async () => {
    makeFile(join(TMP_DIR, "paper.tex"));
    makeFile(join(TMP_DIR, "package.json"));
    expect(await detectWorkspaceType(TMP_DIR)).toBe("latex");
  });

  it("prefers 'rust' over 'latex' when both markers exist", async () => {
    makeFile(join(TMP_DIR, "Cargo.toml"));
    makeFile(join(TMP_DIR, "paper.tex"));
    expect(await detectWorkspaceType(TMP_DIR)).toBe("rust");
  });

  it("ignores *.tex files below the workspace root", async () => {
    makeDir(join(TMP_DIR, "docs"));
    makeFile(join(TMP_DIR, "docs", "paper.tex"));
    expect(await detectWorkspaceType(TMP_DIR)).toBe("unknown");
  });

  it("does not match a file whose name only contains the extension", async () => {
    makeFile(join(TMP_DIR, "paper.tex.bak"));
    expect(await detectWorkspaceType(TMP_DIR)).toBe("unknown");
  });
});
