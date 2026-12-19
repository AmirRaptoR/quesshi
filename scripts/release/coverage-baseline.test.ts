import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const HELPER = path.join(import.meta.dir, "coverage-baseline.ts");
const MAIN = path.join(import.meta.dir, "../quality/main.ts");
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(path.join(tmpdir(), "quesshi-baseline-"));
  roots.push(d);
  return d;
};

type FakeGh = {
  runs?: number[];
  artifacts?: Record<number, { name: string; expired: boolean }[]>;
  baselines?: Record<number, string>;
  failList?: string;
  failArtifacts?: string;
  failDownload?: string;
};

/** A fake `gh` on PATH standing in for GitHub; it logs each call and serves `spec`. */
function fakeGh(dir: string, spec: FakeGh): string {
  const bin = path.join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(dir, "spec.json"), JSON.stringify(spec));
  const script = `#!/usr/bin/env bun
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
const spec = JSON.parse(readFileSync(${JSON.stringify(path.join(dir, "spec.json"))}, "utf8"));
const a = process.argv.slice(2);
appendFileSync(${JSON.stringify(path.join(dir, "gh.log"))}, a.join(" ") + "\\n");
const fail = (m) => { console.error(m); process.exit(1); };
const val = (f) => a[a.indexOf(f) + 1];
if (a[0] === "run" && a[1] === "list") {
  for (const [f, v] of [["--workflow", "Release"], ["--branch", "main"], ["--status", "success"], ["--event", "push"]]) if (val(f) !== v) fail("bad " + f);
  if (spec.failList) fail(spec.failList);
  console.log(JSON.stringify((spec.runs ?? []).map((databaseId) => ({ databaseId }))));
} else if (a[0] === "api") {
  if (spec.failArtifacts) fail(spec.failArtifacts);
  const id = /runs\\/(\\d+)\\//.exec(a[1])[1];
  console.log(JSON.stringify({ artifacts: spec.artifacts?.[id] ?? [] }));
} else if (a[0] === "run" && a[1] === "download") {
  if (spec.failDownload) fail(spec.failDownload);
  mkdirSync(val("--dir"), { recursive: true });
  writeFileSync(val("--dir") + "/coverage-baseline.json", spec.baselines[a[2]]);
} else fail("unexpected gh call: " + a.join(" "));
`;
  writeFileSync(path.join(bin, "gh"), script);
  chmodSync(path.join(bin, "gh"), 0o755);
  return bin;
}

function helper(dir: string, args: string[], bin?: string) {
  const p = Bun.spawnSync([process.execPath, HELPER, ...args], { cwd: dir, env: { ...process.env, PATH: `${bin ?? ""}:${process.env.PATH}` } });
  return { code: p.exitCode, out: p.stdout.toString().trim(), err: p.stderr.toString() };
}

const GOOD = (c: number, e: number) => JSON.stringify({ coveredLines: c, executableLines: e });
const ART = [{ name: "coverage-baseline", expired: false }];
const fetchArgs = ["fetch", "--repo", "o/r", "--current-run", "400", "--out", "prev.json"];

describe("fetch", () => {
  test("AC-4.1 returns the baseline of the latest earlier successful run", () => {
    const dir = tmp();
    const bin = fakeGh(dir, { runs: [400, 300, 200], artifacts: { 300: ART, 200: ART }, baselines: { 300: GOOD(820, 1000), 200: GOOD(1, 2) } });
    const r = helper(dir, fetchArgs, bin);
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(path.join(dir, "prev.json"), "utf8"))).toEqual({ coveredLines: 820, executableLines: 1000 });
    const log = readFileSync(path.join(dir, "gh.log"), "utf8");
    expect(log).not.toMatch(/runs\/(200|400)\/|download (200|400)/);
  });

  test("AC-4.3 no earlier run is an absent baseline, not an error", () => {
    for (const runs of [[], [400]]) {
      const dir = tmp();
      const r = helper(dir, fetchArgs, fakeGh(dir, { runs }));
      expect(r.code).toBe(0);
      expect(existsSync(path.join(dir, "prev.json"))).toBe(false);
    }
  });

  test("AC-4.4a a latest run without artifacts is absent, with no fallback to older runs", () => {
    const dir = tmp();
    const r = helper(dir, fetchArgs, fakeGh(dir, { runs: [300, 200], artifacts: { 300: [], 200: ART }, baselines: { 200: GOOD(1, 2) } }));
    expect(r.code).toBe(0);
    expect(existsSync(path.join(dir, "prev.json"))).toBe(false);
  });

  test("AC-4.4b an expired artifact is absent", () => {
    const dir = tmp();
    const r = helper(dir, fetchArgs, fakeGh(dir, { runs: [300], artifacts: { 300: [{ name: "coverage-baseline", expired: true }] } }));
    expect(r.code).toBe(0);
    expect(existsSync(path.join(dir, "prev.json"))).toBe(false);
  });

  test.each([
    ["the run list", { runs: [300], failList: "HTTP 401: Bad credentials" }, "HTTP 401: Bad credentials"],
    ["the artifact listing", { runs: [300], failArtifacts: "HTTP 502" }, "HTTP 502"],
    ["the download", { runs: [300], artifacts: { 300: ART }, failDownload: "download exploded" }, "download exploded"],
  ] as [string, FakeGh, string][])("AC-4.5 a failing gh %s surfaces", (_, spec, text) => {
    const dir = tmp();
    const r = helper(dir, fetchArgs, fakeGh(dir, spec));
    expect(r.code).not.toBe(0);
    expect(r.err).toContain(text);
    expect(existsSync(path.join(dir, "prev.json"))).toBe(false);
  });

  test("AC-4.6 a malformed downloaded baseline fails the lookup", () => {
    const dir = tmp();
    const r = helper(dir, fetchArgs, fakeGh(dir, { runs: [300], artifacts: { 300: ART }, baselines: { 300: "{}" } }));
    expect(r.code).not.toBe(0);
    expect(existsSync(path.join(dir, "prev.json"))).toBe(false);
  });
});

const MALFORMED: [string, string][] = [
  ["not json", "nope"],
  ["empty object", "{}"],
  ["missing executableLines", '{"coveredLines":5}'],
  ["string count", '{"coveredLines":"5","executableLines":10}'],
  ["covered above executable", '{"coveredLines":11,"executableLines":10}'],
  ["negative count", '{"coveredLines":-1,"executableLines":10}'],
  ["fractional count", '{"coveredLines":1.5,"executableLines":10}'],
];

describe("percent", () => {
  test.each(MALFORMED)("AC-4.6 rejects a baseline that is %s", (_, text) => {
    const dir = tmp();
    writeFileSync(path.join(dir, "b.json"), text);
    const r = helper(dir, ["percent", "--baseline", "b.json"]);
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/Baseline/);
    expect(r.out).toBe("");
  });
});

/** Runs the real quality command in a temp git repo whose head changes no instrumented line. */
function quality(lcovText: string, baseTotal: string) {
  const dir = tmp();
  const git = (...a: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@e.com", ...a], { cwd: dir });
  git("init", "-q", "-b", "main");
  mkdirSync(path.join(dir, "server/core"), { recursive: true });
  writeFileSync(path.join(dir, "server/core/ok.ts"), "export const ok = 1;\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  const base = new TextDecoder().decode(git("rev-parse", "HEAD").stdout).trim();
  writeFileSync(path.join(dir, "README.md"), "docs\n");
  git("add", "-A");
  git("commit", "-q", "-m", "head");
  mkdirSync(path.join(dir, "coverage"));
  writeFileSync(path.join(dir, "coverage/lcov.info"), lcovText);
  const p = Bun.spawnSync([process.execPath, MAIN, "--base", base, "--lcov", "coverage/lcov.info", "--base-total", baseTotal], { cwd: dir });
  const report = JSON.parse(readFileSync(path.join(dir, "quality-report.json"), "utf8"));
  return { code: p.exitCode, coverage: report.checks.find((c: any) => c.id === "coverage") };
}
const lcovFile = (name: string, lf: number, lh: number) => `TN:\nSF:${name}\nLF:${lf}\nLH:${lh}\nend_of_record\n`;

describe("precision against the quality command", () => {
  test("AC-4.2 a 2/3 baseline is not rounded and an unchanged total passes", () => {
    const dir = tmp();
    writeFileSync(path.join(dir, "b.json"), GOOD(2, 3));
    const r = helper(dir, ["percent", "--baseline", "b.json"]);
    expect(r.code).toBe(0);
    expect(Number(r.out)).toBe((2 / 3) * 100);
    const q = quality(lcovFile("server/core/ok.ts", 3, 2), r.out);
    expect(q.code).toBe(0);
    expect(q.coverage.status).toBe("pass");
  });

  test("AC-7.2 written counts compare equal to the same LCOV", () => {
    const dir = tmp();
    const text = lcovFile("a.ts", 10, 7) + lcovFile("b.ts", 5, 5);
    writeFileSync(path.join(dir, "lcov.info"), text);
    expect(helper(dir, ["write", "--lcov", "lcov.info", "--out", "b.json"]).code).toBe(0);
    const pct = helper(dir, ["percent", "--baseline", "b.json"]);
    expect(pct.out).toBe("80");
    const q = quality(text, pct.out);
    expect(q.code).toBe(0);
    expect(q.coverage.summary).toContain("Total line coverage 80% meets the base total 80%");
  });
});

describe("write", () => {
  test("AC-7.1 writes exactly the total line counts", () => {
    const dir = tmp();
    writeFileSync(path.join(dir, "lcov.info"), lcovFile("a.ts", 10, 7) + lcovFile("b.ts", 5, 5));
    const r = helper(dir, ["write", "--lcov", "lcov.info", "--out", "coverage-baseline.json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(path.join(dir, "coverage-baseline.json"), "utf8"))).toEqual({ coveredLines: 12, executableLines: 15 });
  });

  test("AC-7.3a a missing LCOV writes nothing", () => {
    const dir = tmp();
    const r = helper(dir, ["write", "--lcov", "nope.info", "--out", "b.json"]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("LCOV");
    expect(existsSync(path.join(dir, "b.json"))).toBe(false);
  });

  test("AC-7.3b an LCOV without LF records writes nothing", () => {
    const dir = tmp();
    writeFileSync(path.join(dir, "lcov.info"), "");
    const r = helper(dir, ["write", "--lcov", "lcov.info", "--out", "b.json"]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("LCOV");
    expect(existsSync(path.join(dir, "b.json"))).toBe(false);
  });
});
