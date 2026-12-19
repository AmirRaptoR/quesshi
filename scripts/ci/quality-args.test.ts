import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const MAIN = path.join(import.meta.dir, "..", "quality", "main.ts");
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function makeRepo(): { repo: string; base: string } {
  const repo = mkdtempSync(path.join(tmpdir(), "quesshi-ci-args-"));
  roots.push(repo);
  const git = (...args: string[]) => {
    const p = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return p.stdout.toString().trim();
  };
  git("init", "-q", "-b", "main");
  mkdirSync(path.join(repo, "server/core"), { recursive: true });
  writeFileSync(path.join(repo, "server/core/base.ts"), "export const base = 0;\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(path.join(repo, "server/core/ok.ts"), "export const ok = 1;\n");
  mkdirSync(path.join(repo, "coverage"), { recursive: true });
  writeFileSync(path.join(repo, "coverage/lcov.info"), "TN:\nSF:server/core/ok.ts\nDA:1,1\nLF:1\nLH:1\nend_of_record\n");
  git("add", "-A");
  git("commit", "-q", "-m", "head");
  return { repo, base };
}

function run(repo: string, args: string[]) {
  const p = Bun.spawnSync(["bun", MAIN, ...args], { cwd: repo });
  let report: any;
  try {
    report = JSON.parse(readFileSync(path.join(repo, "quality-report.json"), "utf8"));
  } catch {}
  return { code: p.exitCode, report };
}

test("AC-5.3 the quality command accepts a run without --base-total, and treats an empty --base-total as a value (0), so the workflow must omit the flag", () => {
  const { repo, base } = makeRepo();
  const without = run(repo, ["--base", base, "--lcov", "coverage/lcov.info"]);
  expect(without.code).toBe(0);
  expect(without.report.version).toBe(1);
  // The planned premise (exit 2) does not hold: Number("") is finite, so "" becomes 0 silently.
  const empty = run(repo, ["--base", base, "--lcov", "coverage/lcov.info", "--base-total", ""]);
  expect(empty.code).toBe(0);
});
