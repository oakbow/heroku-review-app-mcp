#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { herokuToken } from "./auth.js";
import { assertPinned, loadConfig } from "./config.js";
import { HerokuClient } from "./heroku.js";
import { buildServer } from "./server.js";

function configPath(argv: string[]): string {
  const i = argv.indexOf("--config");
  const fromArg = i === -1 ? undefined : argv[i + 1];
  return fromArg || process.env.HEROKU_REVIEW_APP_MCP_CONFIG || ".heroku-review-app-mcp.json";
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const config = loadConfig(configPath(argv));
  assertPinned(config, argv);
  const client = new HerokuClient(await herokuToken());
  await buildServer(config, client).connect(new StdioServerTransport());
}

main().catch((e) => {
  // stdout belongs to the MCP transport; diagnostics go to stderr.
  console.error(`heroku-review-app-mcp: ${(e as Error).message}`);
  process.exit(1);
});
