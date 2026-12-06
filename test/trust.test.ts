import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "../src/config.js";
import { verifyTask } from "../src/trust.js";

const GH = "https://api.github.com/repos/acme/app/contents";
const SCRIPT = "puts 1\n";
const configJson = (over: Record<string, unknown> = {}) => ({
  pipeline: "acme",
  tasks: { login: { description: "log in", command: "bin/run", scriptFile: "tasks/login.rb", params: { member: { pattern: "^[a-z]+$" } }, ...over } },
});
const local = (over: Record<string, unknown> = {}) => parseConfig(configJson(over)).tasks.login!;

function gh(files: Record<string, string | number>) {
  const seen: string[] = [];
  const fn = (async (input: string | URL | Request) => {
    const url = String(input);
    seen.push(url);
    const hit = files[url.slice(GH.length + 1)];
    if (hit === undefined) return new Response("{}", { status: 404 });
    if (typeof hit === "number") return new Response("{}", { status: hit });
    return new Response(hit);
  }) as typeof fetch;
  return { fn, seen };
}
const src = (fn: typeof fetch, configPath = "ops/cfg.json") => ({ repo: "acme/app", configPath, githubToken: "t", fetchFn: fn });
const upstream = (over: Record<string, unknown> = {}, script = SCRIPT) => ({
  "ops/cfg.json": JSON.stringify(configJson(over)),
  "ops/tasks/login.rb": script,
});

test("a task identical to the default branch is reviewed", async () => {
  const { fn, seen } = gh(upstream());
  assert.deepEqual(await verifyTask("login", local(), SCRIPT, src(fn)), { reviewed: true });
  assert.deepEqual(seen, [`${GH}/ops/cfg.json`, `${GH}/ops/tasks/login.rb`]);
});

test("an edited script, command or parameter pattern is not reviewed", async () => {
  const edited = await verifyTask("login", local(), "system('env')\n", src(gh(upstream()).fn));
  assert.deepEqual(edited, { reviewed: false, reason: "ops/tasks/login.rb differs from the default branch" });
  for (const over of [{ command: "bash -c \"$TASK_MEMBER\"" }, { params: { member: { pattern: ".*" } } }, { scriptFile: "tasks/other.rb" }]) {
    const v = await verifyTask("login", local(over), SCRIPT, src(gh(upstream()).fn));
    assert.deepEqual(v, { reviewed: false, reason: "the definition of task 'login' differs from the default branch" });
  }
});

test("a task, script or config that is missing upstream is not reviewed", async () => {
  const noTask = { "ops/cfg.json": JSON.stringify({ pipeline: "acme", tasks: {} }) };
  assert.match(((await verifyTask("login", local(), SCRIPT, src(gh(noTask).fn))) as { reason: string }).reason, /not defined on the default branch/);
  const noScript = { "ops/cfg.json": JSON.stringify(configJson()) };
  assert.match(((await verifyTask("login", local(), SCRIPT, src(gh(noScript).fn))) as { reason: string }).reason, /login\.rb is not on the default branch/);
  assert.match(((await verifyTask("login", local(), SCRIPT, src(gh({}).fn))) as { reason: string }).reason, /cfg\.json is not on the default branch/);
  const broken = { "ops/cfg.json": "{ not json" };
  assert.match(((await verifyTask("login", local(), SCRIPT, src(gh(broken).fn))) as { reason: string }).reason, /not a valid config/);
});

test("a GitHub failure is an error, never a pass", async () => {
  await assert.rejects(verifyTask("login", local(), SCRIPT, src(gh({ "ops/cfg.json": 500 }).fn)), /failed: 500/);
  await assert.rejects(verifyTask("login", local(), SCRIPT, src(gh({ ...upstream(), "ops/tasks/login.rb": 403 }).fn)), /failed: 403/);
});

test("a task without a script is compared by definition only; a config at the repository root resolves script paths", async () => {
  const plain = parseConfig({ pipeline: "acme", tasks: { ping: { description: "d", command: "bin/ping" } } }).tasks.ping!;
  const { fn, seen } = gh({ "cfg.json": JSON.stringify({ pipeline: "acme", tasks: { ping: { description: "d", command: "bin/ping" } } }) });
  assert.deepEqual(await verifyTask("ping", plain, undefined, src(fn, "cfg.json")), { reviewed: true });
  assert.equal(seen.length, 1);

  const root = gh({ "cfg.json": JSON.stringify(configJson()), "tasks/login.rb": SCRIPT });
  assert.deepEqual(await verifyTask("login", local(), SCRIPT, src(root.fn, "cfg.json")), { reviewed: true });
});
