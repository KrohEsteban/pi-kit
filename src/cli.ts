#!/usr/bin/env node

import {
  createJobService,
  createOperations,
  runInternalUpdateActivation,
  runInternalUpdateTransaction,
} from "./presentation/operations-factory.js";
import { parseCommandArgs, type CommandInvocation } from "./presentation/command-args.js";
import { JOB_USAGE, parseJobArgs } from "./presentation/job-args.js";
import { PRUNE_USAGE, parsePruneArgs } from "./presentation/prune-args.js";
import { startEngine } from "./presentation/engine.js";
import { migrateDatabaseLocation } from "./infrastructure/database-migration.js";
import { resolveRuntimePaths } from "./infrastructure/runtime-config.js";
import { AppError, errorCode } from "./domain/errors.js";
import { defaultLogger, installProcessErrorHandlers, logError } from "./application/logger.js";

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

async function runPruneCommand(argv: string[]): Promise<unknown> {
  const invocation = parsePruneArgs(argv);
  const operations = createOperations();
  try {
    return await operations.prune({
      sessions: invocation.sessions,
      agentRuns: invocation.agentRuns,
      artifacts: invocation.artifacts,
      dryRun: invocation.dryRun,
      ...(invocation.olderThanDays === undefined ? {} : { olderThanDays: invocation.olderThanDays }),
    });
  } finally {
    operations.close();
  }
}

async function runInternalUpdateCommand(
  command: "update-run" | "update-activate",
  argv: string[],
): Promise<void> {
  const operationId = argv[0];
  if (
    argv.length !== 1
    || operationId === undefined
    || !/^[0-9a-f-]{36}$/.test(operationId)
  ) {
    throw new AppError(
      "invalid_update_operation_id",
      `internal ${command} requires one update operation id`,
      400,
    );
  }
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  process.once("SIGTERM", abort);
  process.once("SIGINT", abort);
  try {
    const result = command === "update-activate"
      ? await runInternalUpdateActivation(operationId, controller.signal)
      : await runInternalUpdateTransaction(operationId, controller.signal);
    console.log(JSON.stringify(result));
    process.exitCode = result.exitCode;
  } finally {
    process.off("SIGTERM", abort);
    process.off("SIGINT", abort);
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === "serve") {
    await startEngine();
    return;
  }
  const internalCommand = argv[0] === "internal"
    && (argv[1] === "update-run" || argv[1] === "update-activate")
    ? argv[1]
    : null;
  const defersMigration = internalCommand !== null
    || argv[0] === "restart"
    || argv[0] === "update";
  if (!defersMigration) migrateDatabaseLocation(resolveRuntimePaths());
  if (internalCommand !== null) {
    await runInternalUpdateCommand(internalCommand, argv.slice(2));
    return;
  }
  if (argv[0] === "job") {
    try {
      const result = runJobCommand(argv.slice(1));
      console.log(JSON.stringify(result, null, 2));
    } catch (error) {
      if (error instanceof AppError && error.code === "invalid_job_usage") {
        console.log(JSON.stringify({ code: error.code, message: error.message, usage: JOB_USAGE }, null, 2));
        process.exitCode = 2;
        return;
      }
      throw error;
    }
    return;
  }
  if (argv[0] === "prune") {
    try {
      const result = await runPruneCommand(argv.slice(1));
      console.log(JSON.stringify(result, null, 2));
    } catch (error) {
      if (error instanceof AppError && error.code === "invalid_prune_usage") {
        console.log(JSON.stringify({ code: error.code, message: error.message, usage: PRUNE_USAGE }, null, 2));
        process.exitCode = 2;
        return;
      }
      throw error;
    }
    return;
  }
  const usage = "pi-kit <start|stop|restart|update|status|doctor|memory status|dream [--recover-lock]|backup|rotate-secrets|serve|service install|job ...|prune ...> [--tunnel]";
  let invocation: CommandInvocation;
  try {
    invocation = parseCommandArgs(argv);
  } catch (error) {
    if (error instanceof AppError && error.code === "invalid_command") {
      console.log(JSON.stringify({ code: error.code, usage }, null, 2));
      process.exitCode = 2;
      return;
    }
    if (error instanceof AppError && error.code === "invalid_command_usage") {
      console.log(JSON.stringify({ code: error.code, message: error.message, usage }, null, 2));
      process.exitCode = 2;
      return;
    }
    throw error;
  }
  const { command, subcommand, tunnel, recoverLock, destination } = invocation;
  const operations = createOperations(process.env, { migrateDatabase: !defersMigration });
  let result: unknown;
  try {
    if (command === "start") result = await operations.start(tunnel);
    else if (command === "stop") result = await operations.stop();
    else if (command === "restart") result = await operations.restart(tunnel);
    else if (command === "update") result = await operations.update(tunnel);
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
    else if (command === "dream") {
      result = recoverLock ? operations.recoverDreamLock() : await operations.dream();
    }
    else if (command === "backup") result = await operations.backup(destination);
    else if (command === "rotate-secrets") result = await operations.rotateSecrets();
    else if (command === "service" && subcommand === "install") result = await operations.serviceInstall();
    else {
      result = { code: "invalid_command", usage };
      process.exitCode = 2;
    }
  } finally {
    operations.close();
  }
  console.log(JSON.stringify(result, null, 2));
}

installProcessErrorHandlers();

main().catch((error: unknown) => {
  try {
    logError(defaultLogger, error, {
      code: errorCode(error) ?? "operation_failed",
    });
  } finally {
    process.exitCode = 1;
  }
});
