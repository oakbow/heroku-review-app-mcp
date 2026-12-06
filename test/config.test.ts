import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { assertPinned, buildTaskEnv, extractResult, loadConfig, parseLaunchArgs } from "../src/config.js";

function writeConfig(obj: unknown, extra: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hram-"));
  for (const [name, content] of Object.entries(extra)) fs.writeFileSync(path.join(dir, name), content);
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

const base = {
  pipeline: "acme",
  tasks: {
    login: {
      description: "log in",
      command: "bin/login",
      params: { member: { pattern: "^[a-z0-9@.]+$" }, note: { required: false } },
    },
  },
};

test("run_command is off unless the config turns it on", () => {
  assert.equal(loadConfig(writeConfig(base)).allowRunCommand, false);
  assert.equal(loadConfig(writeConfig({ ...base, allowRunCommand: true })).allowRunCommand, true);
});

test("rejects a config without a pipeline", () => {
  assert.throws(() => loadConfig(writeConfig({ tasks: {} })), /invalid config/);
});

test("parameters become TASK_ environment variables", () => {
  const c = loadConfig(writeConfig(base));
  assert.deepEqual(buildTaskEnv("login", c.tasks.login!, { member: "a@example.com" }, c.baseDir), { TASK_MEMBER: "a@example.com" });
});

test("rejects unknown, missing and non-matching parameters", () => {
  const c = loadConfig(writeConfig(base));
  const t = c.tasks.login!;
  assert.throws(() => buildTaskEnv("login", t, { member: "a@example.com", database_url: "x" }, c.baseDir), /no parameter 'database_url'/);
  assert.throws(() => buildTaskEnv("login", t, {}, c.baseDir), /requires parameter 'member'/);
  for (const bad of ["a@example.com; rm -rf /", "a@example.com\nx", "$(id)", "A@EXAMPLE.COM"]) {
    assert.throws(() => buildTaskEnv("login", t, { member: bad }, c.baseDir), /does not match/, bad);
  }
});

test("an unanchored pattern still has to match the whole value", () => {
  const c = loadConfig(writeConfig({ pipeline: "acme", tasks: { t: { description: "d", command: "c", params: { p: { pattern: "[a-z]+" } } } } }));
  assert.throws(() => buildTaskEnv("t", c.tasks.t!, { p: "abc; id" }, c.baseDir), /does not match/);
  assert.deepEqual(buildTaskEnv("t", c.tasks.t!, { p: "abc" }, c.baseDir), { TASK_P: "abc" });
});

test("the default pattern refuses shell metacharacters", () => {
  const c = loadConfig(writeConfig(base));
  assert.throws(() => buildTaskEnv("login", c.tasks.login!, { member: "a@example.com", note: "x; y" }, c.baseDir), /does not match/);
});

test("scriptFile is read into TASK_SCRIPT and cannot leave the config directory", () => {
  const file = writeConfig({ pipeline: "acme", tasks: { s: { description: "d", command: "c", scriptFile: "s.rb" }, e: { description: "d", command: "c", scriptFile: "../etc/passwd" } } }, { "s.rb": "puts 1" });
  const c = loadConfig(file);
  assert.deepEqual(buildTaskEnv("s", c.tasks.s!, {}, c.baseDir), { TASK_SCRIPT: "puts 1" });
  assert.throws(() => buildTaskEnv("e", c.tasks.e!, {}, c.baseDir), /must stay inside/);
});

test("extractResult keeps only prefixed lines", () => {
  assert.equal(extractResult("boot noise\nRESULT={\"a\":1}\nmore noise\n", "RESULT="), '{"a":1}');
  assert.equal(extractResult("all\nof it", undefined), "all\nof it");
});

test("launch flags pin pipeline and repo; a config that disagrees is refused", () => {
  const c = loadConfig(writeConfig({ ...base, repo: "acme/app" }));
  assertPinned(c, {});
  assertPinned(c, parseLaunchArgs(["--config", "x", "--pipeline", "acme", "--repo", "acme/app"]));
  assertPinned(c, parseLaunchArgs(["--pipeline=acme", "--repo=acme/app"]));
  assert.throws(() => assertPinned(c, { pipeline: "other" }), /pipeline is 'acme', but the launch command pins it to 'other'/);
  assert.throws(() => assertPinned(c, parseLaunchArgs(["--repo=mallory/app"])), /repo is 'acme\/app', but the launch command pins it to 'mallory\/app'/);
  assert.throws(() => assertPinned(loadConfig(writeConfig(base)), { repo: "acme/app" }), /repo is not set/);
});

test("launch arguments that would silently leave a pin off are refused", () => {
  for (const argv of [["--repo"], ["--repo", "--pipeline", "acme"], ["--repo="], ["--pipline", "acme"], ["--repo", "a/b", "--repo", "a/b"], ["stray"]]) {
    assert.throws(() => parseLaunchArgs(argv), /invalid launch arguments/, argv.join(" "));
  }
});

test("scriptFile cannot reach outside the config directory through a symlink", () => {
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "hram-out-")), "secret");
  fs.writeFileSync(outside, "token");
  const file = writeConfig({ pipeline: "acme", tasks: { l: { description: "d", command: "c", scriptFile: "link.rb" }, d: { description: "d", command: "c", scriptFile: "..dots.rb" } } }, { "..dots.rb": "puts 2" });
  fs.symlinkSync(outside, path.join(path.dirname(file), "link.rb"));
  const c = loadConfig(file);
  assert.throws(() => buildTaskEnv("l", c.tasks.l!, {}, c.baseDir), /must stay inside/);
  assert.deepEqual(buildTaskEnv("d", c.tasks.d!, {}, c.baseDir), { TASK_SCRIPT: "puts 2" });
});
