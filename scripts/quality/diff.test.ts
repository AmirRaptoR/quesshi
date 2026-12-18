import { describe, expect, test } from "bun:test";
import { parseDiff } from "./diff";

describe("parseDiff", () => {
  test("records added head lines with their text, following context and removed lines", () => {
    const diff = [
      "diff --git a/server/a.ts b/server/a.ts",
      "--- a/server/a.ts",
      "+++ b/server/a.ts",
      "@@ -3,3 +3,3 @@ export function a() {",
      " const keep = 1;",
      "-const old = 2;",
      "+const fresh = 2;",
      " return keep;",
      "@@ -20,0 +21,2 @@",
      "+++counter;",
      "+--counter;",
    ].join("\n");

    expect(parseDiff(diff)).toEqual([
      { path: "server/a.ts", basePath: "server/a.ts", added: [{ line: 4, text: "const fresh = 2;" }, { line: 21, text: "++counter;" }, { line: 22, text: "--counter;" }] },
    ]);
  });

  test("keeps the base path of a renamed file, has none for a new file and skips a deleted one", () => {
    const diff = [
      "diff --git a/server/old.ts b/server/new.ts",
      "similarity index 90%",
      "rename from server/old.ts",
      "rename to server/new.ts",
      "--- a/server/old.ts",
      "+++ b/server/new.ts",
      "@@ -1 +1 @@",
      "-export const x = 1;",
      "+export const x = 2;",
      "diff --git a/server/added.ts b/server/added.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/server/added.ts",
      "@@ -0,0 +1 @@",
      "+export const y = 1;",
      "diff --git a/server/gone.ts b/server/gone.ts",
      "deleted file mode 100644",
      "--- a/server/gone.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-export const z = 1;",
    ].join("\n");

    expect(parseDiff(diff).map(({ path, basePath }) => ({ path, basePath }))).toEqual([
      { path: "server/new.ts", basePath: "server/old.ts" },
      { path: "server/added.ts", basePath: null },
    ]);
  });
});
