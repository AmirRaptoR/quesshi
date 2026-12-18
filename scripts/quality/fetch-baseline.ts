// Downloads the coverage-baseline artifact of a workflow's latest successful run on a branch, when it has one.
// Usage: bun scripts/quality/fetch-baseline.ts --workflow Release --branch main --out <dir>   (needs GH_TOKEN and GITHUB_REPOSITORY)
// No such run or artifact is normal before the first baseline exists: it prints why and writes nothing.
// Any failure to ask GitHub exits nonzero, so an outage never passes for a missing baseline.
import { parseArgs } from "node:util";

export const ARTIFACT = "coverage-baseline";

function gh(args: string[]): string {
  const result = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`gh ${args.join(" ")} failed: ${result.stderr.toString().trim()}`);
  return result.stdout.toString();
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { workflow: { type: "string" }, branch: { type: "string" }, out: { type: "string" } } });
  const repository = process.env.GITHUB_REPOSITORY;
  if (!values.workflow || !values.branch || !values.out || !repository) {
    console.error("Usage: GITHUB_REPOSITORY=owner/name bun scripts/quality/fetch-baseline.ts --workflow <name> --branch <branch> --out <dir>");
    process.exit(2);
  }
  try {
    const runs: { databaseId: number }[] = JSON.parse(gh(["run", "list", "--repo", repository, "--workflow", values.workflow, "--branch", values.branch, "--status", "success", "--limit", "1", "--json", "databaseId"]));
    const run = runs[0];
    if (!run) {
      console.log(`No successful ${values.workflow} run on ${values.branch} yet: no coverage baseline.`);
      process.exit(0);
    }
    const listing: { artifacts: { name: string; expired: boolean }[] } = JSON.parse(gh(["api", `repos/${repository}/actions/runs/${run.databaseId}/artifacts?name=${ARTIFACT}`]));
    if (!listing.artifacts.some((artifact) => artifact.name === ARTIFACT && !artifact.expired)) {
      console.log(`${values.workflow} run ${run.databaseId} has no ${ARTIFACT} artifact: no coverage baseline.`);
      process.exit(0);
    }
    gh(["run", "download", String(run.databaseId), "--repo", repository, "--name", ARTIFACT, "--dir", values.out]);
    console.log(`Fetched the coverage baseline of ${values.workflow} run ${run.databaseId}.`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
