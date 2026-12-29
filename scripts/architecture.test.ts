import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkArchitecture } from "./architecture";

const SCRIPT = path.join(import.meta.dir, "architecture.ts");
const REPO = path.join(import.meta.dir, "..");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "quesshi-arch-"));
  roots.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  return root;
}
const check = (files: Record<string, string>) => checkArchitecture(project(files));
const where = (vs: { file: string; line?: number }[]) => vs.map((v) => `${v.file}:${v.line}`);
const run = (cwd: string) => {
  const p = Bun.spawnSync(["bun", SCRIPT], { cwd });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
};

const scoring = { "features/trivia/scoring.ts": "export const score = 1;\nexport type Score = number;\n" };
const list = { "features/index.ts": 'import "./polls";\nimport "./trivia";\nexport const features = [];\n', "features/polls/index.ts": "export const polls = 1;\n", "features/trivia/index.ts": "export const trivia = 1;\n" };

describe("architecture script", () => {
  test("AC-20.1 a server module importing a feature prints path:line: message and exits non-zero", () => {
    const root = project({ ...scoring, "server/core/rooms.ts": '// rooms\n\nimport { score } from "../../features/trivia/scoring";\nexport const s = score;\n' });
    const { code, out } = run(root);
    expect(code).not.toBe(0);
    const lines = out.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^server\/core\/rooms\.ts:3: .+/);
  });

  test("AC-20.2 only non-main server files are reported, type-only imports included", async () => {
    const vs = await check({
      ...list,
      ...scoring,
      "server/app.ts": 'import { features } from "../features";\nexport const a = features;\n',
      "server/main.ts": 'import { features } from "../features";\nexport const m = features;\n',
      "server/core/x.ts": 'import type { Score } from "../../features/trivia/scoring";\nexport type X = Score;\n',
    });
    expect(where(vs)).toEqual(["server/app.ts:1", "server/core/x.ts:1"]);
  });

  test("AC-21.1 server/main.ts may import only the feature list", async () => {
    const vs = await check({ ...list, "server/main.ts": 'import { features } from "../features";\nimport "../features/trivia";\nexport const m = features;\n' });
    expect(where(vs)).toEqual(["server/main.ts:2"]);
  });

  test("AC-22.1 only client/features.ts may import features", async () => {
    const vs = await check({
      "features/polls/client/index.ts": "export const pollsClient = 1;\n",
      "client/pages/home.tsx": 'import { pollsClient } from "../../features/polls/client";\nexport const Home = () => <div>{pollsClient}</div>;\n',
      "client/features.ts": 'import { pollsClient } from "../features/polls/client";\nexport const f = pollsClient;\n',
    });
    expect(where(vs)).toEqual(["client/pages/home.tsx:1"]);
  });

  test("AC-22.2 ../features from client/pages resolves to client/features.ts", async () => {
    const vs = await check({
      "client/features.ts": "export const f = 1;\n",
      "client/pages/home.tsx": 'import { f } from "../features";\nexport const h = f;\n',
    });
    expect(vs).toEqual([]);
  });

  test("AC-23.1 cross-feature imports are reported, own-feature and core imports are not", async () => {
    const vs = await check({
      ...scoring,
      "server/core/rooms.ts": "export const rooms = 1;\n",
      "features/polls/a.ts": 'import { score } from "../trivia/scoring";\nexport const a = score;\n',
      "features/polls/b.ts": 'import { a } from "./a";\nimport { rooms } from "../../server/core/rooms";\nexport const b = [a, rooms];\n',
      "features/polls/client/c.tsx": 'import { score } from "../../trivia/scoring";\nexport const C = () => <div>{score}</div>;\n',
    });
    expect(where(vs)).toEqual(["features/polls/a.ts:1", "features/polls/client/c.tsx:1"]);
  });

  test("AC-24.1 the allowed wiring prints no violation and exits zero", () => {
    const root = project({
      ...list,
      "features/polls/client/index.ts": "export const pollsClient = 1;\n",
      "server/main.ts": 'import { features } from "../features";\nexport const m = features;\n',
      "client/features.ts": 'import { pollsClient } from "../features/polls/client";\nexport const f = pollsClient;\n',
    });
    const { code, out } = run(root);
    expect(code).toBe(0);
    expect(out).not.toMatch(/:\d+: /);
  });

  test("AC-24.2 the real repository passes with a non-empty graph", () => {
    const { code, out } = run(REPO);
    expect(out.trim()).toBe("");
    expect(code).toBe(0);
  });

  test("AC-25.1 test files are exempt by folder and by name", async () => {
    const imp = (rel: string) => `import { choice } from "${rel}";\nexport const c = choice;\n`;
    const vs = await check({
      "features/trivia/kinds/choice.ts": "export const choice = 1;\n",
      "server/core/ok.ts": "export const ok = 1;\n",
      "server/core/rooms.test.ts": imp("../../features/trivia/kinds/choice"),
      "server/tests/helper.ts": imp("../../features/trivia/kinds/choice"),
      "client/x.test.tsx": imp("../features/trivia/kinds/choice"),
      "features/polls/p.test.ts": imp("../trivia/kinds/choice"),
    });
    expect(vs).toEqual([]);
  });

  test("AC-26.1 a project with nothing to analyse exits non-zero with an error", () => {
    const { code, out, err } = run(project({ "README.md": "nothing\n" }));
    expect(code).not.toBe(0);
    expect(out + err).toContain("No production module was analysed");
  });

  test("AC-26.2 server/ without a TypeScript module is an error, not a pass", async () => {
    await expect(check({ "server/notes.md": "notes\n" })).rejects.toThrow("No production module");
  });
});
