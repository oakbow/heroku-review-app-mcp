#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { herokuToken } from "./auth.js";
import { assertPinned, loadConfig, parseLaunchArgs } from "./config.js";
import { HerokuClient } from "./heroku.js";
import { buildServer } from "./server.js";

async function main(): Promise<void> {
  const args = parseLaunchArgs(process.argv.slice(2));
  const config = loadConfig(args.config ?? process.env.HEROKU_REVIEW_APP_MCP_CONFIG ?? ".heroku-review-app-mcp.json");
  assertPinned(config, args);
  const client = new HerokuClient(await herokuToken());
  await buildServer(config, client).connect(new StdioServerTransport());
}

main().catch((e) => {
  // stdout belongs to the MCP transport; diagnostics go to stderr.
  console.error(`heroku-review-app-mcp: ${(e as Error).message}`);
  process.exit(1);
});
