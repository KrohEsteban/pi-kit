import { appendFileSync } from "node:fs";
import { TaskService } from "../../dist/application/task-service.js";
import { resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";
import { TaskRepository } from "../../dist/infrastructure/task-repository.js";

const delay = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

class StubRunner {
  async run() {
    await delay(Number(process.env.WORKER_DELAY_MS ?? "0"));
    return { code: 0, stdout: "worker ok\n", stderr: "", cancelled: false };
  }

  cancel() {}

  async dispose() {}
}

class StubPublisher {
  async createIssue() {
    if (process.env.PUBLISH_LOG) appendFileSync(process.env.PUBLISH_LOG, "called\n");
    await delay(Number(process.env.PUBLISH_DELAY_MS ?? "0"));
    if (process.env.PUBLISH_FAIL === "1") throw new Error("gh failed");
    return {
      number: Number(process.env.PUBLISH_NUMBER ?? "77"),
      url: process.env.PUBLISH_URL ?? "https://github.com/owner/demo/issues/77",
    };
  }
}

const [operation, taskId, payload] = process.argv.slice(2);
const paths = resolveRuntimePaths();
const repository = new TaskRepository(paths.databaseFile);
const service = new TaskService(repository, paths, new StubRunner(), new StubPublisher());

try {
  let result;
  if (operation === "approve") {
    service.approve(taskId);
    await service.waitForIdle();
    result = { ok: true, status: service.getTask(taskId).status };
  } else if (operation === "cancel") {
    result = { ok: true, status: service.cancel(taskId).status };
  } else if (operation === "update") {
    result = { ok: true, task: service.updateTask(taskId, JSON.parse(payload || "{}")) };
  } else if (operation === "publish") {
    result = { ok: true, task: await service.publishIssue(taskId) };
  } else if (operation === "split") {
    const split = service.splitTask(taskId, JSON.parse(payload || "[]"));
    result = { ok: true, parent: split.parent, children: split.children };
  } else if (operation === "recover") {
    result = { ok: true, recovered: await service.recoverInterrupted() };
  } else {
    throw new Error(`Unknown operation: ${operation}`);
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({
    ok: false,
    code: error?.code ?? "error",
    message: error instanceof Error ? error.message : String(error),
  })}\n`);
} finally {
  await service.dispose().catch(() => {});
}
