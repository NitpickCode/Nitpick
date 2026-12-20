import { execFileSync } from "node:child_process";

export function buildGitDiffArgs(base?: string): string[] {
  return base ? ["diff", `${base}...HEAD`] : ["diff", "HEAD"];
}

export function runGitDiff(base?: string): string {
  return execFileSync("git", buildGitDiffArgs(base), {
    encoding: "utf8",
    maxBuffer: 50 * 1024 * 1024,
  });
}
