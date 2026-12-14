import { DoctorService } from "../application/doctor-service.js";
import { DreamService } from "../application/dream-service.js";
import { MemoryService } from "../application/memory-service.js";
import { Operations } from "../application/operations.js";
import { TaskService } from "../application/task-service.js";
import { ComposeManager } from "../infrastructure/compose-manager.js";
import { GhIssuePublisher } from "../infrastructure/gh-issue-publisher.js";
import { MemoryStore } from "../infrastructure/memory-store.js";
import { findPackageRoot } from "../infrastructure/package-layout.js";
import { PiTaskRunner } from "../infrastructure/pi-task-runner.js";
import { SystemProcessRunner } from "../infrastructure/process-runner.js";
import { readMemoryContextBudget, resolveRuntimePaths } from "../infrastructure/runtime-config.js";
import { SystemdManager } from "../infrastructure/systemd-manager.js";
import { TaskRepository } from "../infrastructure/task-repository.js";

export function createMemoryService(): MemoryService {
  const paths = resolveRuntimePaths();
  return new MemoryService(new MemoryStore(), paths, readMemoryContextBudget(paths));
}

export function createTaskService(): TaskService {
  const packageRoot = findPackageRoot();
  const paths = resolveRuntimePaths();
  const runner = new SystemProcessRunner();
  return new TaskService(
    new TaskRepository(paths.databaseFile),
    paths,
    new PiTaskRunner(packageRoot),
    new GhIssuePublisher(runner),
  );
}

export function createOperations(): Operations {
  const packageRoot = findPackageRoot();
  const paths = resolveRuntimePaths();
  const runner = new SystemProcessRunner();
  const compose = new ComposeManager(packageRoot, paths, runner);
  const systemd = new SystemdManager(packageRoot, paths, runner, compose);
  const doctor = new DoctorService(packageRoot, paths, runner);
  const store = new MemoryStore();
  const memory = new MemoryService(store, paths, readMemoryContextBudget(paths));
  const dream = new DreamService(memory, store, paths, runner, packageRoot);
  const tasks = new TaskService(
    new TaskRepository(paths.databaseFile),
    paths,
    new PiTaskRunner(packageRoot),
    new GhIssuePublisher(runner),
  );
  return new Operations(compose, systemd, doctor, memory, dream, tasks);
}
