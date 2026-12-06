import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function fromCli(bin: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(bin, args, { timeout: 30_000 });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** HEROKU_API_KEY, else the Heroku CLI's stored login. */
export async function herokuToken(): Promise<string> {
  const token = process.env.HEROKU_API_KEY?.trim() || (await fromCli("heroku", ["auth:token"]));
  if (!token) throw new Error("no Heroku credentials: set HEROKU_API_KEY or run `heroku login`");
  return token;
}

/** GITHUB_TOKEN / GH_TOKEN, else the GitHub CLI's stored login. Only create_review_app needs it. */
export async function githubToken(): Promise<string> {
  const token = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim() || (await fromCli("gh", ["auth", "token"]));
  if (!token) throw new Error("no GitHub credentials: set GITHUB_TOKEN or run `gh auth login`");
  return token;
}
