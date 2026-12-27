import { AppError, errorMessage } from "../domain/errors.js";
import {
  CODE_UPDATE_STEPS,
  MAX_UPDATE_ERROR_CHARS,
  MAX_UPDATE_STEP_SUMMARY_CHARS,
  RESTART_STEPS,
  TERMINAL_UPDATE_STATUSES,
  UPDATE_ENGINE_STOP_POLL_INTERVAL_MS,
  UPDATE_ENGINE_STOP_TIMEOUT_MS,
  UPDATE_RUNNER_MARKER,
  UPDATE_VERIFY_INTERVAL_MS,
  UPDATE_VERIFY_TIMEOUT_MS,
  UPDATE_WEB_SERVICE_PROBE_INTERVAL_MS,
  boundDiagnostic,
  isTerminalUpdateStatus,
  type UpdateOperationRecord,
  type UpdateRunnerIdentity,
  type UpdateStepName,
} from "../domain/update.js";
import type { UpdateStore } from "./ports.js";

export interface UpdateTransactionHost {
  refreshLinks(signal: AbortSignal): void | Promise<void>;
  composeUp(tunnel: boolean, signal: AbortSignal): Promise<void>;
  engineUnitActive(): Promise<boolean>;
  restartEngine(signal: AbortSignal): Promise<void>;
  stopEngine(signal: AbortSignal): Promise<{ stopped: boolean }>;
  startEngine(signal: AbortSignal): Promise<void>;
  readRevision(signal: AbortSignal): Promise<string | null>;
  runPackageUpdate(signal: AbortSignal): Promise<void>;
  reconcileLockfile(signal: AbortSignal): Promise<string>;
  validateNewEntrypoint(): void | Promise<void>;
  activateCli(operationId: string): Promise<never> | Promise<void>;
  describeActivatedCli(operation: UpdateOperationRecord): string | Promise<string>;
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
  engineStopTimeoutMs?: number;
  engineStopPollIntervalMs?: number;
  afterEngineStopped?: () => void | Promise<void>;
}

export interface UpdateTransactionResult {
  exitCode: number;
  operationId: string;
  status: string;
}

export type UpdateActivationValidation =
  | { kind: "terminal"; result: UpdateTransactionResult }
  | { kind: "ready"; operation: UpdateOperationRecord };

const ABORT_MESSAGE = "Update transaction cancelled";
const RESTART_UNAVAILABLE_MESSAGE =
  "pi-kit-engine.service is not active; start it with pi-kit service install or run pi-kit restart from an external terminal";
const RELOAD_INDEX = CODE_UPDATE_STEPS.indexOf("reload-cli");
const UPDATE_PREP_STEPS = CODE_UPDATE_STEPS.slice(0, RELOAD_INDEX + 1);
const UPDATE_REQUIRED_PRIOR_STEPS = CODE_UPDATE_STEPS.slice(0, RELOAD_INDEX);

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
  if (step === "stop-engine") return "systemd_stop_failed";
  if (step === "package-update") return "package_update_failed";
  if (step === "reconcile-lockfile") return "package_lock_check_failed";
  if (step === "reload-cli") return "update_activate_failed";
  if (step === "refresh-links") return "update_refresh_failed";
  if (step === "compose-up") return "compose_start_failed";
  if (step === "restart-engine") return "systemd_restart_failed";
  if (step === "start-engine") return "systemd_start_failed";
  if (step === "verify") return "update_verify_failed";
  return "update_step_unknown";
}

function formatDuration(elapsedMs: number): string {
  const seconds = Math.max(0, elapsedMs) / 1000;
  return `${seconds.toFixed(1)}s`;
}

function ownerMatches(operation: UpdateOperationRecord, identity: UpdateRunnerIdentity): boolean {
  return operation.runnerPid === identity.pid
    && operation.runnerStarttime === identity.starttime
    && operation.runnerBootId === identity.bootId;
}

/**
 * Validates that an update activation may proceed in this process without mutating durable
 * state. Terminal operations are idempotent; every other invalid state rejects loudly.
 */
export function validateUpdateActivation(
  store: UpdateStore,
  operationId: string,
  selfIdentity: UpdateRunnerIdentity,
): UpdateActivationValidation {
  const operation = store.findById(operationId);
  if (operation === null) {
    throw new AppError("update_operation_not_found", "Update operation not found", 404);
  }
  if (isTerminalUpdateStatus(operation.status)) {
    return {
      kind: "terminal",
      result: { exitCode: 0, operationId, status: operation.status },
    };
  }
  if (operation.kind !== "update") {
    throw new AppError(
      "update_operation_kind_mismatch",
      `Update operation ${operationId} is a ${operation.kind} operation, not a code update`,
      409,
    );
  }
  if (operation.status !== "running") {
    throw new AppError(
      "update_operation_state_invalid",
      `Update operation ${operationId} must be running before activation (status ${operation.status})`,
      409,
    );
  }
  if (!ownerMatches(operation, selfIdentity)) {
    throw new AppError(
      "update_operation_owner_mismatch",
      `Update operation ${operationId} is owned by a different runner identity`,
      409,
    );
  }
  const steps = store.listSteps(operationId);
  for (const name of UPDATE_REQUIRED_PRIOR_STEPS) {
    const step = steps.find((candidate) => candidate.name === name);
    if (step === undefined || step.status !== "succeeded") {
      throw new AppError(
        "update_operation_state_invalid",
        `Update operation ${operationId} cannot activate before ${name} succeeded`,
        409,
      );
    }
  }
  const reload = steps.find((candidate) => candidate.name === "reload-cli");
  if (reload === undefined || reload.status !== "running") {
    throw new AppError(
      "update_operation_state_invalid",
      `Update operation ${operationId} cannot activate without reload-cli running`,
      409,
    );
  }
  return { kind: "ready", operation };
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
  readonly #engineStopTimeoutMs: number;
  readonly #engineStopPollIntervalMs: number;
  readonly #afterEngineStopped: (() => void | Promise<void>) | undefined;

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
    this.#engineStopTimeoutMs = options.engineStopTimeoutMs ?? UPDATE_ENGINE_STOP_TIMEOUT_MS;
    this.#engineStopPollIntervalMs = options.engineStopPollIntervalMs
      ?? UPDATE_ENGINE_STOP_POLL_INTERVAL_MS;
    this.#afterEngineStopped = options.afterEngineStopped;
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

    const steps = operation.kind === "update" ? UPDATE_PREP_STEPS : RESTART_STEPS;
    for (const step of steps) {
      if (signal.aborted) return this.#cancel(operationId, null);
      this.#store.setCurrentStep(operationId, step);
      const stepStartedAt = this.#now();
      this.#store.startStep(operationId, step, stepStartedAt.toISOString());
      try {
        const summary = await this.#executeStep(operationId, step, signal, operation.tunnel);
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
        return this.#failOperation(operationId, step, error);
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

  public async activate(
    operationId: string,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<UpdateTransactionResult> {
    const validation = validateUpdateActivation(this.#store, operationId, this.#selfIdentity());
    if (validation.kind === "terminal") return validation.result;
    const operation = validation.operation;
    if (signal.aborted) return this.#cancel(operationId, "reload-cli");

    const steps = this.#store.listSteps(operationId);
    const reloadStep = steps.find((step) => step.name === "reload-cli");
    if (reloadStep === undefined) {
      throw new AppError(
        "update_operation_state_invalid",
        `Update operation ${operationId} is missing reload-cli`,
        409,
      );
    }

    try {
      const described = await this.#host.describeActivatedCli(operation);
      const marker = described.includes(UPDATE_RUNNER_MARKER)
        ? described
        : `${UPDATE_RUNNER_MARKER} ${described}`;
      const finishedAt = this.#now();
      const startedMs = reloadStep.startedAt === null ? Number.NaN : Date.parse(reloadStep.startedAt);
      const duration = formatDuration(
        Number.isFinite(startedMs) ? finishedAt.getTime() - startedMs : 0,
      );
      this.#store.setCurrentStep(operationId, "reload-cli");
      this.#store.finishStep(operationId, "reload-cli", {
        status: "succeeded",
        finishedAt: finishedAt.toISOString(),
        exitCode: 0,
        summary: boundDiagnostic(`${marker} (${duration})`, MAX_UPDATE_STEP_SUMMARY_CHARS),
      });
    } catch (error) {
      if (signal.aborted) return this.#cancel(operationId, "reload-cli");
      return this.#failOperation(operationId, "reload-cli", error);
    }

    const remaining = steps.filter((step) => step.position > reloadStep.position);
    for (const step of remaining) {
      if (signal.aborted) return this.#cancel(operationId, null);
      if (!(CODE_UPDATE_STEPS as readonly string[]).includes(step.name)) {
        const startedAt = this.#now();
        this.#store.setCurrentStep(operationId, step.name as UpdateStepName);
        this.#store.startStep(operationId, step.name as UpdateStepName, startedAt.toISOString());
        return this.#failOperation(
          operationId,
          step.name as UpdateStepName,
          new AppError("update_step_unknown", `Unknown update step ${step.name}`, 500),
        );
      }
      if (step.status === "succeeded") continue;
      const stepName = step.name as UpdateStepName;
      this.#store.setCurrentStep(operationId, stepName);
      const stepStartedAt = this.#now();
      this.#store.startStep(operationId, stepName, stepStartedAt.toISOString());
      try {
        const summary = await this.#executeStep(operationId, stepName, signal, operation.tunnel);
        if (signal.aborted) return this.#cancel(operationId, stepName);
        const stepFinishedAt = this.#now();
        const duration = formatDuration(stepFinishedAt.getTime() - stepStartedAt.getTime());
        this.#store.finishStep(operationId, stepName, {
          status: "succeeded",
          finishedAt: stepFinishedAt.toISOString(),
          exitCode: 0,
          summary: boundDiagnostic(`${summary} (${duration})`, MAX_UPDATE_STEP_SUMMARY_CHARS),
        });
      } catch (error) {
        if (signal.aborted) return this.#cancel(operationId, stepName);
        return this.#failOperation(operationId, stepName, error);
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

  async #executeStep(
    operationId: string,
    step: UpdateStepName,
    signal: AbortSignal,
    tunnel: boolean,
  ): Promise<string> {
    if (step === "stop-engine") {
      const result = await this.#host.stopEngine(signal);
      const deadlineMs = this.#now().getTime() + this.#engineStopTimeoutMs;
      while (await this.#host.engineUnitActive()) {
        if (signal.aborted) throw new Error(ABORT_MESSAGE);
        const nowMs = this.#now().getTime();
        if (nowMs >= deadlineMs) {
          throw new AppError(
            "systemd_stop_failed",
            `pi-kit-engine.service did not become inactive within ${this.#engineStopTimeoutMs}ms`,
            500,
          );
        }
        await this.#sleep(
          Math.min(this.#engineStopPollIntervalMs, Math.max(1, deadlineMs - nowMs)),
          signal,
        );
      }
      await this.#afterEngineStopped?.();
      return result?.stopped === true ? "Engine stopped" : "Engine already inactive";
    }
    if (step === "package-update") {
      const previousRevision = await this.#host.readRevision(signal);
      this.#store.setRevisions(operationId, {
        previousRevision,
        currentRevision: null,
      });
      await this.#host.runPackageUpdate(signal);
      const currentRevision = await this.#host.readRevision(signal);
      this.#store.setRevisions(operationId, {
        previousRevision,
        currentRevision,
      });
      return `Package updated ${previousRevision ?? "-"} -> ${currentRevision ?? "-"}`;
    }
    if (step === "reconcile-lockfile") {
      return await this.#host.reconcileLockfile(signal);
    }
    if (step === "reload-cli") {
      await this.#host.validateNewEntrypoint();
      await this.#host.activateCli(operationId);
      throw new AppError(
        "update_activate_failed",
        "Updated CLI activation returned without replacing the process",
        500,
      );
    }
    if (step === "refresh-links") {
      await this.#host.refreshLinks(signal);
      return "Refreshed runtime config, launcher, and shared instructions";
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
    if (step === "start-engine") {
      await this.#host.startEngine(signal);
      return "Engine started";
    }
    if (step === "verify") {
      await this.#verify(signal);
      return "Engine and web readiness verified";
    }
    throw new AppError("update_step_unknown", `Unknown update step ${String(step)}`, 500);
  }

  async #verify(signal: AbortSignal): Promise<void> {
    const deadlineMs = this.#now().getTime() + this.#verifyTimeoutMs;
    let webProbe: { running: boolean; reason: string } | null = null;
    let webProbeAtMs = Number.NEGATIVE_INFINITY;
    const detail = (error: unknown): string => boundDiagnostic(errorMessage(error), 120);
    while (true) {
      if (signal.aborted) throw new Error(ABORT_MESSAGE);
      const nowMs = this.#now().getTime();
      if (webProbe === null || nowMs - webProbeAtMs >= this.#webProbeIntervalMs) {
        try {
          const running = await this.#probe.webServiceRunning();
          webProbe = {
            running,
            reason: running ? "running" : "not running or not listed",
          };
        } catch (error) {
          webProbe = { running: false, reason: `probe error: ${detail(error)}` };
        }
        webProbeAtMs = nowMs;
      }
      const webRunning = webProbe.running;

      let unitActive = false;
      let unitReason = "inactive";
      try {
        unitActive = await this.#host.engineUnitActive();
        unitReason = unitActive ? "active" : "inactive";
      } catch (error) {
        unitReason = `probe error: ${detail(error)}`;
      }

      let engineHealthy = false;
      let engineHealthReason = "not checked";
      if (unitActive) {
        try {
          engineHealthy = await this.#probe.engineHealthy();
          engineHealthReason = engineHealthy ? "healthy" : "failed";
        } catch (error) {
          engineHealthReason = `probe error: ${detail(error)}`;
        }
      }

      let webHealthy = false;
      let webHealthReason = "not checked";
      if (webRunning) {
        try {
          webHealthy = await this.#probe.webHealthy();
          webHealthReason = webHealthy ? "healthy" : "failed";
        } catch (error) {
          webHealthReason = `probe error: ${detail(error)}`;
        }
      }

      if (signal.aborted) throw new Error(ABORT_MESSAGE);
      if (unitActive && engineHealthy && webRunning && webHealthy) return;
      const afterMs = this.#now().getTime();
      if (afterMs >= deadlineMs) {
        const summary = [
          `Update verification timed out after ${this.#verifyTimeoutMs}ms`,
          `engine unit=${unitReason}`,
          `engine health=${engineHealthReason}`,
          `web service=${webProbe.reason}`,
          `web health=${webHealthReason}`,
        ].join("; ");
        throw new AppError(
          "update_verify_failed",
          boundDiagnostic(summary, MAX_UPDATE_ERROR_CHARS),
          500,
        );
      }
      await this.#sleep(Math.min(this.#verifyIntervalMs, Math.max(1, deadlineMs - afterMs)), signal);
    }
  }

  #failOperation(
    operationId: string,
    step: UpdateStepName,
    error: unknown,
  ): UpdateTransactionResult {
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
