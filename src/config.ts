import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";

const paramSchema = z.object({
  description: z.string().optional(),
  required: z.boolean().default(true),
  // Anchored regular expression the value must match in full.
  pattern: z.string().default("^[A-Za-z0-9_.@:+/-]{1,200}$"),
});

const taskSchema = z.object({
  description: z.string(),
  // Runs on the review app's one-off dyno. Fixed text: parameters never enter
  // it, they arrive as TASK_<NAME> environment variables.
  command: z.string().min(1),
  // Local file whose content is passed to the dyno as TASK_SCRIPT.
  scriptFile: z.string().optional(),
  params: z.record(z.string().regex(/^[a-z][a-z0-9_]*$/), paramSchema).default({}),
  // When set, only output lines starting with this prefix are returned (prefix removed).
  resultPrefix: z.string().optional(),
  timeoutSeconds: z.number().int().positive().max(3600).default(600),
});

const configSchema = z.object({
  pipeline: z.string().min(1),
  // owner/name of the GitHub repository connected to the pipeline; needed for create_review_app.
  repo: z
    .string()
    .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
    .optional(),
  // Off by default: run_command executes arbitrary text with the review app's credentials.
  allowRunCommand: z.boolean().default(false),
  tasks: z.record(z.string().regex(/^[a-z][a-z0-9_]*$/), taskSchema).default({}),
});

export type TaskConfig = z.infer<typeof taskSchema>;
export type ParsedConfig = z.infer<typeof configSchema>;
export type Config = ParsedConfig & { baseDir: string; fileName: string };

export function parseConfig(raw: unknown): ParsedConfig {
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
  return parsed.data;
}

export function loadConfig(file: string): Config {
  const abs = path.resolve(file);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(abs, "utf8"));
  } catch (e) {
    throw new Error(`cannot read config ${abs}: ${(e as Error).message}`);
  }
  try {
    return { ...parseConfig(raw), baseDir: path.dirname(abs), fileName: path.basename(abs) };
  } catch (e) {
    throw new Error(`invalid config ${abs}: ${(e as Error).message}`);
  }
}

export interface LaunchArgs {
  config?: string;
  pipeline?: string;
  repo?: string;
}

/**
 * Parses the launch command strictly. A pin that is misspelled, repeated or
 * given without a value would otherwise be ignored and the server would start
 * unpinned while the operator believes it is pinned, so anything unexpected
 * stops the server.
 */
export function parseLaunchArgs(argv: string[]): LaunchArgs {
  const option = { type: "string" } as const;
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: { config: option, pipeline: option, repo: option }, strict: true, allowPositionals: false, tokens: true });
  } catch (e) {
    throw new Error(`invalid launch arguments: ${(e as Error).message}`);
  }
  const seen = new Set<string>();
  for (const token of parsed.tokens) {
    if (token.kind !== "option") continue;
    if (seen.has(token.name)) throw new Error(`invalid launch arguments: --${token.name} is given more than once`);
    seen.add(token.name);
    if (!token.value) throw new Error(`invalid launch arguments: --${token.name} needs a value`);
  }
  return parsed.values;
}

/**
 * The config file is editable by whoever can edit the working tree; the launch
 * command is the one thing a client has to approve. `--pipeline` and `--repo`
 * given there pin those two values: a config that disagrees stops the server.
 */
export function assertPinned(config: ParsedConfig, args: LaunchArgs): void {
  for (const key of ["pipeline", "repo"] as const) {
    const pinned = args[key];
    if (pinned === undefined) continue;
    if (config[key] !== pinned) {
      throw new Error(`config ${key} is ${config[key] === undefined ? "not set" : `'${config[key]}'`}, but the launch command pins it to '${pinned}'`);
    }
  }
}

/**
 * Validates caller-supplied task parameters against the task's declaration and
 * returns the environment for the dyno. Unknown names, missing required values
 * and values that do not match the declared pattern are all rejected.
 */
export function buildTaskEnv(name: string, task: TaskConfig, params: Record<string, string>, baseDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of Object.keys(params)) {
    if (!Object.hasOwn(task.params, key)) throw new Error(`task '${name}' has no parameter '${key}'`);
  }
  for (const [key, spec] of Object.entries(task.params)) {
    const value = params[key];
    if (value === undefined || value === "") {
      if (spec.required) throw new Error(`task '${name}' requires parameter '${key}'`);
      continue;
    }
    let re: RegExp;
    try {
      re = new RegExp(spec.pattern);
    } catch {
      throw new Error(`task '${name}' parameter '${key}' has an invalid pattern`);
    }
    const m = re.exec(value);
    if (!m || m[0] !== value) throw new Error(`task '${name}' parameter '${key}' does not match ${spec.pattern}`);
    env[`TASK_${key.toUpperCase()}`] = value;
  }
  if (task.scriptFile) {
    // Resolved through symlinks: a link inside the directory must not be a way
    // to send a file from outside it (a credentials file, say) to the dyno.
    const outside = (from: string, to: string) => {
      const rel = path.relative(from, to);
      return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
    };
    const escapes = new Error(`task '${name}' scriptFile must stay inside the config directory`);
    const named = path.resolve(baseDir, task.scriptFile);
    if (outside(baseDir, named)) throw escapes;
    let file: string;
    try {
      file = fs.realpathSync(named);
    } catch {
      throw new Error(`task '${name}' scriptFile cannot be read`);
    }
    if (outside(fs.realpathSync(baseDir), file)) throw escapes;
    env.TASK_SCRIPT = fs.readFileSync(file, "utf8");
  }
  return env;
}

export function extractResult(output: string, prefix: string | undefined): string {
  if (!prefix) return output;
  return output
    .split("\n")
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length))
    .join("\n");
}
