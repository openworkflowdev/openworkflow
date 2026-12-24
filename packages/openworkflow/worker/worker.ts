import type { Backend } from "../core/backend.js";
import { type BackoffPolicy, computeBackoffDelayMs } from "../core/backoff.js";
import { parseDuration } from "../core/duration.js";
import { type Logger, consoleLogger } from "../core/logger.js";
import {
  prepareWorkflowSchedule,
  type WorkflowScheduleDefinition,
} from "../core/schedule.js";
import type { RetryPolicy, Workflow } from "../core/workflow-definition.js";
import { DEFAULT_WORKFLOW_RETRY_POLICY } from "../core/workflow-definition.js";
import { WorkflowRegistry } from "../core/workflow-registry.js";
import type { WorkflowRun } from "../core/workflow-run.js";
import { bindActiveTraceContext, withoutActiveSpan } from "../telemetry.js";
import { executeWorkflow } from "./execution.js";
import { randomUUID } from "node:crypto";
import * as nodeCrypto from "node:crypto";

const DEFAULT_LEASE_DURATION_MS = 30 * 1000; // 30s
// Node runs any longer timer delay after 1ms instead
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const DEFAULT_POLL_BACKOFF_POLICY: BackoffPolicy = {
  initialInterval: "100ms",
  backoffCoefficient: 2,
  maximumInterval: "1s",
} as const;
const DEFAULT_POLL_JITTER_FACTOR_MIN = 0.5;
const DEFAULT_POLL_JITTER_FACTOR_MAX = 1;
const DEFAULT_CONCURRENCY = 1;

const MISSING_DEFINITION_RETRY_POLICY: RetryPolicy = {
  initialInterval: "5s",
  backoffCoefficient: 2,
  maximumInterval: "5m",
  maximumAttempts: 0, // unlimited – keep retrying until the right worker picks it up
};

/**
 * Configures how a Worker polls the backend, leases workflow runs, and
 * registers workflows.
 */
export interface WorkerOptions {
  backend: Backend;
  workflows: Array<Workflow<unknown, unknown, unknown>>;
  concurrency?: number | undefined;
  /**
   * How long a claimed workflow run stays leased to this worker without a
   * heartbeat. Heartbeats run at half this interval. If the worker stops
   * heartbeating (e.g. it crashes), another worker can reclaim the run once
   * the lease expires.
   * @default 30000 (30 seconds)
   */
  leaseDurationMs?: number | undefined;
  /**
   * Logger for worker errors, such as failed polls and heartbeats.
   * @default console
   */
  logger?: Logger | undefined;
}

/**
 * Runs workflows by polling the backend, dispatching runs across a concurrency
 * pool, and heartbeating/extending leases.
 */
export class Worker {
  private readonly backend: Backend;
  private readonly workerIds: Array<string>;
  private readonly leaseDurationMs: number;
  private readonly logger: Logger;
  private readonly registry = new WorkflowRegistry();
  private readonly activeExecutions = new Set<
    Pick<WorkflowExecution, "workerId">
  >();
  private running = false;
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private loopPromise: Promise<void> | null = null;
  private backoffAttempts = 0;

  constructor(options: WorkerOptions) {
    this.backend = options.backend;
    this.logger = options.logger ?? consoleLogger;

    for (const workflow of options.workflows) {
      this.registry.register(workflow);
    }

    const concurrency = Math.max(
      DEFAULT_CONCURRENCY,
      options.concurrency ?? DEFAULT_CONCURRENCY,
    );

    this.leaseDurationMs = resolveLeaseDurationMs(options.leaseDurationMs);

    // generate worker IDs for every concurrency slot
    this.workerIds = Array.from({ length: concurrency }, () => randomUUID());
  }

  /**
   * Start the worker. It will begin polling for and executing workflows.
   * @returns Promise resolved when started
   */
  start(): Promise<void> {
    if (this.stopPromise) return this.stopPromise.then(() => this.start());
    this.startPromise ??= this.startWorker();
    return this.startPromise;
  }

  private async startWorker(): Promise<void> {
    this.running = true;
    this.backoffAttempts = 0;
    try {
      const schedules = new Map<string, WorkflowScheduleDefinition>();
      for (const workflow of this.registry.getAll()) {
        for (const declaration of workflow.spec.schedules ?? []) {
          const schedule = await prepareWorkflowSchedule(
            workflow.spec,
            declaration.input,
            declaration,
          );
          schedules.set(schedule.id, schedule);
        }
      }
      for (const schedule of schedules.values()) {
        await this.backend.upsertWorkflowSchedule(schedule);
      }
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- stop() can cancel startup while declarations are being persisted.
      if (!this.running) return;
      // Background polls should not accumulate in the trace that started the worker.
      this.loopPromise = withoutActiveSpan(async () => {
        await Promise.all([this.runLoop(), this.runScheduleLoop()]);
      });
    } catch (error) {
      this.running = false;
      this.startPromise = null;
      throw error;
    }
  }

  /**
   * Stop the worker gracefully. Waits for all active workflow runs to complete
   * before returning.
   * @returns Promise resolved when stopped
   */
  stop(): Promise<void> {
    this.stopPromise ??= this.stopWorker();
    return this.stopPromise;
  }

  private async stopWorker(): Promise<void> {
    this.running = false;
    try {
      await this.startPromise;
    } finally {
      await this.loopPromise;
      while (this.activeExecutions.size > 0) await sleep(100);
      this.startPromise = null;
      this.stopPromise = null;
    }
  }

  private async runScheduleLoop(): Promise<void> {
    const batchSize = 100;
    while (this.running) {
      let hasMore = false;
      try {
        const inserted = await this.backend.enqueueScheduledRuns({
          before: new Date(),
          limit: batchSize,
        });
        hasMore = inserted === batchSize;
      } catch (error) {
        logError(this.logger, "Worker schedule tick failed:", error);
      }
      // Yield between full batches so scheduling does not monopolize the event loop.
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- stop() can change running during the awaited tick.
      if (this.running) await sleep(hasMore ? 0 : 1000);
    }
  }

  /**
   * Processes one round of work claims and execution. Exposed for testing.
   * Returns the number of workflow runs claimed.
   * @returns Number of workflow runs claimed
   */
  async tick(): Promise<number> {
    const availableSlots = this.concurrency - this.activeExecutions.size;
    if (availableSlots <= 0) return 0;

    const activeWorkerIds = new Set(
      Array.from(this.activeExecutions, (execution) => execution.workerId),
    );
    const availableWorkerIds = this.workerIds
      .filter((workerId) => !activeWorkerIds.has(workerId))
      .slice(0, availableSlots);

    // claim work for each available slot
    const claims = availableWorkerIds.map((workerId) =>
      this.claimAndProcessWorkflowRunInBackground(workerId),
    );

    const claimed = await Promise.all(claims);
    return claimed.filter((run) => run !== null).length;
  }

  /**
   * Get the configured concurrency limit.
   * @returns Concurrency limit
   */
  private get concurrency(): number {
    return this.workerIds.length;
  }

  /*
   * Main run loop that continuously ticks while the worker is running.
   * Only sleeps when no work was claimed to avoid busy-waiting.
   */
  private async runLoop(): Promise<void> {
    while (this.running) {
      try {
        const claimedCount = await this.tick();

        if (claimedCount > 0) {
          this.backoffAttempts = 0;
        } else {
          this.backoffAttempts += 1;
          await sleep(getPollBackoffDelayMs(this.backoffAttempts));
        }
      } catch (error) {
        logError(this.logger, "Worker tick failed:", error);
        this.backoffAttempts += 1;
        await sleep(getPollBackoffDelayMs(this.backoffAttempts));
      }
    }
  }

  /*
   * Claim and process a workflow run for the given worker ID. Do not await the
   * processing here to avoid blocking the caller.
   * Returns the claimed workflow run, or null if none was available.
   */
  private async claimAndProcessWorkflowRunInBackground(
    workerId: string,
  ): Promise<WorkflowRun | null> {
    // claim workflow run
    const workflowRun = await this.backend.claimWorkflowRun({
      workerId,
      leaseDurationMs: this.leaseDurationMs,
    });
    if (!workflowRun) return null;

    const workflow = this.registry.get(
      workflowRun.workflowName,
      workflowRun.version,
    );
    if (!workflow) {
      const versionStr = workflowRun.version
        ? ` (version: ${workflowRun.version})`
        : "";
      const message = `Workflow "${workflowRun.workflowName}"${versionStr} is not registered`;
      logWarn(
        this.logger,
        `${message} on this worker; workflow run ${workflowRun.id} will be retried`,
      );
      await this.backend.failWorkflowRun({
        workflowRunId: workflowRun.id,
        workerId,
        error: { message },
        retryPolicy: MISSING_DEFINITION_RETRY_POLICY,
        attempts: workflowRun.attempts,
        deadlineAt: workflowRun.deadlineAt,
      });
      return null;
    }

    // create execution and start processing *async* w/o blocking
    const execution = new WorkflowExecution({
      backend: this.backend,
      workflowRun,
      workerId,
      leaseDurationMs: this.leaseDurationMs,
      logger: this.logger,
    });
    this.activeExecutions.add(execution);

    this.processExecutionInBackground(execution, workflow)
      .catch(() => {
        // errors are already handled in processExecution
      })
      .finally(() => {
        execution.stopHeartbeat();
        this.activeExecutions.delete(execution);
      });

    return workflowRun;
  }

  /**
   * Process a workflow execution, handling heartbeats, step execution, and
   * marking success or failure.
   * @param execution - Workflow execution
   * @param workflow - Workflow to execute
   * @returns Promise resolved when processing completes
   */
  private async processExecutionInBackground(
    execution: WorkflowExecution,
    workflow: Workflow<unknown, unknown, unknown>,
  ): Promise<void> {
    try {
      await executeWorkflow({
        backend: this.backend,
        workflowRun: execution.workflowRun,
        workflowFn: workflow.fn,
        workflowVersion: execution.workflowRun.version,
        workerId: execution.workerId,
        retryPolicy: resolveRetryPolicy(workflow.spec.retryPolicy),
        onExecutionStart: () => {
          execution.startHeartbeat();
        },
      });
    } catch (error) {
      // specifically for unexpected errors in the execution wrapper itself, not
      // for business logic errors (those are handled inside executeWorkflow)
      logError(
        this.logger,
        `Critical error during workflow execution for run ${execution.workflowRun.id}:`,
        error,
      );
    }
  }
}

/**
 * Configures the options for a WorkflowExecution.
 */
interface WorkflowExecutionOptions {
  backend: Backend;
  workflowRun: WorkflowRun;
  workerId: string;
  leaseDurationMs: number;
  logger: Logger;
}

/**
 * Tracks a claimed workflow run and maintains its heartbeat lease for the
 * worker.
 */
class WorkflowExecution {
  private backend: Backend;
  workflowRun: WorkflowRun;
  workerId: string;
  private readonly leaseDurationMs: number;
  private readonly logger: Logger;
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(options: WorkflowExecutionOptions) {
    this.backend = options.backend;
    this.workflowRun = options.workflowRun;
    this.workerId = options.workerId;
    this.leaseDurationMs = options.leaseDurationMs;
    this.logger = options.logger;
  }

  /**
   * Start the heartbeat loop for this execution, heartbeating at half the lease
   * duration (capped at the maximum timer delay).
   */
  startHeartbeat(): void {
    const leaseDurationMs = this.leaseDurationMs;
    const heartbeatIntervalMs = Math.min(
      leaseDurationMs / 2,
      MAX_TIMER_DELAY_MS,
    );

    this.heartbeatTimer = setInterval(
      bindActiveTraceContext(() => {
        this.backend
          .extendWorkflowRunLease({
            workflowRunId: this.workflowRun.id,
            workerId: this.workerId,
            leaseDurationMs,
          })
          .catch((cause: unknown) => {
            logError(this.logger, "Heartbeat failed:", cause);
          });
      }),
      heartbeatIntervalMs,
    );
  }

  /**
   * Stop the heartbeat loop.
   */
  stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}

/**
 * Log an error without letting a failing logger stop the worker loop or
 * surface as an unhandled rejection.
 * @param logger - Logger to write to
 * @param args - Arguments for `logger.error`
 */
function logError(logger: Logger, ...args: Parameters<Logger["error"]>): void {
  try {
    logger.error(...args);
  } catch {
    // a failing logger must not take down the worker
  }
}

/**
 * Log a warning without letting a failing logger stop the worker loop.
 * @param logger - Logger to write to
 * @param args - Arguments for `logger.warn`
 */
function logWarn(logger: Logger, ...args: Parameters<Logger["warn"]>): void {
  try {
    logger.warn(...args);
  } catch {
    // a failing logger must not take down the worker
  }
}

/**
 * Sleep for a given duration.
 * @param ms - Milliseconds to sleep
 * @returns Promise resolved after sleeping
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Compute polling delay with exponential backoff and jitter.
 * @param backoffAttempts - Number of consecutive backoff attempts
 * @returns Delay in milliseconds
 */
function getPollBackoffDelayMs(backoffAttempts: number): number {
  const cappedBackoffMs = computeBackoffDelayMs(
    DEFAULT_POLL_BACKOFF_POLICY,
    backoffAttempts,
  );

  const jitterScale = nodeCrypto.randomInt(
    Math.round(DEFAULT_POLL_JITTER_FACTOR_MIN * 1000),
    Math.round(DEFAULT_POLL_JITTER_FACTOR_MAX * 1000) + 1,
  );

  return Math.max(1, Math.round((cappedBackoffMs * jitterScale) / 1000));
}

/**
 * Resolve the worker lease duration, falling back to the default when the
 * value is missing or not a positive finite number.
 * @param leaseDurationMs - Lease duration from worker options
 * @returns A valid lease duration in milliseconds
 */
function resolveLeaseDurationMs(leaseDurationMs: number | undefined): number {
  return leaseDurationMs !== undefined &&
    Number.isFinite(leaseDurationMs) &&
    leaseDurationMs > 0
    ? leaseDurationMs
    : DEFAULT_LEASE_DURATION_MS;
}

/**
 * Resolve a partial retry policy by merging it with the default policy.
 * @param partial - Optional partial retry policy from a workflow spec
 * @returns A fully resolved retry policy
 */
export function resolveRetryPolicy(
  partial?: Partial<RetryPolicy>,
): RetryPolicy {
  if (!partial) return DEFAULT_WORKFLOW_RETRY_POLICY;

  const merged = { ...DEFAULT_WORKFLOW_RETRY_POLICY, ...partial };
  return {
    initialInterval: resolveDuration(
      merged.initialInterval,
      DEFAULT_WORKFLOW_RETRY_POLICY.initialInterval,
    ),
    backoffCoefficient:
      Number.isFinite(merged.backoffCoefficient) &&
      merged.backoffCoefficient > 0
        ? merged.backoffCoefficient
        : DEFAULT_WORKFLOW_RETRY_POLICY.backoffCoefficient,
    maximumInterval: resolveDuration(
      merged.maximumInterval,
      DEFAULT_WORKFLOW_RETRY_POLICY.maximumInterval,
    ),
    maximumAttempts:
      Number.isInteger(merged.maximumAttempts) && merged.maximumAttempts >= 0
        ? merged.maximumAttempts
        : DEFAULT_WORKFLOW_RETRY_POLICY.maximumAttempts,
  };
}

/**
 * Return a duration string when it parses to a positive value, otherwise fallback.
 * @param value - Duration string to validate
 * @param fallback - Default duration string to use when invalid
 * @returns Valid duration string
 */
function resolveDuration(
  value: RetryPolicy["initialInterval"],
  fallback: RetryPolicy["initialInterval"],
): RetryPolicy["initialInterval"] {
  const parsed = parseDuration(value);
  return parsed.ok && parsed.value > 0 ? value : fallback;
}
