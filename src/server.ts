import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { githubToken } from "./auth.js";
import { Config, buildTaskEnv, extractResult } from "./config.js";
import { createReviewApp, planCreate } from "./create.js";
import { ReviewAppGuard, ResolvedReviewApp } from "./guard.js";
import { HerokuClient } from "./heroku.js";
import { RunResult, runOneOff } from "./run.js";
import { repoPrefix, verifyTask } from "./trust.js";

const target = {
  pr: z.number().int().positive().optional().describe("Pull request number of the review app"),
  app: z.string().optional().describe("Heroku app name of the review app (alternative to pr)"),
};

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const ok = (value: unknown): ToolResult => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
});

async function safely(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (e) {
    return { content: [{ type: "text", text: `${(e as Error).name}: ${(e as Error).message}` }], isError: true };
  }
}

function describe(ra: ResolvedReviewApp) {
  return {
    app: ra.appName,
    url: ra.appName ? `https://${ra.appName}.herokuapp.com` : null,
    pr: ra.prNumber,
    branch: ra.branch,
    status: ra.status,
    ...(ra.message ? { message: ra.message } : {}),
  };
}

function runSummary(app: string, r: RunResult, output: string) {
  return {
    app,
    dyno: r.dyno,
    exit_code: r.exitCode,
    ...(r.timedOut ? { timed_out: true } : {}),
    ...(r.truncated ? { output_truncated: true } : {}),
    output,
  };
}

export function buildServer(config: Config, client: HerokuClient): McpServer {
  const guard = new ReviewAppGuard(client, config.pipeline);
  const server = new McpServer({ name: "heroku-review-app", version: "0.2.1" });
  const scope = `Only review apps of the configured pipeline ('${config.pipeline}') can be targeted.`;

  server.registerTool(
    "list_review_apps",
    { description: `List the pipeline's review apps with PR, branch, status and URL. ${scope}`, annotations: { readOnlyHint: true } },
    () =>
      safely(async () => {
        const rows = (await guard.listResolved()).map(describe);
        return ok(rows);
      }),
  );

  server.registerTool(
    "get_review_app",
    { description: `Status of one review app. Poll this after create_review_app until status is 'created'. ${scope}`, inputSchema: target, annotations: { readOnlyHint: true } },
    (args) => safely(async () => ok(describe(await guard.resolve(args)))),
  );

  server.registerTool(
    "get_logs",
    {
      description: `Recent log lines of a review app. ${scope}`,
      inputSchema: {
        ...target,
        lines: z.number().int().min(1).max(1500).default(200),
        dyno: z.string().regex(/^[a-z0-9.]+$/).optional().describe("e.g. web, worker, web.1"),
        source: z.enum(["app", "heroku"]).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      safely(async () => {
        const ra = await guard.resolveRunnable(args);
        const session = await client.post<{ logplex_url: string }>(`/apps/${ra.appId}/log-sessions`, {
          lines: args.lines,
          tail: false,
          ...(args.dyno ? { dyno: args.dyno } : {}),
          ...(args.source ? { source: args.source } : {}),
        });
        return ok(await client.fetchText(session.logplex_url));
      }),
  );

  const taskNames = Object.keys(config.tasks);
  if (taskNames.length > 0) {
    const catalog = taskNames
      .map((name) => {
        const t = config.tasks[name]!;
        const params = Object.entries(t.params)
          .map(([k, p]) => `${k}${p.required ? "" : "?"}${p.description ? ` (${p.description})` : ""}`)
          .join(", ");
        return `- ${name}: ${t.description}${params ? ` Params: ${params}` : ""}`;
      })
      .join("\n");
    const taskInput = {
      ...target,
      task: z.enum(taskNames as [string, ...string[]]),
      params: z.record(z.string(), z.string()).default({}),
    };
    type TaskArgs = { pr?: number; app?: string; task: string; params: Record<string, string> };
    const runTask = (args: TaskArgs, requireReviewed: boolean) =>
      safely(async () => {
        const task = config.tasks[args.task]!;
        const env = buildTaskEnv(args.task, task, args.params, config.baseDir);
        if (requireReviewed) {
          if (!config.repo) {
            throw new Error("not run: the config has no 'repo', so the task cannot be compared with a default branch; use run_modified_task for the working-tree version.");
          }
          const configPath = (await repoPrefix(config.baseDir)) + config.fileName;
          const verdict = await verifyTask(args.task, task, env.TASK_SCRIPT, { repo: config.repo, configPath, githubToken: await githubToken() });
          if (!verdict.reviewed) {
            throw new Error(`not run: ${verdict.reason}. run_task only runs tasks as they are on the default branch of ${config.repo}; use run_modified_task for the working-tree version.`);
          }
        }
        const ra = await guard.resolveRunnable(args);
        const r = await runOneOff(client, ra.appId, task.command, { env, timeoutSeconds: task.timeoutSeconds });
        const failed = r.exitCode !== 0;
        // On failure return everything: the result lines alone would hide the error.
        const result = runSummary(ra.appName, r, failed ? r.output : extractResult(r.output, task.resultPrefix));
        return { ...ok(result), isError: failed };
      });

    // Task files live in the working tree, where an agent can edit them. Without
    // this split, allowing run_task would allow arbitrary code on the dyno. The
    // check is unconditional: `repo` sits in the same editable file, so letting
    // its absence disable the check would reopen the hole.
    const upstream = config.repo ? `the default branch of ${config.repo}` : "a default branch (none is configured: set 'repo')";
    server.registerTool(
      "run_task",
      {
        description:
          `Run one of the project's predefined tasks on a review app's one-off dyno. ${scope}` +
          ` A task runs only if its definition and script are identical to ${upstream}.` +
          `\nTasks:\n${catalog}`,
        inputSchema: taskInput,
      },
      (args) => runTask(args, true),
    );
    server.registerTool(
      "run_modified_task",
      {
        description:
          `Run a predefined task from the working tree even though it differs from, or is missing on, ${upstream}. ` +
          `Use only after run_task refused the task for that reason. ${scope}`,
        inputSchema: taskInput,
      },
      (args) => runTask(args, false),
    );
  }

  if (config.allowRunCommand) {
    server.registerTool(
      "run_command",
      {
        description: `Run an arbitrary shell command on a review app's one-off dyno. The dyno has the app's credentials. ${scope}`,
        inputSchema: {
          ...target,
          command: z.string().min(1),
          timeout_seconds: z.number().int().positive().max(3600).default(600),
        },
      },
      (args) =>
        safely(async () => {
          const ra = await guard.resolveRunnable(args);
          const r = await runOneOff(client, ra.appId, args.command, { timeoutSeconds: args.timeout_seconds });
          return { ...ok(runSummary(ra.appName, r, r.output)), isError: r.exitCode !== 0 };
        }),
    );
  }

  if (config.repo) {
    const repo = config.repo;
    server.registerTool(
      "create_review_app",
      {
        description:
          `Request a review app for an open same-repository PR (at its head), or for a commit on the default branch (sha + branch label). ` +
          `Returns at once; the build takes many minutes, so poll get_review_app. Fork PRs are refused. ${scope}`,
        inputSchema: {
          pr: z.number().int().positive().optional(),
          sha: z.string().optional().describe("Full 40-hex commit id"),
          branch: z.string().optional().describe("Branch label; defaults to the PR's head branch"),
        },
      },
      (args) =>
        safely(async () => {
          const token = await githubToken();
          const plan = await planCreate(args, repo, token);
          const ra = await createReviewApp(client, guard, repo, plan, token);
          return ok({ requested: plan, review_app_id: ra.id, status: ra.status });
        }),
    );
  }

  server.registerTool(
    "destroy_review_app",
    {
      description: `Delete a review app through the review-apps API, so the app's pr-predestroy script runs first. ${scope}`,
      inputSchema: target,
      annotations: { destructiveHint: true },
    },
    (args) =>
      safely(async () => {
        const ra = await guard.resolve(args);
        await client.delete(`/review-apps/${ra.reviewAppId}`);
        return ok({ deletion_requested: describe(ra) });
      }),
  );

  return server;
}
