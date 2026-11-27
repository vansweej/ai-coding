import { describe, expect, it } from "bun:test";
import { parsePatch, stripEnclosingFence, stripStrayFences } from "./parse-patch";

const FENCE = "`".repeat(3);

describe("stripStrayFences", () => {
  it("drops fence-only lines outside blocks and parses the result", () => {
    const raw = [
      FENCE,
      "src/main.ts",
      "<<<<<<< SEARCH",
      "const x = 1;",
      "=======",
      "const x = 2;",
      ">>>>>>> REPLACE",
      FENCE,
    ].join("\n");
    const result = parsePatch(stripStrayFences(raw));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected ok result");
    expect(result.value[0]?.search).toBe("const x = 1;");
  });

  it("drops stray fences between consecutive edits", () => {
    const raw = [
      "src/a.ts",
      "<<<<<<< SEARCH",
      "old a",
      "=======",
      "new a",
      ">>>>>>> REPLACE",
      `${FENCE}ts`,
      "src/b.ts",
      "<<<<<<< SEARCH",
      "old b",
      "=======",
      "new b",
      ">>>>>>> REPLACE",
    ].join("\n");
    const result = parsePatch(stripStrayFences(raw));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected ok result");
    expect(result.value).toHaveLength(2);
  });

  it("preserves a fence line inside a REPLACE body", () => {
    const raw = [
      "src/a.ts",
      "<<<<<<< SEARCH",
      "old",
      "=======",
      FENCE,
      "new",
      FENCE,
      ">>>>>>> REPLACE",
    ].join("\n");
    const result = parsePatch(stripStrayFences(raw));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected ok result");
    expect(result.value[0]?.replace).toBe([FENCE, "new", FENCE].join("\n"));
  });

  it("leaves already-valid input unchanged", () => {
    const raw = ["src/a.ts", "<<<<<<< SEARCH", "old", "=======", "new", ">>>>>>> REPLACE"].join(
      "\n",
    );
    expect(stripStrayFences(raw)).toBe(raw);
  });
});

describe("parsePatch prose-only reply", () => {
  it("returns a prose error when no SEARCH marker or MOVE block is present", () => {
    const result = parsePatch("No changes are needed for this step; the file is fine.");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected error result");
    expect(result.error.prose).toBe(true);
    expect(result.error.message).toContain("No edit blocks were found");
    expect(result.error.message).toContain("SEARCH/REPLACE");
  });

  it("returns a prose error for an empty reply", () => {
    const result = parsePatch("");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected error result");
    expect(result.error.prose).toBe(true);
  });

  it("returns a prose error for a whitespace-only reply", () => {
    const result = parsePatch("   \n\t\n  ");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected error result");
    expect(result.error.prose).toBe(true);
  });
});

describe("parsePatch", () => {
  it("parses a single well-formed edit", () => {
    const raw = `src/main.ts
<<<<<<< SEARCH
const x = 1;
=======
const x = 2;
>>>>>>> REPLACE`;

    const result = parsePatch(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected ok result");

    expect(result.value).toHaveLength(1);
    const edit = result.value[0];
    expect(edit?.filePath).toBe("src/main.ts");
    expect(edit?.search).toBe("const x = 1;");
    expect(edit?.replace).toBe("const x = 2;");
    expect(edit?.isCreate).toBe(false);
  });

  it("parses multiple edits in one payload", () => {
    const raw = `src/a.ts
<<<<<<< SEARCH
old a
=======
new a
>>>>>>> REPLACE

src/b.ts
<<<<<<< SEARCH
old b
=======
new b
>>>>>>> REPLACE`;

    const result = parsePatch(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected ok result");

    expect(result.value).toHaveLength(2);
    expect(result.value[0]?.filePath).toBe("src/a.ts");
    expect(result.value[0]?.search).toBe("old a");
    expect(result.value[0]?.replace).toBe("new a");
    expect(result.value[1]?.filePath).toBe("src/b.ts");
    expect(result.value[1]?.search).toBe("old b");
    expect(result.value[1]?.replace).toBe("new b");
  });

  it("sets isCreate=true when SEARCH body is empty", () => {
    const raw = `src/new-file.ts
<<<<<<< SEARCH
=======
const newCode = "hello";
>>>>>>> REPLACE`;

    const result = parsePatch(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected ok result");

    expect(result.value).toHaveLength(1);
    const edit = result.value[0];
    expect(edit?.filePath).toBe("src/new-file.ts");
    expect(edit?.search).toBe("");
    expect(edit?.replace).toBe('const newCode = "hello";');
    expect(edit?.isCreate).toBe(true);
  });

  it("returns PatchParseError on unterminated SEARCH block", () => {
    const raw = `src/broken.ts
<<<<<<< SEARCH
some content
no separator here`;

    const result = parsePatch(raw);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected error result");

    expect(result.error.message).toContain("unterminated SEARCH block");
    expect(result.error.message).toContain("src/broken.ts");
  });

  it("returns PatchParseError on missing file-path header", () => {
    const raw = `<<<<<<< SEARCH
some content
=======
replacement
>>>>>>> REPLACE`;

    const result = parsePatch(raw);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected error result");

    expect(result.error.message).toContain("Unexpected marker line without file-path header");
  });

  it("allows replacement text containing lines that look like markers", () => {
    const raw = `src/config.ts
<<<<<<< SEARCH
old config
=======
# This is a comment with <<<<<<< SEARCH in it
# And another line with >>>>>>> REPLACE
const config = { value: "test" };
>>>>>>> REPLACE`;

    const result = parsePatch(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected ok result");

    expect(result.value).toHaveLength(1);
    const edit = result.value[0];
    expect(edit?.replace).toContain("<<<<<<< SEARCH");
    expect(edit?.replace).toContain(">>>>>>> REPLACE");
  });

  it("handles multi-line SEARCH and REPLACE bodies", () => {
    const raw = `src/complex.ts
<<<<<<< SEARCH
function oldFunc() {
  return 1;
}
=======
function newFunc() {
  return 2;
}
>>>>>>> REPLACE`;

    const result = parsePatch(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected ok result");

    expect(result.value).toHaveLength(1);
    const edit = result.value[0];
    expect(edit?.search).toContain("function oldFunc()");
    expect(edit?.search).toContain("return 1;");
    expect(edit?.replace).toContain("function newFunc()");
    expect(edit?.replace).toContain("return 2;");
  });

  it("returns PatchParseError on unterminated REPLACE block", () => {
    const raw = `src/broken.ts
<<<<<<< SEARCH
anchor
=======
replacement
no end marker`;

    const result = parsePatch(raw);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected error result");

    expect(result.error.message).toContain("unterminated REPLACE block");
  });

  it("handles empty lines between edits", () => {
    const raw = `src/a.ts
<<<<<<< SEARCH
old
=======
new
>>>>>>> REPLACE


src/b.ts
<<<<<<< SEARCH
old2
=======
new2
>>>>>>> REPLACE`;

    const result = parsePatch(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected ok result");

    expect(result.value).toHaveLength(2);
  });

  it("parses a MOVE block for a file", () => {
    const raw = `src/old-name.ts
<<<<<<< MOVE
=======
src/new-name.ts
>>>>>>> MOVE`;

    const result = parsePatch(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected ok result");

    expect(result.value).toHaveLength(1);
    const edit = result.value[0];
    expect(edit?.filePath).toBe("src/old-name.ts");
    expect(edit?.toPath).toBe("src/new-name.ts");
    expect(edit?.isMove).toBe(true);
    expect(edit?.isCreate).toBe(false);
  });

  it("parses a MOVE block for a directory", () => {
    const raw = `src
<<<<<<< MOVE
=======
crates/parlang/src
>>>>>>> MOVE`;

    const result = parsePatch(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected ok result");

    expect(result.value).toHaveLength(1);
    const edit = result.value[0];
    expect(edit?.filePath).toBe("src");
    expect(edit?.toPath).toBe("crates/parlang/src");
    expect(edit?.isMove).toBe(true);
  });

  it("parses MOVE mixed with SEARCH/REPLACE and create blocks in one payload", () => {
    const raw = `src/old.ts
<<<<<<< MOVE
=======
src/new.ts
>>>>>>> MOVE

src/edit.ts
<<<<<<< SEARCH
old
=======
new
>>>>>>> REPLACE

src/created.ts
<<<<<<< SEARCH
=======
fresh content
>>>>>>> REPLACE`;

    const result = parsePatch(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected ok result");

    expect(result.value).toHaveLength(3);
    expect(result.value[0]?.isMove).toBe(true);
    expect(result.value[0]?.filePath).toBe("src/old.ts");
    expect(result.value[0]?.toPath).toBe("src/new.ts");
    expect(result.value[1]?.isMove).toBe(false);
    expect(result.value[1]?.filePath).toBe("src/edit.ts");
    expect(result.value[2]?.isCreate).toBe(true);
    expect(result.value[2]?.filePath).toBe("src/created.ts");
  });

  it("returns PatchParseError on unterminated MOVE block (missing separator)", () => {
    const raw = `src/old.ts
<<<<<<< MOVE
src/new.ts
no separator here`;

    const result = parsePatch(raw);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected error result");

    expect(result.error.message).toContain("unterminated MOVE block");
    expect(result.error.message).toContain(`"=======" separator`);
  });

  it("returns PatchParseError on unterminated MOVE block (missing terminator)", () => {
    const raw = `src/old.ts
<<<<<<< MOVE
=======
src/new.ts
no end marker`;

    const result = parsePatch(raw);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected error result");

    expect(result.error.message).toContain("unterminated MOVE block");
    expect(result.error.message).toContain(`">>>>>>> MOVE" marker`);
  });

  it("returns PatchParseError on empty MOVE destination path", () => {
    const raw = `src/old.ts
<<<<<<< MOVE
=======
>>>>>>> MOVE`;

    const result = parsePatch(raw);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected error result");

    expect(result.error.message).toContain("empty MOVE destination path");
  });
});

describe("parsePatch header normalisation", () => {
  const FENCE = "`".repeat(3);
  const block = (header: string): string =>
    [header, "<<<<<<< SEARCH", "", "=======", "fn a() {}", ">>>>>>> REPLACE"].join("\n");

  it("strips a fence glued to the path and never yields a fence directory", () => {
    const result = parsePatch(block(`${FENCE}crates/x.rs`));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected ok result");
    expect(result.value[0]?.filePath).toBe("crates/x.rs");
    expect(result.value[0]?.isCreate).toBe(true);
  });

  it("strips a fence with a language tag before the path", () => {
    const result = parsePatch(block(`${FENCE}rust crates/x.rs`));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected ok result");
    expect(result.value[0]?.filePath).toBe("crates/x.rs");
  });

  it("strips a comment prefix and surrounding backticks", () => {
    const commented = parsePatch(block("// src/a.ts"));
    const ticked = parsePatch(block("`src/b.ts`"));
    if (!commented.ok || !ticked.ok) throw new Error("Expected ok results");
    expect(commented.value[0]?.filePath).toBe("src/a.ts");
    expect(ticked.value[0]?.filePath).toBe("src/b.ts");
  });

  it("skips leading prose before the first block", () => {
    const raw = ["Here is the patch:", "", block("src/a.ts")].join("\n");
    const result = parsePatch(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected ok result");
    expect(result.value).toHaveLength(1);
    expect(result.value[0]?.filePath).toBe("src/a.ts");
  });

  it("errors on prose between blocks, naming the line", () => {
    const raw = [block("src/a.ts"), "Now the second file:", "", block("src/b.ts")].join("\n");
    const result = parsePatch(raw);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected error result");
    expect(result.error.message).toContain("is missing");
    expect(result.error.message).toContain("Now the second file:");
  });

  it("errors on a header at the end of the response", () => {
    const result = parsePatch([block("src/a.ts"), "src/b.ts"].join("\n"));
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected error result");
    expect(result.error.message).toContain("is missing SEARCH marker");
    expect(result.error.message).toContain("src/b.ts");
  });

  it("rejects a header that still contains whitespace", () => {
    const result = parsePatch(block("fix for src/a.ts"));
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected error result");
    expect(result.error.message).toContain("Invalid file-path header");
  });

  it("rejects a bare language-tag fence header", () => {
    const result = parsePatch(block(`${FENCE}rust`));
    expect(result.ok).toBe(false);
  });
});

describe("stripEnclosingFence", () => {
  it("strips a fence with a language tag", () => {
    const raw = `\`\`\`bash
src/main.ts
<<<<<<< SEARCH
const x = 1;
=======
const x = 2;
>>>>>>> REPLACE
\`\`\``;

    const stripped = stripEnclosingFence(raw);
    const result = parsePatch(stripped);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected ok result");
    expect(result.value).toHaveLength(1);
    expect(result.value[0]?.filePath).toBe("src/main.ts");
  });

  it("strips a fence with no language tag", () => {
    const raw = `\`\`\`
src/main.ts
<<<<<<< SEARCH
const x = 1;
=======
const x = 2;
>>>>>>> REPLACE
\`\`\``;

    const stripped = stripEnclosingFence(raw);
    expect(stripped).not.toContain("```");
  });

  it("returns unfenced input unchanged", () => {
    const raw = `src/main.ts
<<<<<<< SEARCH
const x = 1;
=======
const x = 2;
>>>>>>> REPLACE`;

    expect(stripEnclosingFence(raw)).toBe(raw);
  });

  it("does not corrupt an inner fence that is part of the REPLACE body", () => {
    const raw = `src/docs.md
<<<<<<< SEARCH
old docs
=======
Example:
\`\`\`ts
const x = 1;
\`\`\`
>>>>>>> REPLACE`;

    // Not enclosed by an outer fence, so this must be returned unchanged --
    // the inner ```ts / ``` pair must survive intact.
    const stripped = stripEnclosingFence(raw);
    expect(stripped).toBe(raw);
    expect(stripped).toContain("```ts");
  });

  it("allows a fenced MOVE payload to parse after stripping", () => {
    const raw = `\`\`\`bash
src/old.ts
<<<<<<< MOVE
=======
src/new.ts
>>>>>>> MOVE
\`\`\``;

    const result = parsePatch(stripEnclosingFence(raw));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected ok result");
    expect(result.value[0]?.isMove).toBe(true);
    expect(result.value[0]?.toPath).toBe("src/new.ts");
  });
});
