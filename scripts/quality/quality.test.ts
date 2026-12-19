import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const MAIN = path.join(import.meta.dir, "main.ts");
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}

function write(repo: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), text);
  }
}

/** A temp repo with a base commit and a head commit; returns the repo and the base sha. */
function makeRepo(head: Record<string, string>, base: Record<string, string> = { "server/core/base.ts": "export const base = 0;\n" }): { repo: string; base: string } {
  const repo = mkdtempSync(path.join(tmpdir(), "quesshi-quality-"));
  roots.push(repo);
  git(repo, "init", "-q", "-b", "main");
  write(repo, base);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const sha = git(repo, "rev-parse", "HEAD");
  write(repo, head);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "head");
  return { repo, base: sha };
}

/** LCOV for one file: `hits` maps line to hit count; totals default to the DA counts. */
function lcov(file: string, hits: Record<number, number>, totals?: { lf: number; lh: number }): string {
  const da = Object.entries(hits);
  const lf = totals?.lf ?? da.length;
  const lh = totals?.lh ?? da.filter(([, h]) => h > 0).length;
  return `TN:\nSF:${file}\n${da.map(([l, h]) => `DA:${l},${h}`).join("\n")}\nLF:${lf}\nLH:${lh}\nend_of_record\n`;
}
const allHit = (n: number): Record<number, number> => Object.fromEntries(Array.from({ length: n }, (_, i) => [i + 1, 1]));

function run(repo: string, args: string[]) {
  const p = Bun.spawnSync(["bun", MAIN, ...args], { cwd: repo });
  const reportFile = path.join(repo, "quality-report.json");
  const report = existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, "utf8")) : undefined;
  return { code: p.exitCode, stderr: p.stderr.toString(), stdout: p.stdout.toString(), report };
}

const entry = (report: any, id: string) => report.checks.find((c: any) => c.id === id);
const statuses = (report: any) => Object.fromEntries(report.checks.map((c: any) => [c.id, c.status]));
const OK = { "server/core/ok.ts": "export const ok = 1;\n" };
const cleanRepo = (extra: Record<string, string> = {}) => {
  const r = makeRepo({ ...OK, ...extra });
  write(r.repo, { "coverage/lcov.info": lcov("server/core/ok.ts", { 1: 1 }) });
  return r;
};
const STALE = JSON.stringify({ stale: true });

/** Strict validator of the version 1 contract, written from the issue text. */
function validate(report: any): void {
  expect(Object.keys(report).sort()).toEqual(["checks", "version"]);
  expect(report.version).toBe(1);
  expect(report.checks.map((c: any) => c.id).sort()).toEqual(["architecture", "complexity", "coverage", "suppressions"]);
  for (const c of report.checks) {
    expect(Object.keys(c).sort()).toEqual(["id", "status", "summary", "title", "violations"]);
    expect(typeof c.title === "string" && c.title !== "").toBe(true);
    expect(typeof c.summary === "string" && c.summary !== "").toBe(true);
    expect(["pass", "fail"]).toContain(c.status);
    for (const v of c.violations) {
      expect(Object.keys(v).every((k) => ["file", "line", "message"].includes(k))).toBe(true);
      expect(typeof v.file).toBe("string");
      expect(v.file).not.toMatch(/^(\/|\.|a\/|b\/)|\.\.|\\/);
      if (v.line !== undefined) expect(Number.isInteger(v.line) && v.line >= 1).toBe(true);
      expect(typeof v.message === "string" && v.message !== "").toBe(true);
    }
  }
}

describe("report writing", () => {
  test("AC-1.1 writes quality-report.json at the repo root, replacing an old one", () => {
    const { repo, base } = cleanRepo();
    write(repo, { "quality-report.json": STALE });
    const checkoutReport = path.join(import.meta.dir, "..", "..", "quality-report.json");
    const before = existsSync(checkoutReport) ? readFileSync(checkoutReport, "utf8") : null;
    const r = run(repo, ["--base", base, "--lcov", "coverage/lcov.info"]);
    expect(r.code).toBe(0);
    expect(r.report).toBeDefined();
    expect(r.report.stale).toBeUndefined();
    // The run must not touch the checkout's own report (which may exist from an earlier `bun run quality`).
    const after = existsSync(checkoutReport) ? readFileSync(checkoutReport, "utf8") : null;
    expect(after).toBe(before);
  });

  test("AC-1.2 a failing run still writes the report", () => {
    const { repo, base } = makeRepo({ "server/core/ok.ts": "export const ok = 1;\n// @ts-ignore\n" });
    write(repo, { "coverage/lcov.info": lcov("server/core/ok.ts", { 1: 1 }), "quality-report.json": STALE });
    const r = run(repo, ["--base", base]);
    expect(r.code).not.toBe(0);
    expect(r.report.stale).toBeUndefined();
    expect(entry(r.report, "suppressions").status).toBe("fail");
    expect(entry(r.report, "suppressions").violations.length).toBeGreaterThan(0);
  });
});

const ifs = (n: number) => Array.from({ length: n }, (_, i) => `  if (x === ${i}) r++;`).join("\n");
const bigFn = (n: number) => `export function big(x: number) {\n  let r = 0;\n${ifs(n)}\n  return r;\n}\n`;

describe("report contract", () => {
  test("AC-2.1 an all-pass report matches the version 1 contract", () => {
    const { repo, base } = cleanRepo();
    const r = run(repo, ["--base", base]);
    validate(r.report);
    expect(r.report.checks.map((c: any) => c.status)).toEqual(["pass", "pass", "pass", "pass"]);
    for (const c of r.report.checks) expect(c.violations).toEqual([]);
  });

  test("AC-2.2 violations of all four checks are normalised", () => {
    const ok = Array.from({ length: 10 }, (_, i) => (i === 1 ? "// @ts-ignore" : `export const v${i} = ${i};`)).join("\n") + "\n";
    const { repo, base } = makeRepo({
      "server/core/rooms.ts": 'import { score } from "../../features/trivia/scoring";\nexport const s = score;\n',
      "features/trivia/scoring.ts": "export const score = 1;\n",
      "server/core/big.ts": bigFn(16),
      "server/core/ok.ts": ok,
    });
    write(repo, { "coverage/lcov.info": lcov("server/core/ok.ts", { ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [i + 1, 0])), 1: 1, 3: 1 }) });
    const r = run(repo, ["--base", base]);
    validate(r.report);
    expect(r.report.checks.map((c: any) => c.status)).toEqual(["fail", "fail", "fail", "fail"]);
    for (const c of r.report.checks) for (const v of c.violations) expect(existsSync(path.join(repo, v.file))).toBe(true);
    const arch = entry(r.report, "architecture").violations[0];
    expect(arch.file).toBe("server/core/rooms.ts");
    expect(arch.line).toBe(1);
    expect(arch.message).toContain("server-no-feature-imports");
    const sup = entry(r.report, "suppressions").violations[0];
    expect(sup.message).toContain("type or compiler warning");
    expect(sup.message).not.toMatch(/\d+ ?%|limit/);
    const cx = entry(r.report, "complexity").violations[0].message;
    expect(cx).toContain("cyclomatic complexity");
    expect(cx).toContain("17");
    expect(cx).toContain("15");
  });

  test("AC-2.3 messages include the base value; an unchanged complexity passes", () => {
    const baseFiles = { "server/core/big.ts": bigFn(15) };
    const worse = makeRepo({ "server/core/big.ts": bigFn(16) }, baseFiles);
    write(worse.repo, { "coverage/lcov.info": lcov("server/core/big.ts", allHit(30)) });
    const r = run(worse.repo, ["--base", worse.base]);
    const c = entry(r.report, "complexity");
    expect(c.status).toBe("fail");
    expect(c.violations).toHaveLength(1);
    expect(c.violations[0].file).toBe("server/core/big.ts");
    expect(c.violations[0].line).toBe(1);
    expect(c.violations[0].message).toMatch(/17/);
    expect(c.violations[0].message).toMatch(/15/);
    expect(c.violations[0].message).toMatch(/base 16/);

    const same = makeRepo({ "server/core/big.ts": bigFn(15).replace("let r = 0;", "let r = 0; // cosmetic") }, baseFiles);
    write(same.repo, { "coverage/lcov.info": lcov("server/core/big.ts", allHit(30)) });
    const s = run(same.repo, ["--base", same.base]);
    expect(entry(s.report, "complexity").status).toBe("pass");
    expect(entry(s.report, "complexity").violations).toEqual([]);
  });

  test("AC-2.4 the base total drives a total-coverage violation", () => {
    const { repo, base } = makeRepo(OK);
    write(repo, { "coverage/lcov.info": lcov("server/core/ok.ts", { 1: 1 }, { lf: 20, lh: 17 }) });
    const a = run(repo, ["--base", base, "--base-total", "90"]);
    expect(a.code).not.toBe(0);
    const v = entry(a.report, "coverage").violations;
    expect(v).toHaveLength(1);
    expect(v[0].file).toBe("coverage/lcov.info");
    expect(v[0].line).toBeUndefined();
    expect(v[0].message).toContain("85");
    expect(v[0].message).toContain("90");
    const b = run(repo, ["--base", base, "--base-total", "85"]);
    expect(b.code).toBe(0);
    expect(entry(b.report, "coverage").status).toBe("pass");
    const c = run(repo, ["--base", base]);
    expect(c.code).toBe(0);
    expect(entry(c.report, "coverage").summary).toContain("No base total was available");
  });

  test("AC-2.5 changed-line violations report the percentage against the limit", () => {
    const { repo, base } = makeRepo({ "server/core/ok.ts": Array.from({ length: 5 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n" });
    write(repo, { "coverage/lcov.info": lcov("server/core/ok.ts", { 1: 1, 2: 1, 3: 1, 4: 0, 5: 0 }) });
    const r = run(repo, ["--base", base]);
    const c = entry(r.report, "coverage");
    expect(c.status).toBe("fail");
    expect(c.violations.map((v: any) => v.line)).toEqual([4, 5]);
    for (const v of c.violations) {
      expect(v.message).toContain("60");
      expect(v.message).toContain("80");
    }
  });
});

describe("exit code", () => {
  test("AC-3.1 exits 0 when all four checks pass", () => {
    const { repo, base } = cleanRepo();
    const r = run(repo, ["--base", base, "--base-total", "50"]);
    expect(r.code).toBe(0);
    expect(r.report.checks.map((c: any) => c.status)).toEqual(["pass", "pass", "pass", "pass"]);
  });

  const onlyFailing = (r: ReturnType<typeof run>, id: string) => {
    expect(r.code).not.toBe(0);
    for (const c of r.report.checks) expect(c.status).toBe(c.id === id ? "fail" : "pass");
  };

  test("AC-4.1 complexity alone fails the command", () => {
    const { repo, base } = makeRepo({ "server/core/big.ts": bigFn(16) });
    write(repo, { "coverage/lcov.info": lcov("server/core/big.ts", allHit(30)) });
    onlyFailing(run(repo, ["--base", base]), "complexity");
  });

  test("AC-4.2 coverage alone fails the command", () => {
    const { repo, base } = makeRepo(OK);
    write(repo, { "coverage/lcov.info": lcov("server/core/ok.ts", { 1: 0 }) });
    onlyFailing(run(repo, ["--base", base]), "coverage");
  });

  test("AC-4.3 architecture alone fails the command", () => {
    const { repo, base } = makeRepo({ "server/core/rooms.ts": 'import { score } from "../../features/trivia/scoring";\nexport const s = score;\n', "features/trivia/scoring.ts": "export const score = 1;\n" });
    write(repo, { "coverage/lcov.info": lcov("server/core/rooms.ts", allHit(2)) + lcov("features/trivia/scoring.ts", allHit(1)) });
    onlyFailing(run(repo, ["--base", base]), "architecture");
  });

  test("AC-4.4 suppressions alone fails the command", () => {
    const { repo, base } = makeRepo({ "server/core/ok.ts": "export const ok = 1;\n// eslint-disable-next-line\n" });
    write(repo, { "coverage/lcov.info": lcov("server/core/ok.ts", { 1: 1 }) });
    onlyFailing(run(repo, ["--base", base]), "suppressions");
  });

  test("AC-4.5 an unresolvable base fails and leaves no passing report", () => {
    const { repo } = cleanRepo();
    write(repo, { "quality-report.json": JSON.stringify({ version: 1, checks: [] }) });
    const r = run(repo, ["--base", "does-not-exist"]);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("does-not-exist");
    expect(r.report).toBeUndefined();
  });
});

describe("LCOV input", () => {
  test("AC-5.1 the verdict follows the supplied LCOV file", () => {
    const { repo, base } = makeRepo({ "server/core/ok.ts": Array.from({ length: 5 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n" });
    write(repo, { "reports/good.info": lcov("server/core/ok.ts", allHit(5)), "reports/bad.info": lcov("server/core/ok.ts", { 1: 1, 2: 1, 3: 0, 4: 0, 5: 0 }) });
    const good = run(repo, ["--base", base, "--lcov", "reports/good.info"]);
    expect(good.code).toBe(0);
    expect(entry(good.report, "coverage").summary).toContain("100%");
    const bad = run(repo, ["--base", base, "--lcov", "reports/bad.info"]);
    expect(bad.code).not.toBe(0);
    expect(entry(bad.report, "coverage").status).toBe("fail");
    expect(entry(bad.report, "coverage").summary).toContain("40%");
  });

  test("AC-5.2 never runs the test suite", () => {
    const marker = `bun -e "require('fs').writeFileSync('ran-tests.marker','x')"`;
    const { repo, base } = makeRepo({
      ...OK,
      "package.json": JSON.stringify({ scripts: { test: marker, check: marker, coverage: marker } }),
      "server/core/marker.test.ts": `import { test } from "bun:test";\nimport { writeFileSync } from "node:fs";\ntest("m", () => writeFileSync("ran-tests.marker", "x"));\n`,
    });
    write(repo, { "coverage/lcov.info": lcov("server/core/ok.ts", { 1: 1 }) + lcov("server/core/marker.test.ts", allHit(3)) });
    const r = run(repo, ["--base", base]);
    expect(r.code).toBe(0);
    expect(existsSync(path.join(repo, "ran-tests.marker"))).toBe(false);
  });

  test("AC-6.1 a missing LCOV file fails only coverage", () => {
    const { repo, base } = makeRepo(OK);
    const r = run(repo, ["--base", base, "--lcov", "reports/nope.info"]);
    expect(r.code).not.toBe(0);
    validate(r.report);
    expect(statuses(r.report)).toEqual({ complexity: "pass", coverage: "fail", architecture: "pass", suppressions: "pass" });
    const v = entry(r.report, "coverage").violations[0];
    expect(v.file).toBe("reports/nope.info");
    expect(v.message).toMatch(/missing|unreadable/);
  });

  test("AC-6.2 defaults to coverage/lcov.info", () => {
    const { repo, base } = makeRepo(OK);
    const missing = run(repo, ["--base", base]);
    expect(missing.code).not.toBe(0);
    expect(entry(missing.report, "coverage").status).toBe("fail");
    expect(entry(missing.report, "coverage").violations[0].file).toBe("coverage/lcov.info");
    write(repo, { "coverage/lcov.info": lcov("server/core/ok.ts", { 1: 1 }) });
    const present = run(repo, ["--base", base]);
    expect(present.code).toBe(0);
    expect(entry(present.report, "coverage").status).toBe("pass");
  });
});

describe("limits", () => {
  test("AC-7.1 limits.json holds the four limits and is tracked", () => {
    const file = path.join(import.meta.dir, "limits.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ complexity: { ccn: 15, nloc: 80, params: 6 }, coverage: { changedLines: 80 } });
    expect(Bun.spawnSync(["git", "ls-files", "--error-unmatch", "scripts/quality/limits.json"], { cwd: path.join(import.meta.dir, "..", "..") }).exitCode).toBe(0);
  });

  const nlocFn = (name: string, statements: number) => `export function ${name}(x: number) {\n${Array.from({ length: statements }, (_, i) => `  x += ${i};`).join("\n")}\n  return x;\n}\n`;
  const edge = (ccn: number, nloc: number, params: number) => {
    const ps = Array.from({ length: params }, (_, i) => `p${i}: number`).join(", ");
    return [`export function branchy(x: number) {\n  let r = 0;\n${ifs(ccn - 1)}\n  return r;\n}\n`, nlocFn("long", nloc - 3), `export function wide(${ps}) {\n  return p0;\n}\n`].join("");
  };

  test("AC-7.2 complexity limits are enforced at the boundary", () => {
    const at = makeRepo({ "server/core/edge.ts": edge(15, 80, 6) });
    const text = readFileSync(path.join(at.repo, "server/core/edge.ts"), "utf8");
    write(at.repo, { "coverage/lcov.info": lcov("server/core/edge.ts", allHit(text.split("\n").length)) });
    const a = run(at.repo, ["--base", at.base]);
    expect(entry(a.report, "complexity").violations).toEqual([]);
    expect(a.code).toBe(0);

    const over = makeRepo({ "server/core/edge.ts": edge(16, 81, 7) });
    write(over.repo, { "coverage/lcov.info": lcov("server/core/edge.ts", allHit(text.split("\n").length + 10)) });
    const o = run(over.repo, ["--base", over.base]);
    expect(o.code).not.toBe(0);
    const v = entry(o.report, "complexity").violations;
    expect(v).toHaveLength(3);
    const find = (metric: string) => v.find((x: any) => x.message.includes(metric));
    expect(find("cyclomatic complexity").message).toMatch(/16.*15/);
    expect(find("lines of code").message).toMatch(/81.*80/);
    expect(find("parameters").message).toMatch(/7.*6/);
    for (const x of v) expect(Number.isInteger(x.line)).toBe(true);
  });

  test("AC-7.3 changed-line coverage is enforced at 80%", () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";
    const hits = (n: number, hit: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [i + 1, i < hit ? 1 : 0]));
    const cases: Array<[number, number, boolean]> = [[10, 8, true], [10, 7, false], [5, 4, true]];
    for (const [n, hit, passes] of cases) {
      const { repo, base } = makeRepo({ "server/core/ok.ts": lines(n) });
      write(repo, { "coverage/lcov.info": lcov("server/core/ok.ts", hits(n, hit)) });
      const r = run(repo, ["--base", base]);
      expect(entry(r.report, "coverage").status).toBe(passes ? "pass" : "fail");
      expect(r.code === 0).toBe(passes);
      if (!passes) {
        const msg = entry(r.report, "coverage").violations[0].message;
        expect(msg).toContain("70");
        expect(msg).toContain("80");
      }
    }
  });
});

describe("documentation", () => {
  const root = path.join(import.meta.dir, "..", "..");
  test("AC-8.1 AGENTS.md documents running the quality command before pushing", () => {
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
    expect(pkg.scripts.quality).toContain("scripts/quality/main.ts");
    const doc = readFileSync(path.join(root, "AGENTS.md"), "utf8");
    expect(doc).toContain("`bun run quality");
    expect(doc).toContain("`bun run check` must pass before you push.");
    expect(doc).toMatch(/bun run quality. must also be run before you push/);
    expect(doc).toContain("bun test --coverage --coverage-reporter=lcov");
    expect(doc).toContain("coverage/lcov.info");
    expect(doc).toContain("--base");
    expect(doc).toContain("origin/main");
  });
});
