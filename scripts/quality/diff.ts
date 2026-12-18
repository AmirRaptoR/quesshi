/** One file the change adds or modifies, with the head lines it adds (a modified line is an added one). */
export interface FileChange {
  path: string;
  /** The file's path on the base side: its old name after a rename, null when the change adds it. */
  basePath: string | null;
  added: { line: number; text: string }[];
}

/** Reads a unified diff. Deleted files are left out: they have no head lines to judge. */
export function parseDiff(diff: string): FileChange[] {
  const files: FileChange[] = [];
  let current: FileChange | null = null;
  let basePath: string | null = null;
  let inHunk = false;
  let line = 0;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      current = null;
      basePath = null;
      inHunk = false;
      continue;
    }
    if (!inHunk && raw.startsWith("--- ")) {
      basePath = raw === "--- /dev/null" ? null : raw.slice("--- a/".length);
      continue;
    }
    if (!inHunk && raw.startsWith("+++ ")) {
      current = raw === "+++ /dev/null" ? null : { path: raw.slice("+++ b/".length), basePath, added: [] };
      if (current) files.push(current);
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      inHunk = true;
      line = Number(hunk[1]);
      continue;
    }
    if (!current || !inHunk) continue;
    if (raw.startsWith("+")) current.added.push({ line: line++, text: raw.slice(1) });
    else if (raw.startsWith(" ")) line++;
  }
  return files;
}

function git(root: string, args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "core.quotePath=false", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString().trim()}`);
  return result.stdout.toString();
}

/** The commit the change is measured against: where HEAD left the given base revision. */
export const mergeBase = (root: string, base: string): string => git(root, ["merge-base", base, "HEAD"]).trim();

/** What the committed change adds and modifies relative to the base commit. */
export function changedFiles(root: string, baseCommit: string): FileChange[] {
  return parseDiff(git(root, ["diff", "--no-color", "--no-ext-diff", "--unified=0", "--find-renames", "--src-prefix=a/", "--dst-prefix=b/", baseCommit, "HEAD"]));
}

/** A file's text at a commit. */
export const fileAt = (root: string, commit: string, path: string): string => git(root, ["show", `${commit}:${path}`]);
