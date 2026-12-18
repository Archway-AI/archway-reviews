#!/usr/bin/env node
import { runReviewsCli, runStdioMcpServer } from "./reviews-cli.ts";

const argv = process.argv.slice(2);

if (argv[0] === "mcp") {
  await runStdioMcpServer(process.stdin, process.stdout);
} else {
  const result = await runReviewsCli(argv);
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
}
