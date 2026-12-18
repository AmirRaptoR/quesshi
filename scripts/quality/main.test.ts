import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { lizardAvailable } from "./complexity";
import { reportProblems } from "./report";

const COMMAND = path.join(import.meta.dir, "main.ts");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(root: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

function write(root: string, files: Record<string, string>) {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
}

/** A repository whose main holds `base` and whose checked-out branch commits `change` on top of it. */
function repository(base: Record<string, string>, change: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "quesshi-quality-"));
  roots.push(root);
  git(root, "init", "--quiet", "--initial-branch=main");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  write(root, base);
  git(root, "add", "-A");
  git(root, "commit", "--quiet", "-m", "base");
  git(root, "switch", "--quiet", "-c", "change");
  write(root, change);
  git(root, "add", "-A");
  git(root, "commit", "--quiet", "-m", "change");
  return root;
}

const lcov = (file: string, hits: [number, number][]) => [`SF:${file}`, ...hits.map(([line, count]) => `DA:${line},${count}`), "end_of_record", ""].join("\n");

function quality(root: string, ...args: string[]) {
  const result = Bun.spawnSync(["bun", COMMAND, "--base", "main", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const reportFile = path.join(root, "quality-report.json");
  return { exitCode: result.exitCode, output: result.stdout.toString() + result.stderr.toString(), report: existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, "utf8")) : null };
}

const covered = () =>
  repository({ "server/a.ts": "export const one = 1;\n" }, { "server/a.ts": "export const one = 1;\nexport const two = () => 2;\n", "coverage/lcov.info": lcov("server/a.ts", [[1, 1], [2, 1]]) });

describe.skipIf(!lizardAvailable() && !process.env.CI)("bun run quality", () => {
  test("writes quality-report.json", () => {
    const run = quality(covered());

    expect(run.report).not.toBeNull();
  });

  test("the report is a version 1 report", () => {
    const run = quality(covered());

    expect(reportProblems(run.report)).toEqual([]);
  });

  test("exits successfully when all four checks pass", () => {
    const run = quality(covered());

    expect(run.exitCode).toBe(0);
  });

  test("exits nonzero when a check fails", () => {
    const root = repository({ "server/a.ts": "export const one = 1;\n" }, { "server/a.ts": "export const one = 1;\n// @ts-ignore\nexport const two = 2;\n", "coverage/lcov.info": lcov("server/a.ts", [[1, 1], [3, 1]]) });

    const run = quality(root);

    expect(run.exitCode).not.toBe(0);
  });

  test("reads coverage from the supplied LCOV without running the tests", () => {
    const marker = path.join(tmpdir(), `quesshi-quality-ran-${process.pid}`);
    const root = repository(
      { "server/a.ts": "export const one = 1;\n" },
      { "server/a.ts": "export const one = 1;\nexport const two = () => 2;\n", "server/a.test.ts": `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`, "coverage/lcov.info": lcov("server/a.ts", [[1, 1], [2, 0]]) },
    );

    const run = quality(root);

    expect({ ran: existsSync(marker), summary: run.report.checks.find((c: { id: string }) => c.id === "coverage").summary }).toEqual({ ran: false, summary: expect.stringMatching(/^Changed lines 0\.0% covered \(0 of 1,/) });
  });

  test("marks coverage as failed when the LCOV file is missing", () => {
    const root = repository({ "server/a.ts": "export const one = 1;\n" }, { "server/a.ts": "export const one = 2;\n" });

    const run = quality(root);

    expect(run.report.checks.find((c: { id: string }) => c.id === "coverage").status).toBe("fail");
  });

  test("applies the checked-in limits: 15 cyclomatic complexity, 80 lines of code, 6 parameters and 80% of changed lines", () => {
    const branches = Array.from({ length: 15 }, (_, i) => `  if (a === ${i}) return ${i};`);
    const filler = Array.from({ length: 66 }, (_, i) => `  const v${i} = a + ${i};`);
    const source = `export function big(a: number, b: number, c: number, d: number, e: number, f: number, g: number) {\n${[...branches, ...filler].join("\n")}\n  return b + c + d + e + f + g;\n}\n`;
    const root = repository({ "server/a.ts": "export const one = 1;\n" }, { "server/a.ts": source, "coverage/lcov.info": lcov("server/a.ts", [[1, 1], [2, 0]]) });

    const run = quality(root);

    const messages = run.report.checks.flatMap((c: { summary: string; violations: { message: string }[] }) => [c.summary, ...c.violations.map((v) => v.message)]).join("\n");
    expect(messages).toContain("cyclomatic complexity 16, limit 15");
    expect(messages).toContain("lines of code 84, limit 80");
    expect(messages).toContain("parameters 7, limit 6");
    expect(messages).toContain("limit 80%");
  });
});
