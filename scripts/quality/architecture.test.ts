import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkArchitecture } from "./architecture";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Writes the files into a temporary project and checks it. */
async function check(files: Record<string, string>) {
  const root = mkdtempSync(path.join(tmpdir(), "quesshi-arch-"));
  roots.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  return checkArchitecture(root);
}

const scoring = { "features/trivia/scoring.ts": "export const score = 1;\nexport type Score = number;\n" };
const list = { "features/index.ts": 'import "./polls";\nimport "./trivia";\nexport const features = [];\n', "features/polls/index.ts": "export const polls = 1;\n", "features/trivia/index.ts": "export const trivia = 1;\n" };

describe("architecture check", () => {
  test("AC-1.1 a server module importing a feature is reported", async () => {
    const entry = await check({ ...scoring, "server/core/rooms.ts": '// rooms\n\nimport { score } from "../../features/trivia/scoring";\nexport const s = score;\n' });
    expect(entry.title).not.toBe("");
    expect(entry.status).toBe("fail");
    expect(entry.summary).toContain("1 forbidden import");
    expect(entry.violations).toHaveLength(1);
    expect(entry.violations[0]).toMatchObject({ file: "server/core/rooms.ts", line: 3, rule: "server-no-feature-imports" });
    expect(entry.violations[0]?.description).not.toBe("");
  });

  test("AC-1.2 only server/main.ts may import the feature list", async () => {
    const entry = await check({ ...list, "server/app.ts": 'import { features } from "../features";\nexport const a = features;\n', "server/main.ts": 'import { features } from "../features";\nexport const m = features;\n' });
    expect(entry.status).toBe("fail");
    expect(entry.violations).toMatchObject([{ file: "server/app.ts", line: 1, rule: "server-no-feature-imports" }]);
  });

  test("AC-1.3 a type-only import is still a violation", async () => {
    const entry = await check({ ...scoring, "server/core/x.ts": 'import type { Score } from "../../features/trivia/scoring";\nexport type X = Score;\n' });
    expect(entry.violations).toMatchObject([{ file: "server/core/x.ts", line: 1, rule: "server-no-feature-imports" }]);
  });

  test("AC-1.4 a server test file importing a feature is not reported", async () => {
    const entry = await check({ "features/trivia/kinds/choice.ts": "export const choice = 1;\n", "server/core/rooms.test.ts": 'import { choice } from "../../features/trivia/kinds/choice";\nexport const c = choice;\n' });
    expect(entry.status).toBe("pass");
    expect(entry.violations).toEqual([]);
  });

  test("AC-1.5 TypeScript is really parsed and the analysed modules are counted", async () => {
    const entry = await check({
      ...scoring,
      "server/core/rooms.ts": '// rooms\n\nimport { score } from "../../features/trivia/scoring";\nexport const s = score;\n',
      "server/core/b.ts": 'import { score } from "../../features/trivia/scoring";\nexport const b = score;\n',
    });
    expect(entry.violations.map((v) => v.file)).toEqual(["server/core/b.ts", "server/core/rooms.ts"]);
    expect(entry.summary).toContain("in 3 production modules");
  });

  test("AC-1.5 an empty project never passes", async () => {
    const entry = await check({ "README.md": "nothing\n" });
    expect(entry.status).toBe("fail");
    expect(entry.summary).toContain("No production module");
  });

  test("AC-2.1 a client module importing a feature is reported, TSX included", async () => {
    const entry = await check({
      "features/polls/client/index.ts": "export const pollsClient = 1;\n",
      "client/pages/home.tsx": 'import { pollsClient } from "../../features/polls/client";\nexport const Home = () => <div>{pollsClient}</div>;\n',
    });
    expect(entry.status).toBe("fail");
    expect(entry.violations).toMatchObject([{ file: "client/pages/home.tsx", line: 1, rule: "client-no-feature-imports" }]);
  });

  test("AC-2.2 ../features from client/pages resolves to client/features.ts", async () => {
    const entry = await check({
      ...list,
      "features/polls/client/index.ts": "export const pollsClient = 1;\n",
      "client/features.ts": 'import { pollsClient } from "../features/polls/client";\nexport const clientFeatures = [pollsClient];\n',
      "client/pages/join.tsx": 'import { clientFeatures } from "../features";\nexport const Join = () => <div>{clientFeatures.length}</div>;\n',
    });
    expect(entry.status).toBe("pass");
    expect(entry.violations).toEqual([]);
  });

  test("AC-2.3 a client test file importing a feature is not reported", async () => {
    const entry = await check({ "features/polls/client/index.ts": "export const pollsClient = 1;\n", "client/lobby.test.ts": 'import { pollsClient } from "../features/polls/client";\nexport const p = pollsClient;\n' });
    expect(entry.status).toBe("pass");
  });

  test("AC-3.1 a feature importing another feature is reported", async () => {
    const entry = await check({ ...scoring, "features/polls/options.ts": '// options\n//\n//\nimport { score } from "../trivia/scoring";\nexport const o = score;\n' });
    expect(entry.status).toBe("fail");
    expect(entry.violations).toMatchObject([{ file: "features/polls/options.ts", line: 4, rule: "no-cross-feature-imports" }]);
  });

  test("AC-3.2 a cross-feature import from a client folder is reported", async () => {
    const entry = await check({
      "features/polls/client/index.ts": "export const pollsClient = 1;\n",
      "features/trivia/client/panel.tsx": 'import { pollsClient } from "../../polls/client";\nexport const Panel = () => <div>{pollsClient}</div>;\n',
    });
    expect(entry.violations).toMatchObject([{ file: "features/trivia/client/panel.tsx", line: 1, rule: "no-cross-feature-imports" }]);
  });

  test("AC-3.3 a feature's own, server/core and core client imports are not reported", async () => {
    const entry = await check({
      "features/polls/poll-game.ts": "export const game = 1;\n",
      "server/core/feature.ts": "export const feature = 1;\n",
      "client/feature.ts": "export const clientFeature = 1;\n",
      "features/polls/options.ts": 'import { game } from "./poll-game";\nimport { feature } from "../../server/core/feature";\nexport const o = [game, feature];\n',
      "features/polls/client/x.tsx": 'import { clientFeature } from "../../../client/feature";\nimport { o } from "../options";\nexport const X = () => <div>{clientFeature}{o}</div>;\n',
    });
    expect(entry.status).toBe("pass");
    expect(entry.violations).toEqual([]);
  });

  test("AC-3.4 a feature test file importing another feature is not reported", async () => {
    const entry = await check({ ...scoring, "features/polls/options.test.ts": 'import { score } from "../trivia/scoring";\nexport const s = score;\n' });
    expect(entry.status).toBe("pass");
  });

  test("AC-4.1 the bootstrap imports the list and the list imports each feature", async () => {
    const entry = await check({ ...list, "server/main.ts": 'import { features } from "../features";\nexport const m = features;\n' });
    expect(entry.status).toBe("pass");
    expect(entry.violations).toEqual([]);
  });

  test("AC-4.2 server/main.ts importing a feature implementation is a violation", async () => {
    const entry = await check({ ...list, "server/main.ts": 'import { polls } from "../features/polls";\nexport const m = polls;\n' });
    expect(entry.status).toBe("fail");
    expect(entry.violations).toMatchObject([{ file: "server/main.ts", line: 1, rule: "server-main-only-imports-feature-list" }]);
  });

  test("AC-5.1 client/features.ts may import feature client implementations", async () => {
    const entry = await check({
      "features/polls/client/index.ts": "export const p = 1;\n",
      "features/trivia/client/index.ts": "export const t = 1;\n",
      "client/features.ts": 'import { p } from "../features/polls/client";\nimport { t } from "../features/trivia/client";\nexport const clientFeatures = [p, t];\n',
    });
    expect(entry.status).toBe("pass");
    expect(entry.violations).toEqual([]);
  });

  test("AC-6.1 the real repository passes with a non-empty graph", async () => {
    const entry = await checkArchitecture(path.join(import.meta.dir, "..", ".."));
    expect(entry.title).not.toBe("");
    expect(entry.status).toBe("pass");
    expect(entry.violations).toEqual([]);
    expect(Number(/in (\d+) production modules/.exec(entry.summary)?.[1])).toBeGreaterThan(50);
  });

  test("AC-6.2 files outside server, client and features are out of scope", async () => {
    const entry = await check({ ...list, "scripts/seed.ts": 'import { features } from "../features";\nexport const s = features;\n', "e2e/seed.ts": 'import { features } from "../features";\nexport const e = features;\n', "server/core/ok.ts": "export const ok = 1;\n" });
    expect(entry.status).toBe("pass");
    expect(entry.violations).toEqual([]);
  });
});
