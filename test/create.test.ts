import assert from "node:assert/strict";
import { test } from "node:test";
import { createReviewApp, planCreate, sourceTarballUrl } from "../src/create.js";
import { ReviewAppGuard } from "../src/guard.js";
import { API, PIPELINE_ID, baseRoutes, created, fakeClient } from "./helpers.js";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const GH = "https://api.github.com";

function gh(routes: Record<string, { status?: number; json?: unknown }>) {
  return (async (input: string | URL | Request) => {
    const r = routes[String(input)];
    return new Response(JSON.stringify(r?.json ?? {}), { status: r ? (r.status ?? 200) : 404 });
  }) as typeof fetch;
}
const pull = (over: Record<string, unknown> = {}) => ({
  state: "open",
  head: { sha: SHA, ref: "feature/x", repo: { full_name: "acme/app" } },
  base: { repo: { full_name: "acme/app" } },
  ...over,
});

test("plans an open same-repository PR at its head", async () => {
  const plan = await planCreate({ pr: 12 }, "acme/app", "t", gh({ [`${GH}/repos/acme/app/pulls/12`]: { json: pull() } }));
  assert.deepEqual(plan, { branch: "feature/x", sha: SHA, pr: 12 });
});

test("refuses fork PRs, closed PRs, and a sha that is not the PR head", async () => {
  const fork = pull({ head: { sha: SHA, ref: "x", repo: { full_name: "mallory/app" } } });
  await assert.rejects(planCreate({ pr: 12 }, "acme/app", "t", gh({ [`${GH}/repos/acme/app/pulls/12`]: { json: fork } })), /fork/);
  const gone = pull({ head: { sha: SHA, ref: "x", repo: null } });
  await assert.rejects(planCreate({ pr: 12 }, "acme/app", "t", gh({ [`${GH}/repos/acme/app/pulls/12`]: { json: gone } })), /fork/);
  await assert.rejects(planCreate({ pr: 12 }, "acme/app", "t", gh({ [`${GH}/repos/acme/app/pulls/12`]: { json: pull({ state: "closed" }) } })), /not open/);
  await assert.rejects(planCreate({ pr: 12, sha: OTHER }, "acme/app", "t", gh({ [`${GH}/repos/acme/app/pulls/12`]: { json: pull() } })), /not the head/);
});

test("a bare sha must be on the default branch", async () => {
  const routes = (status: string) => ({
    [`${GH}/repos/acme/app`]: { json: { default_branch: "main" } },
    [`${GH}/repos/acme/app/compare/${SHA}...main`]: { json: { status } },
  });
  assert.deepEqual(await planCreate({ sha: SHA, branch: "baseline" }, "acme/app", "t", gh(routes("ahead"))), { branch: "baseline", sha: SHA, pr: null });
  await assert.rejects(planCreate({ sha: SHA, branch: "baseline" }, "acme/app", "t", gh(routes("diverged"))), /is not on main/);
  await assert.rejects(planCreate({ sha: SHA, branch: "baseline" }, "acme/app", "t", gh(routes("behind"))), /is not on main/);
});

test("fails closed when GitHub cannot answer, and on malformed input", async () => {
  await assert.rejects(planCreate({ pr: 12 }, "acme/app", "t", gh({})), /GitHub GET .* failed: 404/);
  await assert.rejects(planCreate({ sha: "abc", branch: "x" }, "acme/app", "t", gh({})), /40-hex/);
  await assert.rejects(planCreate({ sha: SHA }, "acme/app", "t", gh({})), /both 'sha' and 'branch'/);
});

const TARBALL = "https://codeload.github.com/acme/app/legacy.tar.gz/" + SHA + "?token=sig";

function tarball(status: number, location?: string) {
  const seen: RequestInit[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(String(input), `${GH}/repos/acme/app/tarball/${SHA}`);
    seen.push(init ?? {});
    return new Response(null, { status, headers: location ? { location } : {} });
  }) as typeof fetch;
  return { fn, seen };
}

test("takes the signed tarball URL from GitHub's redirect without following it", async () => {
  const { fn, seen } = tarball(302, TARBALL);
  assert.equal(await sourceTarballUrl("acme/app", SHA, "t", fn), TARBALL);
  assert.equal(seen[0]!.redirect, "manual");
});

test("refuses a missing redirect and a redirect to another host", async () => {
  await assert.rejects(sourceTarballUrl("acme/app", SHA, "t", tarball(404).fn), /no source tarball .*status 404/);
  await assert.rejects(sourceTarballUrl("acme/app", SHA, "t", tarball(302).fn), /no source tarball/);
  for (const bad of ["https://evil.example/x", "http://codeload.github.com/x", "https://codeload.github.com.evil.example/x", "not a url"]) {
    await assert.rejects(sourceTarballUrl("acme/app", SHA, "t", tarball(302, bad).fn), /unexpected host/);
  }
});

test("posts the review app with the GitHub tarball; refuses a PR that already has one", async () => {
  const routes = {
    ...baseRoutes([]),
    [`POST ${API}/review-apps`]: { json: { id: "ra-1", status: "pending" } },
  };
  const { client, calls } = fakeClient(routes);
  const plan = { branch: "feature/x", sha: SHA, pr: 12 };
  const out = await createReviewApp(client, new ReviewAppGuard(client, "acme"), "acme/app", plan, "t", tarball(302, TARBALL).fn);
  assert.deepEqual(out, { id: "ra-1", status: "pending" });
  assert.deepEqual(calls.at(-1)!.body, { branch: "feature/x", pipeline: PIPELINE_ID, source_blob: { url: TARBALL, version: SHA }, pr_number: 12 });

  const dup = fakeClient(baseRoutes([created]));
  await assert.rejects(createReviewApp(dup.client, new ReviewAppGuard(dup.client, "acme"), "acme/app", plan, "t", tarball(302, TARBALL).fn), /already has a review app/);
  assert.ok(!dup.calls.some((c) => c.method === "POST"));
});
