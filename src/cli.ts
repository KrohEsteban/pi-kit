#!/usr/bin/env node

import { createOperations } from "./presentation/operations-factory.js";
import { parseCommandArgs } from "./presentation/command-args.js";
import { startEngine } from "./presentation/engine.js";
import { AppError } from "./domain/errors.js";

async function main(): Promise<void> {
  const { command, subcommand, flags, args, tunnel } = parseCommandArgs(process.argv.slice(2));
  if (command === "serve") {
    await startEngine();
    return;
  }
  const operations = createOperations();
  let result: unknown;
  if (command === "start") result = await operations.start(tunnel);
  else if (command === "stop") result = await operations.stop();
  else if (command === "restart") result = await operations.restart(tunnel);
  else if (command === "status") result = await operations.status();
  else if (command === "doctor") {
    result = await operations.doctor();
    if (Array.isArray(result) && result.some((check) => {
      const record = check as { required?: unknown; ok?: unknown };
      return record.required === true && record.ok !== true;
    })) {
      process.exitCode = 1;
    }
  }
  else if (command === "memory" && subcommand === "status") result = operations.memoryStatus();
  else if (command === "dream") result = await operations.dream();
  else if (command === "task" && subcommand === "list") result = operations.listTasks();
  else if (command === "task" && subcommand === "get" && flags[0] !== undefined) result = operations.getTask(flags[0]);
  else if (command === "task" && subcommand === "approve" && flags[0] !== undefined) result = await operations.approveTask(flags[0]);
  else if (command === "task" && subcommand === "cancel" && flags[0] !== undefined) result = operations.cancelTask(flags[0]);
  else if (command === "task" && subcommand === "publish" && flags[0] !== undefined) result = await operations.publishTask(flags[0]);
  else if (command === "project" && subcommand === "list") result = operations.listProjects();
  else if (command === "project" && subcommand === "add" && flags[0] !== undefined && flags[1] !== undefined) {
    result = operations.addProject(flags[0], flags[1], flags[2]);
  }
  else if (command === "project" && subcommand === "remove" && flags[0] !== undefined) result = operations.removeProject(flags[0]);
  else if (command === "backup") result = await operations.backup(args[0]);
  else if (command === "service" && subcommand === "install") result = await operations.serviceInstall();
  else {
    result = {
      code: "invalid_command",
      usage: "pi-kit <start|stop|restart|status|doctor|memory status|dream|task list|task get|task approve|task cancel|task publish|project list|project add|project remove|backup|serve|service install> [--tunnel]",
    };
    process.exitCode = 2;
  }
  console.log(JSON.stringify(result, null, 2));
}

main().catch((error: unknown) => {
  console.error(JSON.stringify({
    code: error instanceof AppError ? error.code : "operation_failed",
    message: error instanceof Error ? error.message : String(error),
  }));
  process.exitCode = 1;
});
