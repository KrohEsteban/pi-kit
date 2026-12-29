import { randomUUID } from "node:crypto";
import { AppError, errorMessage, errorStack } from "../domain/errors.js";
import type { NotificationPublisher } from "../domain/notification.js";
import { PI_KIT_PACKAGE_SOURCE, boundDiagnostic } from "../domain/update.js";
import type { ComposeManager } from "../infrastructure/compose-manager.js";
import type { SystemdManager } from "../infrastructure/systemd-manager.js";
import type { DoctorService } from "./doctor-service.js";
import type { DreamService } from "./dream-service.js";
import type { MemoryService } from "./memory-service.js";
import type { BackupService } from "./backup-service.js";
import type { SecretRotationService } from "./secret-rotation-service.js";
import { secretRotationRequiresHostTerminalError } from "./secret-rotation-service.js";
import type { HostUpdateService } from "./host-update-service.js";
import type { UpdateOrigin } from "./update-origin.js";
import type {
  PruneRequest,
  RetentionResult,
  RetentionService,
} from "./retention-service.js";
import {
  ExternalUpdateNotificationProducer,
  type ExternalUpdateRestartEvent,
} from "./update-notification-producer.js";

export interface LegacyDatabaseMigration {
  pending: () => boolean;
  migrate: () => void;
}

export class Operations {
  readonly #externalUpdateProducer = new ExternalUpdateNotificationProducer();

  public constructor(
    private readonly compose: ComposeManager,
    private readonly systemd: SystemdManager,
    private readonly doctorService: DoctorService,
    private readonly memoryService: MemoryService,
    private readonly dreamService: DreamService,
    private readonly backupService: BackupService,
    private readonly secretRotationService: SecretRotationService,
    private readonly hostUpdate: HostUpdateService,
    private readonly detectOrigin: () => UpdateOrigin,
    private readonly closeResources?: () => void,
    private readonly notifications?: NotificationPublisher,
    private readonly retentionService?: RetentionService,
    private readonly engineRunning?: () => Promise<boolean>,
    private readonly legacyDatabaseMigration?: LegacyDatabaseMigration,
  ) {}

  public close(): void {
    try {
      this.dreamService.close();
    } finally {
      this.closeResources?.();
    }
  }

  public dispose(): void {
    this.close();
  }

  public async start(tunnel: boolean) {
    const engine = await this.systemd.install();
    const compose = await this.compose.start(tunnel);
    return { ...compose, engine };
  }

  public stop() {
    return this.compose.stop();
  }

  public status() {
    return this.compose.status();
  }

  public async restart(tunnel: boolean) {
    const origin = this.detectOrigin();
    if (origin.kind === "in-tree") {
      return this.hostUpdate.schedule({
        kind: "restart",
        tunnel,
        chatId: origin.chatId,
        sessionId: origin.sessionId,
      });
    }
    const invocationId = randomUUID();
    let engineRestarted = false;
    try {
      let engine: { restarted: boolean };
      if (this.legacyDatabaseMigration?.pending() === true) {
        const stopped = await this.systemd.stopEngine();
        this.legacyDatabaseMigration.migrate();
        this.systemd.refreshLinks();
        engineRestarted = stopped.stopped;
        if (stopped.stopped) await this.systemd.startEngineOnly();
        engine = { restarted: engineRestarted };
      } else {
        engine = await this.systemd.restartEngine();
        engineRestarted = engine.restarted;
      }
      const compose = await this.compose.start(tunnel);
      this.#publishExternal({
        invocationId,
        status: "succeeded",
        engineRestarted,
        tunnel,
        error: null,
      });
      return {
        ...compose,
        engine,
        warning: engine.restarted
          ? null
          : "pi-kit-engine.service is not active; the engine restart was skipped. Run pi-kit service install if the unit is missing, then start pi-kit-engine.service (systemctl --user start pi-kit-engine.service) or run pi-kit start.",
      };
    } catch (error) {
      this.#publishExternal({
        invocationId,
        status: "failed",
        engineRestarted,
        tunnel,
        error: errorMessage(error),
      });
      throw error;
    }
  }

  public async update(tunnel = false) {
    const origin = this.detectOrigin();
    if (origin.kind === "in-tree") {
      return this.hostUpdate.schedule({
        kind: "update",
        tunnel,
        chatId: origin.chatId,
        sessionId: origin.sessionId,
      });
    }
    throw new AppError(
      "update_requires_host_pi_cli",
      `pi-kit update is only available inside the running pi-kit engine. From an external host terminal run "pi update ${PI_KIT_PACKAGE_SOURCE}" then "pi-kit restart [--tunnel]".`,
      400,
    );
  }

  #publishExternal(event: ExternalUpdateRestartEvent): void {
    if (this.notifications === undefined) return;
    try {
      this.#externalUpdateProducer.publish(event, this.notifications);
    } catch (error) {
      console.error(JSON.stringify({
        level: "error",
        code: "notification_publish_failed",
        message: boundDiagnostic(errorMessage(error), 500),
        stack: errorStack(error),
      }));
    }
  }

  public serviceInstall() {
    return this.systemd.install();
  }

  public doctor() {
    return this.doctorService.check();
  }

  public memoryStatus() {
    return this.memoryService.status();
  }

  public async prune(options: PruneRequest = {}): Promise<RetentionResult> {
    if (this.retentionService === undefined) {
      throw new AppError("retention_unavailable", "Retention service is not configured", 500);
    }
    if (options.dryRun !== true && await this.engineRunning?.() === true) {
      throw new AppError(
        "prune_requires_engine_stopped",
        "Live retention pruning runs in the engine janitor while the engine is running; stop the engine first, or use pi-kit prune --dry-run for a read-only plan",
        409,
      );
    }
    return this.retentionService.run(options);
  }

  public dream() {
    return this.dreamService.run();
  }

  public recoverDreamLock() {
    return this.dreamService.recoverLock();
  }

  public backup(destination?: string) {
    return this.backupService.create(destination);
  }

  public async rotateSecrets() {
    const origin = this.detectOrigin();
    if (origin.kind === "in-tree") throw secretRotationRequiresHostTerminalError();
    return this.secretRotationService.rotate();
  }
}
