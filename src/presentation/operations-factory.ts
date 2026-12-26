import { BackupService } from "../application/backup-service.js";
import { DoctorService } from "../application/doctor-service.js";
import { DreamService } from "../application/dream-service.js";
import { HostUpdateService } from "../application/host-update-service.js";
import { JobService } from "../application/job-service.js";
import { MemoryService } from "../application/memory-service.js";
import { NotificationService } from "../application/notification-service.js";
import { supervisionInputFromDelegationConfig } from "../application/pi-child.js";
import { Operations } from "../application/operations.js";
import { SecretRotationService } from "../application/secret-rotation-service.js";
import { RetentionService } from "../application/retention-service.js";
import { isInEngineScope } from "../application/engine-scope.js";
import { probeProcessStatus } from "../application/dream-lock.js";
import type { ProcessLiveness } from "../application/ports.js";
import type { RuntimePaths } from "../domain/config.js";
import { detectUpdateOrigin } from "../application/update-origin.js";
import {
  UpdateTransaction,
  validateUpdateActivation,
  type UpdateTransactionHost,
  type UpdateTransactionResult,
} from "../application/update-transaction.js";
import { isTerminalUpdateStatus } from "../domain/update.js";
import type { NotificationPublisher } from "../domain/notification.js";
import { AppError } from "../domain/errors.js";
import { ChatRepository } from "../infrastructure/chat-repository.js";
import { migrateDatabaseLocation } from "../infrastructure/database-migration.js";
import { ComposeManager } from "../infrastructure/compose-manager.js";
import { JobRepository } from "../infrastructure/job-repository.js";
import { MemoryStore } from "../infrastructure/memory-store.js";
import { NotificationRepository } from "../infrastructure/notification-repository.js";
import { findPackageRoot } from "../infrastructure/package-layout.js";
import { RpcPiChildRunner } from "../infrastructure/pi-child-runner.js";
import { SystemProcessLiveness, readEngineRecord } from "../infrastructure/process-liveness.js";
import { SystemProcessRunner } from "../infrastructure/process-runner.js";
import {
  readDelegationRuntimeConfig,
  readMemoryContextBudget,
  readMemoryContextSectionBudgets,
  resolveRuntimePaths,
  loadEngineSettings,
} from "../infrastructure/runtime-config.js";
import { SystemdManager } from "../infrastructure/systemd-manager.js";
import { UpdateRepository } from "../infrastructure/update-repository.js";
import { PackageUpdateRunner, describeActivatedCli } from "../infrastructure/package-update-runner.js";
import { SystemUpdateReadinessProbe } from "../infrastructure/update-probe.js";
import { existsSync } from "node:fs";
import { readEnvValues, updateEnvFileAtomic } from "../infrastructure/env-file.js";
import { WebSessionRepository } from "../infrastructure/web-session-repository.js";

export function createMemoryService(): MemoryService {
  const paths = resolveRuntimePaths();
  migrateDatabaseLocation(paths);
  return new MemoryService(new MemoryStore(), paths, {
    maxContextChars: readMemoryContextBudget(paths),
    sectionBudgets: readMemoryContextSectionBudgets(paths),
  });
}

export function createNotificationService(): NotificationService {
  const paths = resolveRuntimePaths();
  migrateDatabaseLocation(paths);
  return new NotificationService(new NotificationRepository(paths.databaseFile));
}

export function createJobService(): JobService {
  const paths = resolveRuntimePaths();
  migrateDatabaseLocation(paths);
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

export function createEngineRunning(
  paths: RuntimePaths,
  liveness: ProcessLiveness,
  systemd: Pick<SystemdManager, "engineActive">,
): () => Promise<boolean> {
  return async (): Promise<boolean> => {
    const record = readEngineRecord(paths);
    if (record !== null) {
      const status = probeProcessStatus(liveness, record.pid, record.starttime, record.bootId);
      if (status !== "dead") return true;
    }
    return await systemd.engineActive();
  };
}

export function createOperations(env: NodeJS.ProcessEnv = process.env): Operations {
  const packageRoot = findPackageRoot();
  const paths = resolveRuntimePaths(env);
  migrateDatabaseLocation(paths);
  const runner = new SystemProcessRunner();
  const compose = new ComposeManager(packageRoot, paths, runner);
  const systemd = new SystemdManager(packageRoot, paths, runner);
  const doctor = new DoctorService(packageRoot, paths, runner);
  const store = new MemoryStore();
  const memory = new MemoryService(store, paths, {
    maxContextChars: readMemoryContextBudget(paths),
    sectionBudgets: readMemoryContextSectionBudgets(paths),
  });
  const childRunner = new RpcPiChildRunner(runner);
  const delegationConfig = readDelegationRuntimeConfig(paths);
  const liveness = new SystemProcessLiveness();
  const notifications = createLazyNotificationPublisher();
  const dream = new DreamService(memory, store, paths, childRunner, packageRoot, {
    progressIntervalMs: delegationConfig.progressIntervalMs,
    supervision: supervisionInputFromDelegationConfig(delegationConfig),
    notifications,
    liveness,
  });
  const backup = new BackupService(paths, runner, undefined, undefined, notifications);
  const retention = new RetentionService(paths, { notifications });
  const originDeps = {
    env,
    currentPid: process.pid,
    liveness,
    readEngineRecord: () => readEngineRecord(paths),
    readSelfCgroup: () => liveness.readCgroup(process.pid),
  };
  const secretRotation = new SecretRotationService({
    envFile: paths.envFile,
    store: {
      readEnv: () => (existsSync(paths.envFile) ? readEnvValues(paths.envFile) : null),
      writeEnv: (values) => updateEnvFileAtomic(paths.envFile, values),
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
    isInEngineScope: () => isInEngineScope(originDeps),
  });
  let updateRepository: UpdateRepository | null = null;
  let chatRepository: ChatRepository | null = null;
  const openUpdates = (): UpdateRepository => {
    updateRepository ??= new UpdateRepository(paths.databaseFile);
    return updateRepository;
  };
  const openChats = (): ChatRepository => {
    chatRepository ??= new ChatRepository(paths.databaseFile);
    return chatRepository;
  };
  const closeResources = (): void => {
    const updates = updateRepository;
    const chats = chatRepository;
    updateRepository = null;
    chatRepository = null;
    try {
      updates?.close();
    } finally {
      chats?.close();
    }
  };
  const hostUpdate = new HostUpdateService({
    packageRoot,
    openUpdates,
    openChats,
    dispatcher: systemd,
    liveness,
    broadcast: () => {},
    notifications,
  });
  const detectOrigin = () => detectUpdateOrigin(originDeps);
  const engineRunning = createEngineRunning(paths, liveness, systemd);
  return new Operations(
    compose,
    systemd,
    doctor,
    memory,
    dream,
    backup,
    secretRotation,
    hostUpdate,
    detectOrigin,
    closeResources,
    notifications,
    retention,
    engineRunning,
  );
}

function createUpdateTransactionHost(
  packageRoot: string,
  paths: ReturnType<typeof resolveRuntimePaths>,
  compose: ComposeManager,
  systemd: SystemdManager,
  packageUpdate: PackageUpdateRunner,
): UpdateTransactionHost {
  return {
    refreshLinks: () => systemd.refreshLinks(),
    composeUp: async (tunnel, runSignal) => {
      await compose.start(tunnel, runSignal);
    },
    engineUnitActive: () => systemd.engineActive(),
    restartEngine: async (runSignal) => {
      const result = await systemd.restartEngineOnly(runSignal);
      if (!result.restarted) {
        throw new AppError(
          "systemd_restart_failed",
          "pi-kit-engine.service is not active; start it with pi-kit service install or run pi-kit restart from an external terminal",
          500,
        );
      }
    },
    stopEngine: (runSignal) => systemd.stopEngine(runSignal),
    startEngine: async (runSignal) => {
      await systemd.startEngineOnly(runSignal);
    },
    readRevision: (runSignal) => packageUpdate.readRevision(runSignal),
    runPackageUpdate: (runSignal) => packageUpdate.runPackageUpdate(runSignal),
    reconcileLockfile: (runSignal) => packageUpdate.reconcileLockfile(runSignal),
    validateNewEntrypoint: () => packageUpdate.validateEntrypoint(),
    activateCli: (operationId) => packageUpdate.activateCli(operationId),
    describeActivatedCli: (operation) => describeActivatedCli(packageRoot, operation.currentRevision),
  };
}

export async function runInternalUpdateTransaction(
  operationId: string,
  signal: AbortSignal,
): Promise<UpdateTransactionResult> {
  const paths = resolveRuntimePaths();
  migrateDatabaseLocation(paths);
  if (!existsSync(paths.databaseFile)) {
    throw new AppError("update_operation_not_found", "Update operation not found", 404);
  }
  const store = new UpdateRepository(paths.databaseFile);
  try {
    const operation = store.findById(operationId);
    if (operation === null) {
      throw new AppError("update_operation_not_found", "Update operation not found", 404);
    }
    if (isTerminalUpdateStatus(operation.status)) {
      return { exitCode: 0, operationId, status: operation.status };
    }
    if (operation.status === "running") {
      throw new AppError(
        "update_operation_running",
        `Update operation ${operationId} is already running`,
        409,
      );
    }
    const packageRoot = findPackageRoot();
    const runner = new SystemProcessRunner();
    const compose = new ComposeManager(packageRoot, paths, runner);
    const systemd = new SystemdManager(packageRoot, paths, runner);
    const settings = loadEngineSettings(paths);
    const probe = new SystemUpdateReadinessProbe(packageRoot, paths, settings, runner);
    const liveness = new SystemProcessLiveness();
    const packageUpdate = new PackageUpdateRunner(packageRoot, paths, runner);
    const transaction = new UpdateTransaction({
      store,
      probe,
      host: createUpdateTransactionHost(packageRoot, paths, compose, systemd, packageUpdate),
      selfIdentity: () => ({
        pid: process.pid,
        starttime: liveness.selfStarttime(),
        bootId: liveness.currentBootId(),
      }),
    });
    return await transaction.run(operationId, signal);
  } finally {
    store.close();
  }
}

export async function runInternalUpdateActivation(
  operationId: string,
  signal: AbortSignal,
): Promise<UpdateTransactionResult> {
  const paths = resolveRuntimePaths();
  migrateDatabaseLocation(paths);
  if (!existsSync(paths.databaseFile)) {
    throw new AppError("update_operation_not_found", "Update operation not found", 404);
  }
  const store = new UpdateRepository(paths.databaseFile);
  try {
    const liveness = new SystemProcessLiveness();
    const identity = {
      pid: process.pid,
      starttime: liveness.selfStarttime(),
      bootId: liveness.currentBootId(),
    };
    const validation = validateUpdateActivation(store, operationId, identity);
    if (validation.kind === "terminal") return validation.result;
    const packageRoot = findPackageRoot();
    const runner = new SystemProcessRunner();
    const compose = new ComposeManager(packageRoot, paths, runner);
    const systemd = new SystemdManager(packageRoot, paths, runner);
    const settings = loadEngineSettings(paths);
    const probe = new SystemUpdateReadinessProbe(packageRoot, paths, settings, runner);
    const packageUpdate = new PackageUpdateRunner(packageRoot, paths, runner);
    const transaction = new UpdateTransaction({
      store,
      probe,
      host: createUpdateTransactionHost(packageRoot, paths, compose, systemd, packageUpdate),
      selfIdentity: () => ({
        pid: process.pid,
        starttime: liveness.selfStarttime(),
        bootId: liveness.currentBootId(),
      }),
    });
    return await transaction.activate(operationId, signal);
  } finally {
    store.close();
  }
}
