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
import type { ProcessLiveness, UpdateStore } from "../application/ports.js";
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
import {
  legacyDatabasePath,
  migrateDatabaseLocation,
} from "../infrastructure/database-migration.js";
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

export interface CreateOperationsOptions {
  migrateDatabase?: boolean;
}

const LEGACY_PATH_SCHEMA_VERSION = 8;

function runtimeDatabaseTarget(paths: RuntimePaths): {
  path: string;
  maxSchemaVersion: number | undefined;
} {
  const legacyPath = legacyDatabasePath(paths);
  const useLegacy = !existsSync(paths.databaseFile) && existsSync(legacyPath);
  return {
    path: useLegacy ? legacyPath : paths.databaseFile,
    // v9 drops the legacy tasks table, which only the location migration may archive first.
    maxSchemaVersion: useLegacy ? LEGACY_PATH_SCHEMA_VERSION : undefined,
  };
}

function runtimeUpdateDatabaseExists(paths: RuntimePaths): boolean {
  return existsSync(paths.databaseFile) || existsSync(legacyDatabasePath(paths));
}

function openRuntimeUpdateRepository(paths: RuntimePaths): UpdateRepository {
  const target = runtimeDatabaseTarget(paths);
  return new UpdateRepository(target.path,
    target.maxSchemaVersion === undefined
      ? {}
      : { maxSchemaVersion: target.maxSchemaVersion });
}

function openRuntimeChatRepository(paths: RuntimePaths): ChatRepository {
  const target = runtimeDatabaseTarget(paths);
  return new ChatRepository(target.path,
    target.maxSchemaVersion === undefined
      ? {}
      : { maxSchemaVersion: target.maxSchemaVersion });
}

class DatabaseMigrationUpdateStore implements UpdateStore {
  #current: UpdateRepository;
  readonly #open: () => UpdateRepository;

  public constructor(current: UpdateRepository, open: () => UpdateRepository) {
    this.#current = current;
    this.#open = open;
  }

  public reload(migrate: () => void): void {
    this.#current.close();
    try {
      migrate();
    } catch (error) {
      this.#current = this.#open();
      throw error;
    }
    this.#current = this.#open();
  }

  public close(): void {
    this.#current.close();
  }

  public findById(operationId: Parameters<UpdateStore["findById"]>[0]) {
    return this.#current.findById(operationId);
  }

  public latestOperation() {
    return this.#current.latestOperation();
  }

  public listSteps(operationId: Parameters<UpdateStore["listSteps"]>[0]) {
    return this.#current.listSteps(operationId);
  }

  public insertScheduled(input: Parameters<UpdateStore["insertScheduled"]>[0]): void {
    this.#current.insertScheduled(input);
  }

  public setRevisions(
    operationId: Parameters<UpdateStore["setRevisions"]>[0],
    input: Parameters<UpdateStore["setRevisions"]>[1],
  ): void {
    this.#current.setRevisions(operationId, input);
  }

  public markRunning(
    operationId: Parameters<UpdateStore["markRunning"]>[0],
    runner: Parameters<UpdateStore["markRunning"]>[1],
    startedAt: Parameters<UpdateStore["markRunning"]>[2],
  ): boolean {
    return this.#current.markRunning(operationId, runner, startedAt);
  }

  public setCurrentStep(
    operationId: Parameters<UpdateStore["setCurrentStep"]>[0],
    step: Parameters<UpdateStore["setCurrentStep"]>[1],
  ): void {
    this.#current.setCurrentStep(operationId, step);
  }

  public startStep(
    operationId: Parameters<UpdateStore["startStep"]>[0],
    name: Parameters<UpdateStore["startStep"]>[1],
    startedAt: Parameters<UpdateStore["startStep"]>[2],
  ): void {
    this.#current.startStep(operationId, name, startedAt);
  }

  public finishStep(
    operationId: Parameters<UpdateStore["finishStep"]>[0],
    name: Parameters<UpdateStore["finishStep"]>[1],
    input: Parameters<UpdateStore["finishStep"]>[2],
  ): void {
    this.#current.finishStep(operationId, name, input);
  }

  public skipPendingSteps(
    operationId: Parameters<UpdateStore["skipPendingSteps"]>[0],
    finishedAt: Parameters<UpdateStore["skipPendingSteps"]>[1],
    summary: Parameters<UpdateStore["skipPendingSteps"]>[2],
  ): void {
    this.#current.skipPendingSteps(operationId, finishedAt, summary);
  }

  public skipRunningAndPendingSteps(
    operationId: Parameters<UpdateStore["skipRunningAndPendingSteps"]>[0],
    finishedAt: Parameters<UpdateStore["skipRunningAndPendingSteps"]>[1],
    summary: Parameters<UpdateStore["skipRunningAndPendingSteps"]>[2],
  ): void {
    this.#current.skipRunningAndPendingSteps(operationId, finishedAt, summary);
  }

  public finishOperation(
    operationId: Parameters<UpdateStore["finishOperation"]>[0],
    input: Parameters<UpdateStore["finishOperation"]>[1],
  ): void {
    this.#current.finishOperation(operationId, input);
  }

  public listInFlight() {
    return this.#current.listInFlight();
  }

  public listPendingDelivery(limit: Parameters<UpdateStore["listPendingDelivery"]>[0]) {
    return this.#current.listPendingDelivery(limit);
  }

  public markNoticeDelivery(
    operationId: Parameters<UpdateStore["markNoticeDelivery"]>[0],
    delivery: Parameters<UpdateStore["markNoticeDelivery"]>[1],
  ): void {
    this.#current.markNoticeDelivery(operationId, delivery);
  }
}

export function createOperations(
  env: NodeJS.ProcessEnv = process.env,
  options: CreateOperationsOptions = {},
): Operations {
  const packageRoot = findPackageRoot();
  const paths = resolveRuntimePaths(env);
  if (options.migrateDatabase !== false) migrateDatabaseLocation(paths);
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
    updateRepository ??= openRuntimeUpdateRepository(paths);
    return updateRepository;
  };
  const openChats = (): ChatRepository => {
    chatRepository ??= openRuntimeChatRepository(paths);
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
    {
      pending: () => existsSync(legacyDatabasePath(paths)),
      migrate: () => migrateDatabaseLocation(paths),
    },
  );
}

function createUpdateTransactionHost(
  packageRoot: string,
  paths: ReturnType<typeof resolveRuntimePaths>,
  compose: ComposeManager,
  systemd: SystemdManager,
  packageUpdate: PackageUpdateRunner,
  migrateBeforeRestart?: () => void | Promise<void>,
): UpdateTransactionHost {
  return {
    refreshLinks: () => systemd.refreshLinks(),
    composeUp: async (tunnel, runSignal) => {
      await compose.start(tunnel, runSignal);
    },
    engineUnitActive: () => systemd.engineActive(),
    restartEngine: async (runSignal) => {
      if (migrateBeforeRestart !== undefined) {
        const stopped = await systemd.stopEngine(runSignal);
        if (!stopped.stopped) {
          throw new AppError(
            "systemd_restart_failed",
            "pi-kit-engine.service is not active; start it with pi-kit service install or run pi-kit restart from an external terminal",
            500,
          );
        }
        await migrateBeforeRestart();
        await systemd.startEngineOnly(runSignal);
        return;
      }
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
  if (!runtimeUpdateDatabaseExists(paths)) {
    throw new AppError("update_operation_not_found", "Update operation not found", 404);
  }
  const legacyDatabasePending = existsSync(legacyDatabasePath(paths));
  const store = new DatabaseMigrationUpdateStore(
    openRuntimeUpdateRepository(paths),
    () => openRuntimeUpdateRepository(paths),
  );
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
    const migrateLegacy = legacyDatabasePending
      ? () => store.reload(() => migrateDatabaseLocation(paths))
      : undefined;
    const packageRoot = findPackageRoot();
    const runner = new SystemProcessRunner();
    const compose = new ComposeManager(packageRoot, paths, runner);
    const systemd = new SystemdManager(packageRoot, paths, runner);
    const settings = loadEngineSettings(paths, process.env, { migrateDatabase: false });
    const probe = new SystemUpdateReadinessProbe(packageRoot, paths, settings, runner);
    const liveness = new SystemProcessLiveness();
    const packageUpdate = new PackageUpdateRunner(packageRoot, paths, runner);
    const transaction = new UpdateTransaction({
      store,
      probe,
      host: createUpdateTransactionHost(
        packageRoot,
        paths,
        compose,
        systemd,
        packageUpdate,
        migrateLegacy,
      ),
      selfIdentity: () => ({
        pid: process.pid,
        starttime: liveness.selfStarttime(),
        bootId: liveness.currentBootId(),
      }),
      ...(migrateLegacy === undefined ? {} : { afterEngineStopped: migrateLegacy }),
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
  if (!runtimeUpdateDatabaseExists(paths)) {
    throw new AppError("update_operation_not_found", "Update operation not found", 404);
  }
  const legacyDatabasePending = existsSync(legacyDatabasePath(paths));
  const store = new DatabaseMigrationUpdateStore(
    openRuntimeUpdateRepository(paths),
    () => openRuntimeUpdateRepository(paths),
  );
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
    if (legacyDatabasePending) {
      await systemd.stopEngine(signal);
      store.reload(() => migrateDatabaseLocation(paths));
    }
    const settings = loadEngineSettings(paths, process.env, { migrateDatabase: false });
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
