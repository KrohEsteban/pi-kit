#!/usr/bin/env node

import { createOperations } from "./presentation/operations-factory.js";
import { startEngine } from "./presentation/engine.js";

async function main(): Promise<void> {
  const [command = "status", subcommand, ...flags] = process.argv.slice(2);
  if (command === "serve") {
    await startEngine();
    return;
  }
  const operations = createOperations();
  let result: unknown;
  if (command === "start") result = await operations.start(flags.includes("--tunnel"));
  else if (command === "stop") result = await operations.stop();
  else if (command === "restart") result = await operations.restart(flags.includes("--tunnel"));
  else if (command === "status") result = await operations.status();
  else if (command === "doctor") result = await operations.doctor();
  else if (command === "memory" && subcommand === "status") result = operations.memoryStatus();
  else if (command === "dream") result = await operations.dream();
  else if (command === "service" && subcommand === "install") result = await operations.serviceInstall();
  else {
    result = {
      code: "invalid_command",
      usage: "pi-kit <start|stop|restart|status|doctor|memory status|dream|serve|service install> [--tunnel]",
    };
    process.exitCode = 2;
  }
  console.log(JSON.stringify(result, null, 2));
}

main().catch((error: unknown) => {
  console.error(JSON.stringify({ code: "operation_failed", message: error instanceof Error ? error.message : String(error) }));
  process.exitCode = 1;
});
