import { BackupService } from "../application/backup-service.js";
import { DoctorService } from "../application/doctor-service.js";
import { DreamService } from "../application/dream-service.js";
import { JobService } from "../application/job-service.js";
import { MemoryService } from "../application/memory-service.js";
import { NotificationService } from "../application/notification-service.js";
import { supervisionInputFromDelegationConfig } from "../application/pi-child.js";
import { Operations } from "../application/operations.js";
import { SecretRotationService } from "../application/secret-rotation-service.js";
import type { NotificationPublisher } from "../domain/notification.js";
import { ChatRepository } from "../infrastructure/chat-repository.js";
import { ComposeManager } from "../infrastructure/compose-manager.js";
import { JobRepository } from "../infrastructure/job-repository.js";
import { MemoryStore } from "../infrastructure/memory-store.js";
import { NotificationRepository } from "../infrastructure/notification-repository.js";
import { findPackageRoot } from "../infrastructure/package-layout.js";
import { RpcPiChildRunner } from "../infrastructure/pi-child-runner.js";
import { SystemProcessRunner } from "../infrastructure/process-runner.js";
import {
  readDelegationRuntimeConfig,
  readMemoryContextBudget,
  resolveRuntimePaths,
} from "../infrastructure/runtime-config.js";
import { SystemdManager } from "../infrastructure/systemd-manager.js";
import { existsSync } from "node:fs";
import { readEnvValues, writeEnvFileAtomic } from "../infrastructure/env-file.js";
import { WebSessionRepository } from "../infrastructure/web-session-repository.js";

export function createMemoryService(): MemoryService {
  const paths = resolveRuntimePaths();
  return new MemoryService(new MemoryStore(), paths, readMemoryContextBudget(paths));
}

export function createNotificationService(): NotificationService {
  const paths = resolveRuntimePaths();
  return new NotificationService(new NotificationRepository(paths.databaseFile));
}

export function createJobService(): JobService {
  const paths = resolveRuntimePaths();
  return new JobService(
    new JobRepository(paths.databaseFile),
    new ChatRepository(paths.databaseFile),
  );
}

export function createLazyNotificationPublisher(): NotificationPublisher {
  return {
    publish(input) {
      const service = createNotificationService();
      try {
        return service.publish(input);
      } finally {
        service.close();
      }
    },
  };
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
  const childRunner = new RpcPiChildRunner(runner);
  const delegationConfig = readDelegationRuntimeConfig(paths);
  const dream = new DreamService(memory, store, paths, childRunner, packageRoot, {
    progressIntervalMs: delegationConfig.progressIntervalMs,
    supervision: supervisionInputFromDelegationConfig(delegationConfig),
    notifications: createLazyNotificationPublisher(),
  });
  const backup = new BackupService(paths, runner);
  const secretRotation = new SecretRotationService({
    envFile: paths.envFile,
    store: {
      readEnv: () => (existsSync(paths.envFile) ? readEnvValues(paths.envFile) : null),
      writeEnv: (values) => writeEnvFileAtomic(paths.envFile, values),
    },
    sessions: {
      revokeAll: () => {
        if (!existsSync(paths.databaseFile)) return { sessionsRevoked: 0, attemptsCleared: 0 };
        const repository = new WebSessionRepository(paths.databaseFile);
        try {
          return repository.revokeAll();
        } finally {
          repository.close();
        }
      },
    },
    services: {
      restartEngine: () => systemd.restartEngine(),
      recreateServices: (names) => compose.recreateServices(names),
    },
  });
  return new Operations(compose, systemd, doctor, memory, dream, backup, secretRotation);
}
