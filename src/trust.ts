import { execFile } from "node:child_process";
import path from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { TaskConfig, parseConfig } from "./config.js";
import { FetchFn, HTTP_TIMEOUT_MS } from "./heroku.js";

const execFileAsync = promisify(execFile);
const GITHUB_API = "https://api.github.com";

export type Verdict = { reviewed: true } | { reviewed: false; reason: string };

export interface TrustSource {
  repo: string;
  /** Path of the config file inside the repository, with forward slashes. */
  configPath: string;
  githubToken: string;
  fetchFn?: FetchFn;
}

/** Directory of `dir` inside its git repository ("" at the top level, otherwise ending in "/"). */
export async function repoPrefix(dir: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", dir, "rev-parse", "--show-prefix"]);
    return stdout.trim();
  } catch {
    throw new Error("cannot locate the config file inside a git repository, so tasks cannot be compared with the default branch");
  }
}

/** Content of a file on the repository's default branch, or null if it is not there. */
async function defaultBranchFile(src: TrustSource, filePath: string): Promise<string | null> {
  const encoded = filePath.split("/").map(encodeURIComponent).join("/");
  const res = await (src.fetchFn ?? fetch)(`${GITHUB_API}/repos/${src.repo}/contents/${encoded}`, {
    headers: {
      Accept: "application/vnd.github.raw+json",
      Authorization: `Bearer ${src.githubToken}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "heroku-review-app-mcp",
    },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub GET contents/${filePath} failed: ${res.status}`);
  return await res.text();
}

/**
 * A task counts as reviewed only if its definition and its script are identical
 * to what the repository's default branch holds. GitHub is asked directly: a
 * local ref such as origin/main can be moved by whoever edited the task.
 * Any failure to obtain the default-branch copy is an error, never "reviewed".
 *
 * `script` must be the very text that will be sent to the dyno, so that what
 * was compared is what runs.
 */
export async function verifyTask(name: string, task: TaskConfig, script: string | undefined, src: TrustSource): Promise<Verdict> {
  const remoteConfig = await defaultBranchFile(src, src.configPath);
  if (remoteConfig === null) return { reviewed: false, reason: `${src.configPath} is not on the default branch` };
  let remoteTask: TaskConfig | undefined;
  try {
    remoteTask = parseConfig(JSON.parse(remoteConfig)).tasks[name];
  } catch {
    return { reviewed: false, reason: `${src.configPath} on the default branch is not a valid config` };
  }
  if (!remoteTask) return { reviewed: false, reason: `task '${name}' is not defined on the default branch` };
  if (!isDeepStrictEqual(remoteTask, task)) return { reviewed: false, reason: `the definition of task '${name}' differs from the default branch` };

  if (task.scriptFile !== undefined) {
    const scriptPath = path.posix.normalize(path.posix.join(path.posix.dirname(src.configPath), task.scriptFile.replaceAll("\\", "/")));
    const remoteScript = await defaultBranchFile(src, scriptPath);
    if (remoteScript === null) return { reviewed: false, reason: `${scriptPath} is not on the default branch` };
    if (remoteScript !== script) return { reviewed: false, reason: `${scriptPath} differs from the default branch` };
  }
  return { reviewed: true };
}
