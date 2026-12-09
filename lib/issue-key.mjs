import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ArgumentError } from "@jackwener/opencli/errors";

export const trackerOrigin = "https://tracker.yandex.ru";
export const issuePattern = /^[A-Z][A-Z0-9_]*-[1-9]\d*$/;
export const imageRefPattern = /^img-[a-f0-9]{16}$/;
const branchKeyPattern = new RegExp("(?<![A-Za-z0-9_])" + issuePattern.source.slice(1, -1) + "(?![A-Za-z0-9_])", "g");
const gitExecutable = process.env.TRACKER_READER_GIT || "git";
const runFile = promisify(execFile);

export function issueFromUrl(value) {
  try {
    const url = new URL(value);
    const key = url.pathname.slice(1);
    return url.origin === trackerOrigin && issuePattern.test(key) ? key : undefined;
  } catch {
    return undefined;
  }
}
export async function resolveIssue(args, repo = process.cwd(), activeFallback = false) {
  if (!validToolArgs(args)) throw new ArgumentError("Pass one valid issue key or Git branch name.");
  if (args.issue) return args.issue;

  let branch = args.branch;
  if (branch === undefined) {
    try {
      const { stdout } = await runFile(gitExecutable, ["branch", "--show-current"], {
        cwd: repo, encoding: "utf8", timeout: 5_000, windowsHide: true,
      });
      branch = stdout.trim();
    } catch {
      if (activeFallback) return undefined;
      throw new ArgumentError("Cannot read the current Git branch. Pass the issue key explicitly.");
    }
  }

  const keys = [...new Set(branch.match(branchKeyPattern) ?? [])];
  if (keys.length === 1) return keys[0];
  if (!keys.length && activeFallback && args.branch === undefined) return undefined;
  const problem = keys.length ? "Multiple issue keys in branch" : "No issue key in branch";
  throw new ArgumentError(problem + ". Pass the issue key explicitly.");
}

export function validToolArgs(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  const keys = Object.keys(args);
  if (!keys.length) return true;
  if (keys.length !== 1) return false;
  if (keys[0] === "issue") return typeof args.issue === "string" && issuePattern.test(args.issue);
  return keys[0] === "branch" && typeof args.branch === "string" && args.branch.length > 0 && args.branch.length <= 256;
}

export function validImageRefs(refs) {
  return Array.isArray(refs) && refs.length > 0
    && new Set(refs).size === refs.length && refs.every((ref) => typeof ref === "string" && imageRefPattern.test(ref));
}

