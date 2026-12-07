import { describe, expect, it } from "vitest";
import {
  countChangedFilesInDiff,
  diffFileMatchesPath,
  diffFileMatchesQuery,
  parseGitDiffFiles,
  summarizeDiffStats,
  summaryFileChangeType,
} from "./git-diff-utils";

const PATCH = `diff --git a/src/old.ts b/src/new.ts
similarity index 80%
rename from src/old.ts
rename to src/new.ts
--- a/src/old.ts
+++ b/src/new.ts
@@ -1,2 +1,3 @@
-const value = 1;
+const value = 2;
 keep
+added
diff --git a/src/gone.ts b/src/gone.ts
deleted file mode 100644
--- a/src/gone.ts
+++ /dev/null
@@ -1 +0,0 @@
-gone
`;

describe("git diff utilities", () => {
  it("counts files through the Diffs.com patch parser", () => {
    expect(countChangedFilesInDiff(PATCH)).toBe(2);
  });

  it("renders a headerless hunk through a synthetic Diffs.com patch file", () => {
    expect(countChangedFilesInDiff("@@ -1 +1 @@\n-old\n+new")).toBe(1);
  });

  it("preserves trailing whitespace on the final changed line", () => {
    const [file] = parseGitDiffFiles("@@ -1 +1 @@\n-old\n+new  \t");

    expect(file.additionLines).toEqual(["new  \t"]);
  });

  it("matches renamed files by both their current and previous paths", () => {
    const file = { name: "src/new-name.ts", prevName: "src/old-name.ts" };

    expect(diffFileMatchesPath(file, "a/src/old-name.ts")).toBe(true);
    expect(diffFileMatchesPath(file, "workspace/src/new-name.ts")).toBe(true);
    expect(diffFileMatchesQuery(file, "old-name")).toBe(true);
    expect(diffFileMatchesQuery(file, "new-name")).toBe(true);
    expect(diffFileMatchesPath(file, "src/unrelated.ts")).toBe(false);
  });

  it("summarizes renamed and deleted files", () => {
    expect(summarizeDiffStats(PATCH)).toEqual({
      totalFiles: 2,
      totalAdditions: 2,
      totalDeletions: 2,
      files: [
        { path: "src/new.ts", additions: 2, deletions: 1 },
        { path: "src/gone.ts", additions: 0, deletions: 1 },
      ],
    });
  });

  it("classifies summary rows without reading the null device as a rename source", () => {
    expect(summaryFileChangeType({ path: "Cargo.toml", previousPath: "/dev/null" })).toBe("new");
    expect(summaryFileChangeType({ path: "src/new.ts", previousPath: "src/old.ts" })).toBe("rename-changed");
    expect(summaryFileChangeType({ path: "src/app.ts", previousPath: null })).toBeNull();
    expect(summaryFileChangeType({ path: "src/app.ts" })).toBeNull();
  });

  it("returns an empty summary for non-diff content", () => {
    expect(summarizeDiffStats("not a patch")).toEqual({
      totalFiles: 0,
      totalAdditions: 0,
      totalDeletions: 0,
      files: [],
    });
  });

  it("decodes Git octal-escaped and C-quoted filenames in diff summaries", () => {
    const quotedPatch = [
      'diff --git "a/src/caf\\303\\251.ts" "b/src/caf\\303\\251.ts"',
      '--- "a/src/caf\\303\\251.ts"',
      '+++ "b/src/caf\\303\\251.ts"',
      "@@ -1 +1 @@",
      "-old",
      "+new",
      'diff --git "a/src/old \\"caf\\303\\251\\".ts" "b/src/new \\"caf\\303\\251\\".ts"',
      "similarity index 100%",
      'rename from "src/old \\"caf\\303\\251\\".ts"',
      'rename to "src/new \\"caf\\303\\251\\".ts"',
      'diff --git "a/src/deleted-caf\\303\\251.ts" "b/src/deleted-caf\\303\\251.ts"',
      "deleted file mode 100644",
      '--- "a/src/deleted-caf\\303\\251.ts"',
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-gone",
    ].join("\n");

    expect(summarizeDiffStats(quotedPatch)).toEqual({
      totalFiles: 3,
      totalAdditions: 1,
      totalDeletions: 2,
      files: [
        { path: "src/café.ts", additions: 1, deletions: 1 },
        { path: 'src/new "café".ts', additions: 0, deletions: 0 },
        { path: "src/deleted-café.ts", additions: 0, deletions: 1 },
      ],
    });
  });

  it("preserves genuine a/ and b/ repository directories across binary, quoted, rename, and text diffs", () => {
    const patch = [
      "diff --git a/a/icon.png b/a/icon.png",
      "Binary files a/a/icon.png and b/a/icon.png differ",
      'diff --git "a/a/caf\\303\\251.png" "b/a/caf\\303\\251.png"',
      'Binary files "a/a/caf\\303\\251.png" and "b/a/caf\\303\\251.png" differ',
      "diff --git a/b/config.ts b/b/config.ts",
      "--- a/b/config.ts",
      "+++ b/b/config.ts",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "diff --git a/b/old.ts b/a/moved.ts",
      "similarity index 100%",
      "rename from b/old.ts",
      "rename to a/moved.ts",
    ].join("\n");

    expect(summarizeDiffStats(patch)).toEqual({
      totalFiles: 4,
      totalAdditions: 1,
      totalDeletions: 1,
      files: [
        { path: "a/icon.png", additions: 0, deletions: 0 },
        { path: "a/café.png", additions: 0, deletions: 0 },
        { path: "b/config.ts", additions: 1, deletions: 1 },
        { path: "a/moved.ts", additions: 0, deletions: 0 },
      ],
    });
  });
});
