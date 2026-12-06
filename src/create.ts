import { FetchFn, HTTP_TIMEOUT_MS, HerokuClient } from "./heroku.js";
import { ReviewAppGuard } from "./guard.js";

export interface CreateInput {
  pr?: number;
  sha?: string;
  branch?: string;
}

export interface CreatePlan {
  branch: string;
  sha: string;
  pr: number | null;
}

const FULL_SHA = /^[0-9a-f]{40}$/;
const GITHUB_API = "https://api.github.com";

async function github<T>(fetchFn: FetchFn, token: string, path: string): Promise<T> {
  const res = await fetchFn(`${GITHUB_API}${path}`, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "heroku-review-app-mcp",
    },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GitHub GET ${path} failed: ${res.status}`);
  return (await res.json()) as T;
}

/**
 * Decides what would be deployed, or throws. A review app receives the
 * pipeline's config vars and runs postdeploy, so only code that already lives
 * in the connected repository may go in: an open same-repository PR at its
 * head, or a commit that is on the default branch. Fork commits are reachable
 * through the base repository's tarball endpoint too, hence the explicit
 * checks. If GitHub cannot answer, nothing is created.
 */
export async function planCreate(input: CreateInput, repo: string, githubToken: string, fetchFn: FetchFn = fetch): Promise<CreatePlan> {
  if (input.sha !== undefined && !FULL_SHA.test(input.sha)) throw new Error("sha must be a full 40-hex commit id");

  if (input.pr !== undefined) {
    if (!Number.isInteger(input.pr) || input.pr <= 0) throw new Error(`invalid PR number: ${input.pr}`);
    const pr = await github<{
      state: string;
      head: { sha: string; ref: string; repo: { full_name: string } | null };
      base: { repo: { full_name: string } };
    }>(fetchFn, githubToken, `/repos/${repo}/pulls/${input.pr}`);
    if (pr.state !== "open") throw new Error(`PR #${input.pr} is ${pr.state}, not open`);
    const headRepo = pr.head.repo?.full_name?.toLowerCase();
    if (!headRepo || headRepo !== pr.base.repo.full_name.toLowerCase() || headRepo !== repo.toLowerCase()) {
      throw new Error(`PR #${input.pr} comes from a fork; refusing to deploy it with pipeline secrets`);
    }
    if (!FULL_SHA.test(pr.head.sha)) throw new Error("GitHub returned a malformed head sha");
    if (input.sha && input.sha !== pr.head.sha) {
      throw new Error(`sha ${input.sha} is not the head of PR #${input.pr}; omit 'pr' to deploy a default-branch commit`);
    }
    return { branch: input.branch || pr.head.ref, sha: pr.head.sha, pr: input.pr };
  }

  if (!input.sha || !input.branch) throw new Error("pass 'pr', or both 'sha' and 'branch'");
  const info = await github<{ default_branch: string }>(fetchFn, githubToken, `/repos/${repo}`);
  if (!info.default_branch) throw new Error("GitHub returned no default branch");
  const cmp = await github<{ status: string }>(
    fetchFn,
    githubToken,
    `/repos/${repo}/compare/${input.sha}...${encodeURIComponent(info.default_branch)}`,
  );
  if (cmp.status !== "ahead" && cmp.status !== "identical") {
    throw new Error(`${input.sha} is not on ${info.default_branch} (compare: ${cmp.status}); pass the PR number instead`);
  }
  return { branch: input.branch, sha: input.sha, pr: null };
}

/**
 * GitHub answers the tarball endpoint with a redirect to a short-lived signed
 * URL, which Heroku can fetch without credentials. The redirect is not
 * followed: the URL is the result, and the GitHub token must not travel to it.
 */
export async function sourceTarballUrl(repo: string, sha: string, githubToken: string, fetchFn: FetchFn = fetch): Promise<string> {
  const res = await fetchFn(`${GITHUB_API}/repos/${repo}/tarball/${sha}`, {
    redirect: "manual",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${githubToken}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "heroku-review-app-mcp",
    },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const location = res.headers.get("location");
  if (res.status !== 302 || !location) throw new Error(`GitHub gave no source tarball for ${sha} (status ${res.status})`);
  let host: string;
  try {
    const url = new URL(location);
    host = url.protocol === "https:" ? url.hostname : "";
  } catch {
    host = "";
  }
  if (host !== "codeload.github.com") throw new Error("GitHub redirected the source tarball to an unexpected host");
  return location;
}

/**
 * Requests the review app and returns immediately; builds take many minutes,
 * so callers poll get_review_app instead of holding the call open.
 */
export async function createReviewApp(
  client: HerokuClient,
  guard: ReviewAppGuard,
  repo: string,
  plan: CreatePlan,
  githubToken: string,
  fetchFn: FetchFn = fetch,
): Promise<{ id: string; status: string }> {
  if (plan.pr !== null) {
    const existing = (await guard.list()).filter((ra) => ra.pr_number === plan.pr);
    if (existing.length > 0) throw new Error(`PR #${plan.pr} already has a review app (status '${existing[0]!.status}')`);
  }
  const pipeline = await guard.resolvePipelineId();
  const url = await sourceTarballUrl(repo, plan.sha, githubToken, fetchFn);
  const ra = await client.post<{ id: string; status: string }>("/review-apps", {
    branch: plan.branch,
    pipeline,
    source_blob: { url, version: plan.sha },
    ...(plan.pr === null ? {} : { pr_number: plan.pr }),
  });
  return { id: ra.id, status: ra.status };
}
