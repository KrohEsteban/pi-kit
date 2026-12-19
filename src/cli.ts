#!/usr/bin/env node

import { createJobService, createOperations } from "./presentation/operations-factory.js";
import { parseCommandArgs } from "./presentation/command-args.js";
import { JOB_USAGE, parseJobArgs } from "./presentation/job-args.js";
import { startEngine } from "./presentation/engine.js";
import { AppError } from "./domain/errors.js";

function runJobCommand(argv: string[]): unknown {
  const invocation = parseJobArgs(argv);
  const service = createJobService();
  try {
    if (invocation.command === "add") return { job: service.add(invocation.options) };
    if (invocation.command === "list") return { jobs: service.list() };
    if (invocation.command === "enable") return { job: service.enable(invocation.jobId) };
    if (invocation.command === "disable") return { job: service.disable(invocation.jobId) };
    if (invocation.command === "remove") return service.remove(invocation.jobId);
    return { jobId: invocation.jobId, runs: service.history(invocation.jobId, invocation.limit) };
  } finally {
    service.close();
  }
}

async function main(): Promise<void> {
  const { command, subcommand, args, tunnel } = parseCommandArgs(process.argv.slice(2));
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
  else if (command === "backup") result = await operations.backup(args[0]);
  else if (command === "rotate-secrets") result = await operations.rotateSecrets();
  else if (command === "service" && subcommand === "install") result = await operations.serviceInstall();
  else if (command === "job") {
    try {
      result = runJobCommand(args);
    } catch (error) {
      if (error instanceof AppError && error.code === "invalid_job_usage") {
        console.log(JSON.stringify({ code: error.code, message: error.message, usage: JOB_USAGE }, null, 2));
        process.exitCode = 2;
        return;
      }
      throw error;
    }
  }
  else {
    result = {
      code: "invalid_command",
      usage: "pi-kit <start|stop|restart|status|doctor|memory status|dream|backup|rotate-secrets|serve|service install|job ...> [--tunnel]",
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
