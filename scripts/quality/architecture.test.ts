import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { architectureCheck } from "./architecture";

const ROOT = path.join(import.meta.dir, "..", "..");
const roots: string[] = [];

/** A small repository holding the given files, every one of them a module. */
function repository(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "quesshi-architecture-"));
  roots.push(root);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const feature = { "features/trivia/index.ts": "export const trivia = 1;\n", "features/trivia/client/index.ts": "export const triviaClient = 1;\n", "features/polls/index.ts": "export const polls = 1;\n" };

describe("architectureCheck", () => {
  test("a server module importing a feature implementation is a violation", async () => {
    const root = repository({ ...feature, "server/core/rooms.ts": 'import { trivia } from "../../features/trivia";\nexport const rooms = trivia;\n' });

    const check = await architectureCheck(root);

    expect(check.violations).toEqual([{ file: "server/core/rooms.ts", line: 1, message: "imports features/trivia/index.ts: the core never imports a feature (core-imports-feature)" }]);
  });

  test("a client module outside the feature list importing a feature is a violation", async () => {
    const root = repository({ ...feature, "client/app.tsx": 'import { triviaClient } from "../features/trivia/client";\nexport const app = triviaClient;\n' });

    const check = await architectureCheck(root);

    expect(check.violations).toEqual([{ file: "client/app.tsx", line: 1, message: "imports features/trivia/client/index.ts: only client/features.ts lists the features (client-imports-feature)" }]);
  });

  test("a feature importing another feature is a violation", async () => {
    const root = repository({ ...feature, "features/polls/options.ts": 'export { trivia } from "../trivia";\n' });

    const check = await architectureCheck(root);

    expect(check.violations).toEqual([{ file: "features/polls/options.ts", line: 1, message: "imports features/trivia/index.ts: a feature never imports another (feature-imports-feature)" }]);
  });

  test("the server bootstrap importing the server feature list passes", async () => {
    const root = repository({ ...feature, "features/index.ts": 'export { trivia } from "./trivia";\n', "server/main.ts": 'import { trivia } from "../features";\nexport const main = trivia;\n' });

    const check = await architectureCheck(root);

    expect(check).toMatchObject({ status: "pass", violations: [] });
  });

  test("the client feature list importing a feature passes", async () => {
    const root = repository({ ...feature, "client/features.ts": 'export { triviaClient } from "../features/trivia/client";\n' });

    const check = await architectureCheck(root);

    expect(check).toMatchObject({ status: "pass", violations: [] });
  });

  test("the repository's own production import graph passes", async () => {
    const check = await architectureCheck(ROOT);

    expect(check).toMatchObject({ status: "pass", violations: [] });
  });
});
