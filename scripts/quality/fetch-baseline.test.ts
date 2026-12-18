import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const COMMAND = path.join(import.meta.dir, "fetch-baseline.ts");
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Runs the command against a fake `gh` that answers from the given environment. */
function fetchBaseline(fake: { runs?: string; artifacts?: string; apiFails?: boolean }) {
  const dir = mkdtempSync(path.join(tmpdir(), "quesshi-baseline-"));
  dirs.push(dir);
  const gh = path.join(dir, "gh");
  writeFileSync(
    gh,
    [
      "#!/bin/sh",
      'case "$1 $2" in',
      '  "run list") printf "%s" "$FAKE_RUNS" ;;',
      '  "run download") shift 2; while [ "$1" != "--dir" ]; do shift; done; mkdir -p "$2"; echo \'{"coveredLines":3,"executableLines":4}\' > "$2/coverage-baseline.json" ;;',
      '  api*) if [ -n "$FAKE_API_FAILS" ]; then echo "HTTP 502" >&2; exit 1; fi; printf "%s" "$FAKE_ARTIFACTS" ;;',
      "esac",
    ].join("\n"),
  );
  chmodSync(gh, 0o755);
  const out = path.join(dir, "baseline");
  const result = Bun.spawnSync(["bun", COMMAND, "--workflow", "Release", "--branch", "main", "--out", out], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: "owner/quesshi", FAKE_RUNS: fake.runs ?? '[{"databaseId":7}]', FAKE_ARTIFACTS: fake.artifacts ?? '{"artifacts":[]}', FAKE_API_FAILS: fake.apiFails ? "1" : "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { exitCode: result.exitCode, fetched: existsSync(path.join(out, "coverage-baseline.json")) };
}

describe("fetch-baseline", () => {
  test("downloads the baseline of the latest successful run", () => {
    expect(fetchBaseline({ artifacts: '{"artifacts":[{"name":"coverage-baseline","expired":false}]}' })).toEqual({ exitCode: 0, fetched: true });
  });

  test("a run without the artifact is a valid absent baseline", () => {
    expect(fetchBaseline({ artifacts: '{"artifacts":[]}' })).toEqual({ exitCode: 0, fetched: false });
  });

  test("no successful run yet is a valid absent baseline", () => {
    expect(fetchBaseline({ runs: "[]" })).toEqual({ exitCode: 0, fetched: false });
  });

  test("a failure to ask GitHub surfaces instead of passing for an absent baseline", () => {
    expect(fetchBaseline({ apiFails: true }).exitCode).not.toBe(0);
  });
});
