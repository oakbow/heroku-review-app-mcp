import assert from "node:assert/strict";
import { test } from "node:test";
import { HerokuClient } from "../src/heroku.js";
import { Attach, runOneOff } from "../src/run.js";
import { API, REVIEW_APP_ID, fakeClient } from "./helpers.js";

const MARK = "￿ heroku-command-exit-status: ";
const dynoRoute = { [`POST ${API}/apps/${REVIEW_APP_ID}/dynos`]: { json: { name: "run.1", attach_url: "rendezvous://rendezvous.example:5000/secret" } } };
const emits = (...parts: string[]): Attach => async (_url, onData) => parts.forEach((p) => onData(Buffer.from(p)));

test("captures output and the exit status, and sends env as JSON to the app id", async () => {
  const { client, calls } = fakeClient(dynoRoute);
  const r = await runOneOff(client, REVIEW_APP_ID, "echo hi", { env: { TASK_X: "a;b" } }, emits("hi\r\n", `${MARK}0\r\n`));
  assert.deepEqual({ exitCode: r.exitCode, output: r.output }, { exitCode: 0, output: "hi\n" });
  const body = calls[0]!.body as { command: string; env: Record<string, string>; attach: boolean };
  assert.equal(calls[0]!.url, `${API}/apps/${REVIEW_APP_ID}/dynos`);
  assert.deepEqual(body.env, { TASK_X: "a;b" });
  assert.ok(body.command.startsWith("echo hi; echo "));
});

test("reports a non-zero exit status", async () => {
  const { client } = fakeClient(dynoRoute);
  const r = await runOneOff(client, REVIEW_APP_ID, "false", {}, emits(`boom\n${MARK}3\n`));
  assert.equal(r.exitCode, 3);
});

test("exit status is null when the marker never arrives", async () => {
  const { client } = fakeClient(dynoRoute);
  const r = await runOneOff(client, REVIEW_APP_ID, "x", {}, emits("partial"));
  assert.equal(r.exitCode, null);
});

test("keeps the tail when output exceeds the cap", async () => {
  const { client } = fakeClient(dynoRoute);
  const r = await runOneOff(client, REVIEW_APP_ID, "x", { maxOutputBytes: 10 }, emits("a".repeat(50), "b".repeat(50), `tail${MARK}0`));
  assert.equal(r.truncated, true);
  assert.equal(r.exitCode, 0);
  assert.equal(r.output, "tail");
});

test("stops the dyno on timeout", async () => {
  const routes = { ...dynoRoute, [`POST ${API}/apps/${REVIEW_APP_ID}/dynos/run.1/actions/stop`]: { json: {} } };
  const { client, calls } = fakeClient(routes);
  const hang: Attach = (_u, _d, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve()));
  const r = await runOneOff(client, REVIEW_APP_ID, "sleep 999", { timeoutSeconds: 0.05 }, hang);
  assert.equal(r.timedOut, true);
  assert.ok(calls.some((c) => c.url.endsWith("/dynos/run.1/actions/stop")));
});

test("refuses an empty command", async () => {
  const { client, calls } = fakeClient(dynoRoute);
  await assert.rejects(runOneOff(client, REVIEW_APP_ID, "  ", {}, emits()), /empty/);
  assert.equal(calls.length, 0);
});

const stopRoute = { [`POST ${API}/apps/${REVIEW_APP_ID}/dynos/run.1/actions/stop`]: { json: {} } };
const stopped = (calls: { url: string }[]) => calls.some((c) => c.url.endsWith("/dynos/run.1/actions/stop"));

test("stops the dyno and names it when the attach stream fails", async () => {
  const { client, calls } = fakeClient({ ...dynoRoute, ...stopRoute });
  const broken: Attach = async () => {
    throw new Error("ECONNRESET");
  };
  await assert.rejects(runOneOff(client, REVIEW_APP_ID, "x", {}, broken), /lost the connection to dyno run\.1 .*ECONNRESET/);
  assert.ok(stopped(calls));
});

test("stops the dyno when the stream closes before the exit marker", async () => {
  const { client, calls } = fakeClient({ ...dynoRoute, ...stopRoute });
  const r = await runOneOff(client, REVIEW_APP_ID, "x", {}, emits("partial"));
  assert.equal(r.exitCode, null);
  assert.ok(stopped(calls));
});

test("does not stop a dyno whose command finished", async () => {
  const { client, calls } = fakeClient(dynoRoute);
  await runOneOff(client, REVIEW_APP_ID, "x", {}, emits(`${MARK}1`));
  assert.ok(!stopped(calls));
});

test("every Heroku request carries a timeout signal", async () => {
  const signals: unknown[] = [];
  const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
    signals.push(init?.signal);
    return new Response("{}");
  }) as typeof fetch;
  const client = new HerokuClient("t", fetchFn);
  await client.get("/x");
  await client.fetchText("https://logs.example/x");
  assert.ok(signals.length === 2 && signals.every((s) => s instanceof AbortSignal));
});
