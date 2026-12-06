import assert from "node:assert/strict";
import { test } from "node:test";
import { GuardError, ReviewAppGuard } from "../src/guard.js";
import { HerokuError } from "../src/heroku.js";
import { API, PIPELINE_ID, PROD_APP_ID, REVIEW_APP_ID, baseRoutes, created, fakeClient } from "./helpers.js";

const guardFor = (routes: ReturnType<typeof baseRoutes>) => {
  const f = fakeClient(routes);
  return { guard: new ReviewAppGuard(f.client, "acme"), ...f };
};

test("resolves a review app by PR number and by app name", async () => {
  const { guard } = guardFor(baseRoutes([created]));
  const byPr = await guard.resolveRunnable({ pr: 12 });
  assert.equal(byPr.appId, REVIEW_APP_ID);
  assert.equal(byPr.appName, "acme-pr-12");
  const byName = await guard.resolveRunnable({ app: "acme-pr-12" });
  assert.equal(byName.appId, REVIEW_APP_ID);
});

test("rejects an app of the same pipeline that is not a review app", async () => {
  const { guard, calls } = guardFor(baseRoutes([created]));
  await assert.rejects(guard.resolve({ app: "acme-production" }), /not a review app/);
  assert.ok(!calls.some((c) => c.method !== "GET"), "no mutating call may be made");
});

test("rejects an app that does not exist", async () => {
  const { guard } = guardFor(baseRoutes([created]));
  await assert.rejects(guard.resolve({ app: "no-such-app" }), GuardError);
});

test("rejects names that are not plain app names", async () => {
  const { guard, calls } = guardFor(baseRoutes([created]));
  for (const name of ["acme-pr-12/../acme-production", "--app acme-production", "acme-pr-12?x=1", "ACME", `${PROD_APP_ID}`, "a b"]) {
    await assert.rejects(guard.resolve({ app: name }), /invalid app name/, name);
  }
  assert.ok(!calls.some((c) => c.url.includes("acme-production")));
});

test("requires exactly one of pr and app", async () => {
  const { guard } = guardFor(baseRoutes([created]));
  await assert.rejects(guard.resolve({}), /exactly one/);
  await assert.rejects(guard.resolve({ pr: 12, app: "acme-pr-12" }), /exactly one/);
});

test("uses the id returned by the API, not the caller's name, as the identity", async () => {
  const routes = baseRoutes([created]);
  // The name resolves to the production app's id: membership must fail on the id.
  routes[`GET ${API}/apps/acme-pr-12`] = { json: { id: PROD_APP_ID, name: "acme-pr-12" } };
  const { guard } = guardFor(routes);
  await assert.rejects(guard.resolve({ app: "acme-pr-12" }), /not a review app/);
});

test("fails closed when the review-app list cannot be fetched", async () => {
  const routes = baseRoutes([created]);
  routes[`GET ${API}/pipelines/${PIPELINE_ID}/review-apps`] = { status: 500, json: { message: "boom" } };
  const { guard } = guardFor(routes);
  await assert.rejects(guard.resolve({ app: "acme-pr-12" }), HerokuError);
});

test("fails closed on a partial (206) review-app list", async () => {
  const routes = baseRoutes([created]);
  routes[`GET ${API}/pipelines/${PIPELINE_ID}/review-apps`] = { status: 206, json: [created] };
  const { guard } = guardFor(routes);
  await assert.rejects(guard.resolve({ app: "acme-pr-12" }), /partial list/);
});

test("fails closed on a malformed review-app list", async () => {
  for (const body of [{ oops: true }, [null], [{ id: 1 }]]) {
    const { guard } = guardFor(baseRoutes(body));
    await assert.rejects(guard.resolve({ pr: 12 }), /unexpected review-apps response/);
  }
});

test("an app that is not fully created is not runnable", async () => {
  for (const record of [
    { ...created, status: "deleting" },
    { ...created, status: "creating", app: null },
    { ...created, status: "errored" },
  ]) {
    const { guard } = guardFor(baseRoutes([record]));
    await assert.rejects(guard.resolveRunnable({ pr: 12 }), /not ready/);
  }
});

test("rejects a PR with no review app, or with several", async () => {
  const { guard } = guardFor(baseRoutes([created, { ...created, id: "x" }]));
  await assert.rejects(guard.resolve({ pr: 12 }), /several review apps/);
  await assert.rejects(guard.resolve({ pr: 99 }), /no review app/);
});

test("fails closed when the pipeline does not resolve", async () => {
  const f = fakeClient({});
  await assert.rejects(new ReviewAppGuard(f.client, "missing").resolve({ pr: 1 }), HerokuError);
});

test("the token never appears in an error message", async () => {
  const f = fakeClient({}, "sekret-token-value");
  const err = await new ReviewAppGuard(f.client, "missing").resolve({ pr: 1 }).catch((e) => e);
  assert.ok(!String(err.message).includes("sekret-token-value"));
});
