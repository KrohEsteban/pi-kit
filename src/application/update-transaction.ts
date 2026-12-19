import { AppError, errorMessage } from "../domain/errors.js";
import {
  MAX_UPDATE_ERROR_CHARS,
  MAX_UPDATE_STEP_SUMMARY_CHARS,
  TERMINAL_UPDATE_STATUSES,
  UPDATE_STEPS,
  UPDATE_VERIFY_INTERVAL_MS,
  UPDATE_VERIFY_TIMEOUT_MS,
  UPDATE_WEB_SERVICE_PROBE_INTERVAL_MS,
  boundDiagnostic,
  type UpdateRunnerIdentity,
  type UpdateStepName,
} from "../domain/update.js";
import type { UpdateStore } from "./ports.js";

export interface UpdateTransactionHost {
  refreshLinks(signal: AbortSignal): void | Promise<void>;
  composeUp(tunnel: boolean, signal: AbortSignal): Promise<void>;
  engineUnitActive(): Promise<boolean>;
  restartEngine(signal: AbortSignal): Promise<void>;
}

export interface UpdateReadinessProbe {
  engineHealthy(): Promise<boolean>;
  webServiceRunning(): Promise<boolean>;
  webHealthy(): Promise<boolean>;
}

export interface UpdateTransactionOptions {
  store: UpdateStore;
  host: UpdateTransactionHost;
  probe: UpdateReadinessProbe;
  selfIdentity: () => UpdateRunnerIdentity;
  now?: () => Date;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  log?: (record: Record<string, unknown>) => void;
  verifyTimeoutMs?: number;
  verifyIntervalMs?: number;
  webProbeIntervalMs?: number;
}

export interface UpdateTransactionResult {
  exitCode: number;
  operationId: string;
  status: string;
}

const ABORT_MESSAGE = "Update transaction cancelled";
const RESTART_UNAVAILABLE_MESSAGE =
  "pi-kit-engine.service is not active; start it with pi-kit service install or run pi-kit restart from an external terminal";

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted === true) {
      rejectPromise(new Error(ABORT_MESSAGE));
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolvePromise();
    }, ms);
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      cleanup();
      rejectPromise(new Error(ABORT_MESSAGE));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function stepFailureCode(step: UpdateStepName, error: unknown): string {
  if (error instanceof AppError) return error.code;
  if (step === "refresh-links") return "update_refresh_failed";
  if (step === "compose-up") return "compose_start_failed";
  if (step === "restart-engine") return "systemd_restart_failed";
  return "update_verify_failed";
}

function formatDuration(elapsedMs: number): string {
  const seconds = Math.max(0, elapsedMs) / 1000;
  return `${seconds.toFixed(1)}s`;
}

export class UpdateTransaction {
  readonly #store: UpdateStore;
  readonly #host: UpdateTransactionHost;
  readonly #probe: UpdateReadinessProbe;
  readonly #selfIdentity: () => UpdateRunnerIdentity;
  readonly #now: () => Date;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #log: (record: Record<string, unknown>) => void;
  readonly #verifyTimeoutMs: number;
  readonly #verifyIntervalMs: number;
  readonly #webProbeIntervalMs: number;

  public constructor(options: UpdateTransactionOptions) {
    this.#store = options.store;
    this.#host = options.host;
    this.#probe = options.probe;
    this.#selfIdentity = options.selfIdentity;
    this.#now = options.now ?? (() => new Date());
    this.#sleep = options.sleep ?? abortableSleep;
    this.#log = options.log ?? ((record) => {
      console.error(JSON.stringify(record));
    });
    this.#verifyTimeoutMs = options.verifyTimeoutMs ?? UPDATE_VERIFY_TIMEOUT_MS;
    this.#verifyIntervalMs = options.verifyIntervalMs ?? UPDATE_VERIFY_INTERVAL_MS;
    this.#webProbeIntervalMs = options.webProbeIntervalMs ?? UPDATE_WEB_SERVICE_PROBE_INTERVAL_MS;
  }

  public async run(
    operationId: string,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<UpdateTransactionResult> {
    const operation = this.#store.findById(operationId);
    if (operation === null) {
      throw new AppError("update_operation_not_found", "Update operation not found", 404);
    }
    if ((TERMINAL_UPDATE_STATUSES as readonly string[]).includes(operation.status)) {
      return { exitCode: 0, operationId, status: operation.status };
    }
    if (operation.status === "running") {
      throw new AppError(
        "update_operation_running",
        `Update operation ${operationId} is already running`,
        409,
      );
    }
    if (signal.aborted) {
      return this.#cancel(operationId, null);
    }
    const startedAt = this.#now().toISOString();
    if (!this.#store.markRunning(operationId, this.#selfIdentity(), startedAt)) {
      throw new AppError(
        "update_operation_running",
        `Update operation ${operationId} is already running`,
        409,
      );
    }

    for (const step of UPDATE_STEPS) {
      if (signal.aborted) return this.#cancel(operationId, null);
      this.#store.setCurrentStep(operationId, step);
      const stepStartedAt = this.#now();
      this.#store.startStep(operationId, step, stepStartedAt.toISOString());
      try {
        const summary = await this.#executeStep(step, signal, operation.tunnel);
        if (signal.aborted) return this.#cancel(operationId, step);
        const stepFinishedAt = this.#now();
        const duration = formatDuration(stepFinishedAt.getTime() - stepStartedAt.getTime());
        this.#store.finishStep(operationId, step, {
          status: "succeeded",
          finishedAt: stepFinishedAt.toISOString(),
          exitCode: 0,
          summary: boundDiagnostic(`${summary} (${duration})`, MAX_UPDATE_STEP_SUMMARY_CHARS),
        });
      } catch (error) {
        if (signal.aborted) return this.#cancel(operationId, step);
        const finishedAt = this.#now().toISOString();
        const errorCode = stepFailureCode(step, error);
        const message = boundDiagnostic(errorMessage(error), MAX_UPDATE_ERROR_CHARS);
        this.#store.finishStep(operationId, step, {
          status: "failed",
          finishedAt,
          exitCode: 1,
          summary: message,
        });
        this.#store.skipPendingSteps(operationId, finishedAt, `Skipped after ${step} failed`);
        this.#store.finishOperation(operationId, {
          status: "failed",
          errorCode,
          errorMessage: message,
          finishedAt,
        });
        this.#log({
          level: "error",
          event: "update_failed",
          operationId,
          step,
          code: errorCode,
          message,
        });
        return { exitCode: 1, operationId, status: "failed" };
      }
    }

    const finishedAt = this.#now().toISOString();
    this.#store.finishOperation(operationId, {
      status: "succeeded",
      errorCode: null,
      errorMessage: null,
      finishedAt,
    });
    return { exitCode: 0, operationId, status: "succeeded" };
  }

  async #executeStep(step: UpdateStepName, signal: AbortSignal, tunnel: boolean): Promise<string> {
    if (step === "refresh-links") {
      await this.#host.refreshLinks(signal);
      return "Refreshed links, launcher, and shared instructions";
    }
    if (step === "compose-up") {
      await this.#host.composeUp(tunnel, signal);
      return "Compose services started";
    }
    if (step === "restart-engine") {
      // Preflight refuses inactive units before dispatch, but the unit can become inactive
      // mid-flight (for example an operator stops it during compose-up). Fail loudly with
      // systemd_restart_failed instead of skipping so a partial update is never reported as
      // success.
      if (!(await this.#host.engineUnitActive())) {
        throw new AppError("systemd_restart_failed", RESTART_UNAVAILABLE_MESSAGE, 500);
      }
      await this.#host.restartEngine(signal);
      return "Engine restarted";
    }
    await this.#verify(signal);
    return "Engine and web readiness verified";
  }

  async #verify(signal: AbortSignal): Promise<void> {
    const deadlineMs = this.#now().getTime() + this.#verifyTimeoutMs;
    let webRunning: boolean | null = null;
    let webProbeAtMs = Number.NEGATIVE_INFINITY;
    while (true) {
      if (signal.aborted) throw new Error(ABORT_MESSAGE);
      const nowMs = this.#now().getTime();
      if (webRunning === null || nowMs - webProbeAtMs >= this.#webProbeIntervalMs) {
        webRunning = await this.#safe(async () => this.#probe.webServiceRunning());
        webProbeAtMs = nowMs;
      }
      const unitActive = await this.#safe(async () => this.#host.engineUnitActive());
      const engineHealthy = unitActive && await this.#safe(async () => this.#probe.engineHealthy());
      const webHealthy = !webRunning || await this.#safe(async () => this.#probe.webHealthy());
      if (signal.aborted) throw new Error(ABORT_MESSAGE);
      if (engineHealthy && webHealthy) return;
      const afterMs = this.#now().getTime();
      if (afterMs >= deadlineMs) {
        throw new AppError(
          "update_verify_failed",
          `Update verification timed out after ${this.#verifyTimeoutMs}ms: engine unit/responsiveness and web health checks did not all pass`,
          500,
        );
      }
      await this.#sleep(Math.min(this.#verifyIntervalMs, Math.max(1, deadlineMs - afterMs)), signal);
    }
  }

  async #safe(check: () => Promise<boolean>): Promise<boolean> {
    try {
      return await check();
    } catch {
      return false;
    }
  }

  #cancel(operationId: string, activeStep: UpdateStepName | null): UpdateTransactionResult {
    const finishedAt = this.#now().toISOString();
    if (activeStep !== null) {
      this.#store.finishStep(operationId, activeStep, {
        status: "cancelled",
        finishedAt,
        exitCode: null,
        summary: "Cancelled by SIGTERM/SIGINT",
      });
    }
    this.#store.skipPendingSteps(operationId, finishedAt, "Skipped: update cancelled");
    this.#store.finishOperation(operationId, {
      status: "cancelled",
      errorCode: "update_cancelled",
      errorMessage: "Cancelled by SIGTERM/SIGINT",
      finishedAt,
    });
    this.#log({
      level: "warning",
      event: "update_cancelled",
      operationId,
      step: activeStep,
    });
    return { exitCode: 143, operationId, status: "cancelled" };
  }
}
