import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkComplexity, DEFAULT_COMPLEXITY_LIMITS, gitComplexityIo, type ChangedFile, type ComplexityIo, type FunctionMetrics } from "./complexity";

type Fn = Partial<FunctionMetrics> & { name: string; startLine: number };
const fn = (f: Fn): FunctionMetrics => ({ endLine: f.startLine + 10, ccn: 1, nloc: 10, params: 1, ...f });

/** Metrics fixtures: each file's head/base "source" is its path with a suffix, measured from the tables. */
function fixture(head: Record<string, Fn[]>, base: Record<string, Fn[]> = {}): ComplexityIo {
  return {
    readHead: async (file) => (file in head ? `head:${file}` : null),
    readBase: async (file) => (file in base ? `base:${file}` : null),
    measure: async (source) => {
      const [side, file] = [source.slice(0, 4), source.slice(5)];
      return (side === "head" ? head : base)[file]!.map(fn);
    },
  };
}
const changed = (file: string, start: number, end: number): ChangedFile => ({ path: file, changedLines: [{ start, end }] });
const run = (files: ChangedFile[], io: ComplexityIo) => checkComplexity({ files, io });

describe("added functions", () => {
  test("AC-1.1 reports an added function above the complexity limit", async () => {
    const entry = await run([changed("server/core/example.ts", 10, 40)], fixture({ "server/core/example.ts": [{ name: "route", startLine: 10, ccn: 16, nloc: 30, params: 2 }] }));
    expect(entry.id).toBe("complexity");
    expect(entry.title).not.toBe("");
    expect(entry.summary).not.toBe("");
    expect(entry.status).toBe("fail");
    expect(entry.violations).toEqual([{ file: "server/core/example.ts", line: 10, metric: "cyclomatic complexity", value: 16, limit: 15 }]);
    expect("base" in entry.violations[0]!).toBe(false);
  });

  test("AC-1.2 enforces the lines and parameter limits", async () => {
    const entry = await run([changed("client/example.tsx", 1, 100)], fixture({ "client/example.tsx": [{ name: "big", startLine: 1, endLine: 40, nloc: 81, ccn: 3, params: 2 }, { name: "wide", startLine: 50, nloc: 10, ccn: 3, params: 7 }] }));
    expect(entry.status).toBe("fail");
    expect(entry.violations).toEqual([
      { file: "client/example.tsx", line: 1, metric: "lines of code", value: 81, limit: 80 },
      { file: "client/example.tsx", line: 50, metric: "parameters", value: 7, limit: 6 },
    ]);
  });

  test("AC-1.3 a value exactly at the limit passes", async () => {
    const entry = await run([changed("features/trivia/example.ts", 1, 20)], fixture({ "features/trivia/example.ts": [{ name: "f", startLine: 1, ccn: 15, nloc: 80, params: 6 }] }));
    expect(entry.status).toBe("pass");
    expect(entry.summary).not.toBe("");
    expect(entry.violations).toEqual([]);
  });

  test("AC-1.4 reports one violation per metric", async () => {
    const entry = await run([changed("server/a.ts", 1, 20)], fixture({ "server/a.ts": [{ name: "f", startLine: 1, ccn: 20, nloc: 100, params: 3 }] }));
    expect(entry.violations.map((v) => [v.line, v.metric, v.value, v.limit])).toEqual([
      [1, "cyclomatic complexity", 20, 15],
      [1, "lines of code", 100, 80],
    ]);
  });

  test("AC-1.5 a file missing at the base has no exception", async () => {
    const entry = await run([changed("server/new-file.ts", 1, 30)], fixture({ "server/new-file.ts": [{ name: "f", startLine: 1, ccn: 16 }] }));
    expect(entry.violations).toEqual([{ file: "server/new-file.ts", line: 1, metric: "cyclomatic complexity", value: 16, limit: 15 }]);
  });

  test("AC-1.6 ignores files outside server, client and features or not TypeScript", async () => {
    const huge = [{ name: "f", startLine: 1, ccn: 40 }];
    const files = ["scripts/quality/huge.ts", "e2e/huge.ts", "server/readme.md", "server/ok.ts"].map((f) => changed(f, 1, 50));
    const entry = await run(files, fixture({ "scripts/quality/huge.ts": huge, "e2e/huge.ts": huge, "server/readme.md": huge, "server/ok.ts": [{ name: "small", startLine: 1 }] }));
    expect(entry.status).toBe("pass");
    expect(entry.violations).toEqual([]);
  });
});

describe("modified functions", () => {
  test("AC-2.1 crossing the limit from exactly at it is a violation with the base value", async () => {
    const entry = await run([changed("client/page.tsx", 20, 60)], fixture({ "client/page.tsx": [{ name: "render", startLine: 20, ccn: 16 }] }, { "client/page.tsx": [{ name: "render", startLine: 20, ccn: 15 }] }));
    expect(entry.status).toBe("fail");
    expect(entry.violations).toEqual([{ file: "client/page.tsx", line: 20, metric: "cyclomatic complexity", value: 16, limit: 15, base: 15 }]);
  });

  test("AC-2.2 judges every metric separately", async () => {
    const entry = await run([changed("server/m.ts", 1, 100)], fixture(
      { "server/m.ts": [{ name: "a", startLine: 1, ccn: 5, nloc: 90, params: 7 }, { name: "b", startLine: 50, ccn: 25 }] },
      { "server/m.ts": [{ name: "a", startLine: 1, ccn: 5, nloc: 40, params: 3 }, { name: "b", startLine: 50, ccn: 10 }] },
    ));
    expect(entry.violations).toEqual([
      { file: "server/m.ts", line: 1, metric: "lines of code", value: 90, limit: 80, base: 40 },
      { file: "server/m.ts", line: 1, metric: "parameters", value: 7, limit: 6, base: 3 },
      { file: "server/m.ts", line: 50, metric: "cyclomatic complexity", value: 25, limit: 15, base: 10 },
    ]);
  });

  test("AC-3.1 an over-limit metric that grows is a violation", async () => {
    const entry = await run([changed("server/core/rooms.ts", 1, 20)], fixture({ "server/core/rooms.ts": [{ name: "handle", startLine: 1, ccn: 19 }] }, { "server/core/rooms.ts": [{ name: "handle", startLine: 1, ccn: 18 }] }));
    expect(entry.status).toBe("fail");
    expect(entry.violations).toEqual([{ file: "server/core/rooms.ts", line: 1, metric: "cyclomatic complexity", value: 19, limit: 15, base: 18 }]);
  });

  test("AC-3.2 growth applies to lines and parameters", async () => {
    const entry = await run([changed("server/g.ts", 1, 20)], fixture({ "server/g.ts": [{ name: "f", startLine: 1, ccn: 2, nloc: 86, params: 9 }] }, { "server/g.ts": [{ name: "f", startLine: 1, ccn: 2, nloc: 85, params: 8 }] }));
    expect(entry.violations.map((v) => [v.metric, v.value, v.base])).toEqual([["lines of code", 86, 85], ["parameters", 9, 8]]);
  });

  test("AC-3.3 a constant metric does not excuse another that worsened", async () => {
    const entry = await run([changed("server/g.ts", 1, 20)], fixture({ "server/g.ts": [{ name: "f", startLine: 1, ccn: 20, nloc: 50, params: 7 }] }, { "server/g.ts": [{ name: "f", startLine: 1, ccn: 20, nloc: 50, params: 3 }] }));
    expect(entry.violations).toEqual([{ file: "server/g.ts", line: 1, metric: "parameters", value: 7, limit: 6, base: 3 }]);
  });

  test("AC-4.1 an over-limit metric equal to the base passes", async () => {
    const entry = await run([changed("server/core/rooms.ts", 1, 20)], fixture({ "server/core/rooms.ts": [{ name: "handle", startLine: 1, ccn: 18 }] }, { "server/core/rooms.ts": [{ name: "handle", startLine: 1, ccn: 18 }] }));
    expect(entry.status).toBe("pass");
    expect(entry.summary).not.toBe("");
    expect(entry.violations).toEqual([]);
  });

  test("AC-4.2 matches the base function by name when its line moved", async () => {
    const entry = await run([changed("server/core/rooms.ts", 25, 40)], fixture({ "server/core/rooms.ts": [{ name: "handle", startLine: 25, ccn: 18 }] }, { "server/core/rooms.ts": [{ name: "handle", startLine: 10, ccn: 18 }] }));
    expect(entry.violations).toEqual([]);
  });

  test("AC-5.1 a metric that decreased but is still over the limit passes", async () => {
    const entry = await run([changed("server/d.ts", 1, 20)], fixture({ "server/d.ts": [{ name: "f", startLine: 1, ccn: 17, nloc: 100, params: 7 }] }, { "server/d.ts": [{ name: "f", startLine: 1, ccn: 22, nloc: 120, params: 9 }] }));
    expect(entry.status).toBe("pass");
    expect(entry.violations).toEqual([]);
  });
});

describe("unchanged functions", () => {
  const head = { "server/core/big.ts": [{ name: "legacy", startLine: 1, endLine: 120, ccn: 30, nloc: 120 }, { name: "small", startLine: 130, endLine: 140, ccn: 2 }] };

  test("AC-6.1 an untouched over-limit function in a changed file is not reported", async () => {
    const entry = await run([changed("server/core/big.ts", 132, 134)], fixture(head, head));
    expect(entry.status).toBe("pass");
    expect(entry.violations).toEqual([]);
  });

  test("AC-6.2 an added over-limit function is reported while the untouched one is not", async () => {
    const withFresh = { "server/core/big.ts": [...head["server/core/big.ts"], { name: "fresh", startLine: 150, endLine: 170, ccn: 16 }] };
    const file: ChangedFile = { path: "server/core/big.ts", changedLines: [{ start: 132, end: 134 }, { start: 150, end: 170 }] };
    const entry = await run([file], fixture(withFresh, head));
    expect(entry.violations).toEqual([{ file: "server/core/big.ts", line: 150, metric: "cyclomatic complexity", value: 16, limit: 15 }]);
  });
});

describe("real Lizard on TSX with a real Git base", () => {
  let repo = "";
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
  };
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), text);
  };
  const widget = (branches: number, extra = "") =>
    `import { h } from "preact";\n\nexport function Widget(props: { n: number }) {\n${extra}${Array.from({ length: branches }, (_, i) => `  if (props.n === ${i}) console.log(${i});\n`).join("")}  return <div>{props.n}</div>;\n}\n`;
  const lines = (file: string) => ({ path: file, changedLines: [{ start: 1, end: readFileSync(path.join(repo, file), "utf8").split("\n").length }] });
  const begin = (baseText: string | null) => {
    repo = mkdtempSync(path.join(tmpdir(), "quesshi-complexity-"));
    git("init", "-q");
    write("README.md", "x");
    if (baseText !== null) write("client/Widget.tsx", baseText);
    git("add", "-A");
    git("commit", "-qm", "base");
    return git("rev-parse", "HEAD");
  };

  test("AC-7.1 reports a changed TSX function over the complexity limit", async () => {
    const rev = begin("export const x = 1;\n");
    write("client/Widget.tsx", widget(15));
    const entry = await checkComplexity({ files: [lines("client/Widget.tsx")], io: gitComplexityIo(repo, rev), limits: DEFAULT_COMPLEXITY_LIMITS });
    expect(entry.status).toBe("fail");
    expect(entry.violations).toEqual([{ file: "client/Widget.tsx", line: 3, metric: "cyclomatic complexity", value: 16, limit: 15 }]);
  });

  test("AC-7.2 reads the base from Git: equal passes, growth reports the base value", async () => {
    const rev = begin(widget(15));
    write("client/Widget.tsx", widget(15, "  const unused = props.n;\n"));
    const equal = await checkComplexity({ files: [lines("client/Widget.tsx")], io: gitComplexityIo(repo, rev) });
    expect(equal.status).toBe("pass");
    expect(equal.violations).toEqual([]);
    write("client/Widget.tsx", widget(16));
    const grown = await checkComplexity({ files: [lines("client/Widget.tsx")], io: gitComplexityIo(repo, rev) });
    expect(grown.violations).toEqual([{ file: "client/Widget.tsx", line: 3, metric: "cyclomatic complexity", value: 17, limit: 15, base: 16 }]);
  });

  test("AC-7.3 lines and parameters come from Lizard output", async () => {
    const rev = begin(null);
    write("features/example/Panel.tsx", "export function Panel(a: number, b: number, c: number) {\n  const x = a;\n  const y = b;\n  const z = c;\n  const w = x + y;\n  const v = w + z;\n  const u = v + 1;\n  return <p>{u}</p>;\n}\n");
    const entry = await checkComplexity({ files: [lines("features/example/Panel.tsx")], io: gitComplexityIo(repo, rev), limits: { ccn: 15, nloc: 5, params: 2 } });
    expect(entry.violations).toEqual([
      { file: "features/example/Panel.tsx", line: 1, metric: "lines of code", value: 9, limit: 5 },
      { file: "features/example/Panel.tsx", line: 1, metric: "parameters", value: 3, limit: 2 },
    ]);
  });
});
