import type { Backend, ListStepAttemptsParams } from "../core/backend.js";
import type { DurationString } from "../core/duration.js";
import {
  deserializeError,
  serializeError,
  type SerializedError,
} from "../core/error.js";
import type { JsonValue } from "../core/json.js";
import { getRerunStepIndices } from "../core/rerun.js";
import type { StandardSchemaV1 } from "../core/standard-schema.js";
import type {
  StepAttempt,
  StepAttemptContext,
  StepKind,
} from "../core/step-attempt.js";
import {
  normalizeStepOutput,
  calculateDateFromDuration,
  createSleepContext,
  createWorkflowContext,
  createSignalWaitContext,
} from "../core/step-attempt.js";
import {
  computeFailedWorkflowRunUpdate,
  DEFAULT_WORKFLOW_RETRY_POLICY,
  type RetryPolicy,
  type WorkflowSpec,
} from "../core/workflow-definition.js";
import type {
  StepRunWorkflowOptions,
  StepApi,
  StepFunction,
  StepFunctionConfig,
  StepWaitTimeout,
  WorkflowFunction,
} from "../core/workflow-function.js";
import {
  isTerminalStatus,
  validateInput,
  type WorkflowRun,
} from "../core/workflow-run.js";
import {
  ATTRIBUTE_NAMES,
  getOtelApi,
  getSpanKind,
  setAttribute,
  setAttributes,
  workflowRunAttributes,
  captureTraceContext,
  EXECUTION_OUTCOMES,
  extractTraceContext,
  SPAN_NAMES,
  stepAttemptAttributes,
  recordError,
  traceOperation,
} from "../telemetry.js";
import {
  defaultWaitTimeoutAt,
  getContextTimeoutAt,
  type RunningWait,
  StepHistory,
  StepLimitExceededError,
  WORKFLOW_STEP_LIMIT,
} from "./step-history.js";
import type { Span } from "@opentelemetry/api";
import { isDate } from "node:util/types";

export {
  WORKFLOW_STEP_LIMIT,
  STEP_LIMIT_EXCEEDED_ERROR_CODE,
  createStepExecutionStateFromAttempts,
} from "./step-history.js";

/**
 * Signal thrown when a workflow needs to sleep. Contains the time when the
 * workflow should resume. Not an actual error, but we use it for control flow.
 */
class SleepSignalError extends Error {
  readonly resumeAt: Date;
  readonly attempt: Readonly<StepAttempt>;

  constructor({ resumeAt, attempt }: Readonly<RunningWait>) {
    super("SleepSignalError");
    this.name = "SleepSignalError";
    this.resumeAt = resumeAt;
    this.attempt = attempt;
  }
}

/**
 * Raised when a parallel branch continues after the parent execution has been
 * parked or otherwise finalized for this replay pass.
 */
class StaleExecutionBranchError extends Error {
  constructor() {
    super("Workflow execution branch is no longer active");
    this.name = "StaleExecutionBranchError";
  }
}

/**
 * Lightweight in-memory fence used to stop stale parallel branches from
 * writing new step attempts after execution is parked/finalized.
 */
class ExecutionFence {
  private active = true;

  deactivate(): void {
    this.active = false;
  }

  isActive(): boolean {
    return this.active;
  }

  assertActive(): void {
    if (!this.active) {
      throw new StaleExecutionBranchError();
    }
  }
}

interface ExecutionFenceController {
  deactivate(): void;
  isActive(): boolean;
  assertActive(): void;
}

/**
 * Error wrapper used to pass step failure metadata to executeWorkflow.
 */
class StepError extends Error {
  readonly stepName: string;
  readonly stepFailedAttempts: number;
  readonly retryPolicy: RetryPolicy;
  readonly originalError: unknown;

  constructor(
    options: Readonly<{
      stepName: string;
      stepFailedAttempts: number;
      retryPolicy: RetryPolicy;
      error: unknown;
    }>,
  ) {
    const serialized = serializeError(options.error);
    super(serialized.message, { cause: options.error });
    this.name = "StepError";
    this.stepName = options.stepName;
    this.stepFailedAttempts = options.stepFailedAttempts;
    this.retryPolicy = options.retryPolicy;
    this.originalError = options.error;
  }
}

/** Default retry policy for step failures. */
const DEFAULT_STEP_RETRY_POLICY: RetryPolicy = {
  initialInterval: "1s",
  backoffCoefficient: 2,
  maximumInterval: "100s",
  maximumAttempts: 10,
};

/**
 * No-retry policy for terminal/non-retryable steps (child-workflow results,
 * signal sends, signal waits). The caller or child workflow is responsible
 * for handling retries.
 */
const TERMINAL_STEP_RETRY_POLICY: RetryPolicy = {
  ...DEFAULT_STEP_RETRY_POLICY,
  maximumAttempts: 1,
};

/**
 * Convert a step-limit error to a persisted serialized error payload.
 * @param error - Step-limit error
 * @returns Serialized error payload with limit metadata
 */
function serializeStepLimitExceededError(
  error: Readonly<StepLimitExceededError>,
): Pick<
  StepLimitExceededError,
  "name" | "message" | "code" | "limit" | "stepCount"
> {
  return {
    name: error.name,
    message: error.message,
    code: error.code,
    limit: error.limit,
    stepCount: error.stepCount,
  };
}

function hasErrorMessage(value: JsonValue): value is { message: string } {
  return (
    value !== null &&
    typeof value === "object" &&
    "message" in value &&
    typeof value["message"] === "string"
  );
}

/**
 * Check whether a persisted step error matches the workflow run error that
 * triggered the current retry pass. Field-wise comparison avoids JSON key
 * ordering differences between storage backends.
 * @param stepError - Persisted error from a failed step attempt
 * @param runError - Error stored on the workflow run
 * @returns True when both payloads describe the same failure
 */
function serializedErrorsMatch(
  stepError: JsonValue | null,
  runError: Readonly<SerializedError> | null,
): boolean {
  if (
    stepError === null ||
    runError === null ||
    typeof stepError !== "object" ||
    Array.isArray(stepError)
  ) {
    return false;
  }
  return (
    stepError["message"] === runError.message &&
    stepError["name"] === runError.name &&
    stepError["stack"] === runError.stack
  );
}

/**
 * Resolve a partial step retry policy by merging it with step defaults.
 * @param partial - Optional partial retry policy
 * @returns Fully resolved step retry policy
 */
function resolveStepRetryPolicy(partial?: Partial<RetryPolicy>): RetryPolicy {
  if (!partial) return DEFAULT_STEP_RETRY_POLICY;
  return { ...DEFAULT_STEP_RETRY_POLICY, ...partial };
}

/**
 * Resolve wait timeout input to an absolute deadline.
 * @param timeout - Relative/absolute timeout input
 * @returns Absolute timeout deadline
 * @throws {Error} When timeout is invalid
 */
function resolveWaitTimeoutAt(
  timeout: number | string | Date | undefined,
): Date {
  if (timeout === undefined) {
    return defaultWaitTimeoutAt();
  }

  if (isDate(timeout)) {
    return timeout;
  }

  if (typeof timeout === "number") {
    if (!Number.isFinite(timeout) || timeout < 0) {
      throw new Error("Timeout must be a non-negative number");
    }
    return new Date(Date.now() + timeout);
  }

  // safety: the duration parser validates this string and returns an error for malformed durations.
  const result = calculateDateFromDuration(timeout as DurationString);
  if (!result.ok) {
    throw result.error;
  }
  return result.value;
}

/**
 * Determine whether the workflow timeout has elapsed before the child completed.
 * @param attempt - Running workflow step attempt
 * @param childRun - Linked child workflow run
 * @returns True when timeout elapsed before child terminal completion
 */
function hasWorkflowTimedOut(
  attempt: Readonly<StepAttempt>,
  childRun: Readonly<WorkflowRun>,
): boolean {
  const timeoutAt = getContextTimeoutAt(attempt);
  if (!timeoutAt) return false;

  const timeoutMs = timeoutAt.getTime();
  if (!Number.isFinite(timeoutMs)) return false;
  if (Date.now() < timeoutMs) return false;

  if (isTerminalStatus(childRun.status) && childRun.finishedAt) {
    return childRun.finishedAt.getTime() > timeoutMs;
  }

  return true;
}

/**
 * Complete running sleep step attempts whose resume timestamp has elapsed.
 * Malformed historical resume timestamps are treated as elapsed for backward
 * compatibility.
 * @param options - Sleep pre-pass options
 * @returns Whether any running sleep remains pending after completion pass
 */
async function completeElapsedRunningSleepAttempts(
  options: Readonly<{
    backend: Backend;
    workflowRunId: string;
    workerId: string;
    history: StepHistory;
  }>,
): Promise<boolean> {
  let hasPendingRunningSleep = false;

  // Snapshot running attempts since we mutate history during iteration.
  const running = [...options.history.runningAttempts()];

  for (const attempt of running) {
    if (attempt.kind !== "sleep" || attempt.context?.kind !== "sleep") {
      continue;
    }

    const resumeAt = new Date(attempt.context.resumeAt);
    const resumeAtMs = resumeAt.getTime();
    if (Number.isFinite(resumeAtMs) && Date.now() < resumeAtMs) {
      hasPendingRunningSleep = true;
      continue;
    }

    const completed = await options.backend.completeStepAttempt({
      workflowRunId: options.workflowRunId,
      stepAttemptId: attempt.id,
      workerId: options.workerId,
      output: null,
    });

    options.history.recordCompletion(completed);
  }

  return hasPendingRunningSleep;
}

/**
 * Load all step attempts for a workflow run.
 * @param backend - Backend instance
 * @param workflowRunId - Workflow run id
 * @returns All step attempts for the workflow run
 * @throws {StepLimitExceededError} When step-attempt count exceeds the limit
 */
async function listAllStepAttemptsForWorkflowRun(
  backend: Readonly<Backend>,
  workflowRunId: string,
): Promise<Array<StepAttempt>> {
  const attempts: Array<StepAttempt> = [];
  let cursor: string | undefined;
  do {
    const params: ListStepAttemptsParams = {
      workflowRunId,
      limit: WORKFLOW_STEP_LIMIT,
    };
    if (cursor) params.after = cursor;
    const response = await backend.listStepAttempts(params);
    attempts.push(...response.data);
    if (attempts.length > WORKFLOW_STEP_LIMIT) {
      throw new StepLimitExceededError(WORKFLOW_STEP_LIMIT, attempts.length);
    }
    cursor = response.pagination.next ?? undefined;
  } while (cursor);

  return attempts;
}

/**
 * Build deterministic idempotency key for child workflow invocation.
 * @param attempt - Parent workflow step attempt
 * @returns Stable idempotency key
 */
function buildWorkflowIdempotencyKey(attempt: Readonly<StepAttempt>): string {
  return `__workflow:${attempt.namespaceId}:${attempt.id}`;
}

/**
 * Build deterministic idempotency key for signal send invocation.
 * @param workflowRunId - Workflow run id
 * @param stepName - Step name
 * @returns Stable idempotency key
 */
function buildSignalIdempotencyKey(
  workflowRunId: string,
  stepName: string,
): string {
  return `__signal:${workflowRunId}:${stepName}`;
}

/**
 * Configures the options for a StepExecutor.
 */
export interface StepExecutorOptions {
  backend: Backend;
  workflowRunId: string;
  workflowName: string;
  workerId: string;
  history: StepHistory;
  executionFence: ExecutionFenceController;
  lastRunError: SerializedError | null;
}

interface RunWorkflowStepRequest<
  Input = unknown,
  Output = unknown,
  RunInput = Input,
> {
  workflowSpec: WorkflowSpec<Input, Output, RunInput>;
  input: RunInput | undefined;
  timeout: number | string | Date | undefined;
}

/**
 * Replays prior step attempts and persists new ones while memoizing
 * deterministic step outputs.
 */
class StepExecutor implements StepApi {
  private readonly backend: Backend;
  private readonly workflowRunId: string;
  private readonly workflowName: string;
  private readonly workerId: string;
  private readonly history: StepHistory;
  private readonly executionFence: ExecutionFenceController;
  private readonly lastRunError: SerializedError | null;

  constructor(options: Readonly<StepExecutorOptions>) {
    this.backend = options.backend;
    this.workflowRunId = options.workflowRunId;
    this.workflowName = options.workflowName;
    this.workerId = options.workerId;
    this.history = options.history;
    this.executionFence = options.executionFence;
    this.lastRunError = options.lastRunError;
  }

  private assertExecutionActive(): void {
    this.executionFence.assertActive();
  }

  /**
   * Persist a new step attempt after asserting the execution fence and step
   * budget, and record it on the history.
   * @param stepName - Resolved step name
   * @param kind - Step kind
   * @param context - Step attempt context, or null when not applicable
   * @returns The newly created step attempt
   */
  private async createNewStepAttempt(
    stepName: string,
    kind: StepKind,
    context: StepAttemptContext | null,
  ): Promise<StepAttempt> {
    this.assertExecutionActive();
    this.history.ensureCanRecordNewAttempt();
    const attempt = await this.backend.createStepAttempt({
      workflowRunId: this.workflowRunId,
      workerId: this.workerId,
      stepName,
      stepIndex: this.history.stepIndex(stepName),
      kind,
      config: {},
      context,
    });
    this.history.recordNewAttempt(attempt);
    return attempt;
  }

  /**
   * Persist completion for a step attempt and record it on the history.
   * @param attempt - Step attempt to complete
   * @param output - Step output payload (or null)
   * @returns The completed step attempt
   */
  private async completeStepAttemptAndRecord(
    attempt: Readonly<StepAttempt>,
    output: JsonValue | null,
  ): Promise<StepAttempt> {
    this.assertExecutionActive();
    const completed = await this.backend.completeStepAttempt({
      workflowRunId: this.workflowRunId,
      stepAttemptId: attempt.id,
      workerId: this.workerId,
      output,
    });
    this.history.recordCompletion(completed);
    return completed;
  }

  // ---- step.run -----------------------------------------------------------

  async run<Output>(
    config: Readonly<StepFunctionConfig>,
    fn: StepFunction<Output>,
  ): Promise<Output> {
    const { name: baseStepName, retryPolicy: retryPolicyOverride } = config;
    const stepName = this.history.resolveStepName(baseStepName);

    const existingAttempt = this.history.findCached(stepName);
    if (existingAttempt) {
      // safety: this output belongs to the current typed workflow or step; output types must stay compatible across replays.
      return existingAttempt.output as Output;
    }

    // A failed attempt followed by later steps was already surfaced to the
    // workflow and handled (for example, caught for fallback logic). Re-throw
    // it on replay instead of executing the step again, unless this pass is
    // specifically retrying that failure.
    const failedAttempt = this.history.findFailedAttempt(stepName);
    if (
      failedAttempt &&
      this.history.hasAttemptAfter(failedAttempt) &&
      !serializedErrorsMatch(failedAttempt.error, this.lastRunError)
    ) {
      const serializedFailedError = failedAttempt.error;
      const failedError = hasErrorMessage(serializedFailedError)
        ? deserializeError(serializedFailedError)
        : new Error(`Step "${stepName}" previously failed`);
      throw new StepError({
        stepName,
        stepFailedAttempts: this.history.failedAttemptCount(stepName),
        retryPolicy: resolveStepRetryPolicy(retryPolicyOverride),
        error: failedError,
      });
    }

    const attempt = await this.createNewStepAttempt(stepName, "function", null);

    try {
      const result = await traceOperation(
        SPAN_NAMES.STEP_ATTEMPT_EXECUTE,
        {
          attributes: {
            ...stepAttemptAttributes(attempt),
            [ATTRIBUTE_NAMES.WORKFLOW_NAME]: this.workflowName,
          },
        },
        async () => fn(),
      );
      const savedAttempt = await this.completeStepAttemptAndRecord(
        attempt,
        normalizeStepOutput(result),
      );
      // safety: this output belongs to the current typed workflow or step; output types must stay compatible across replays.
      return savedAttempt.output as Output;
    } catch (error) {
      return this.failStepWithError(
        stepName,
        attempt.id,
        error,
        resolveStepRetryPolicy(retryPolicyOverride),
      );
    }
  }

  // ---- step.sleep ---------------------------------------------------------

  async sleep(baseStepName: string, duration: DurationString): Promise<void> {
    const stepName = this.history.resolveStepName(baseStepName);

    if (this.history.findCached(stepName)) return;

    const result = calculateDateFromDuration(duration);
    if (!result.ok) {
      throw result.error;
    }
    const resumeAt = result.value;

    const attempt = await this.createNewStepAttempt(
      stepName,
      "sleep",
      createSleepContext(resumeAt),
    );

    // Sleep attempts are not marked completed here — that happens when the
    // workflow resumes.
    throw new SleepSignalError(
      this.history.resolveEarliestRunningWait({ resumeAt, attempt }),
    );
  }

  // ---- step.runWorkflow --------------------------------------------------

  async runWorkflow<Input, Output, RunInput = Input>(
    spec: WorkflowSpec<Input, Output, RunInput>,
    input?: RunInput,
    options?: Readonly<StepRunWorkflowOptions>,
  ): Promise<Output> {
    const stepName = this.history.resolveStepName(options?.name ?? spec.name);
    const request: RunWorkflowStepRequest<Input, Output, RunInput> = {
      workflowSpec: spec,
      input,
      timeout: options?.timeout,
    };

    const existingAttempt = this.history.findCached(stepName);
    if (existingAttempt) {
      // safety: this output belongs to the current typed workflow or step; output types must stay compatible across replays.
      return existingAttempt.output as Output;
    }

    // Workflow steps are terminal once a failure is persisted. Prevents
    // replay from spawning duplicate children when Promise.all short-circuits
    // on a sibling SleepSignalError in the same pass.
    const terminallyFailedAttempt =
      this.history.findTerminallyFailedWorkflow(stepName);
    if (terminallyFailedAttempt) {
      const serializedFailedError = terminallyFailedAttempt.error;
      const failedError = hasErrorMessage(serializedFailedError)
        ? deserializeError(serializedFailedError)
        : new Error(`Workflow step "${stepName}" previously failed`);
      throw new StepError({
        stepName,
        stepFailedAttempts: this.history.failedAttemptCount(stepName),
        retryPolicy: TERMINAL_STEP_RETRY_POLICY,
        error: failedError,
      });
    }

    // Resume a running workflow attempt (replay path)
    const runningAttempt = this.history.findRunning(stepName);
    if (runningAttempt?.kind === "workflow") {
      return await this.resolveRunningWorkflow(
        stepName,
        runningAttempt,
        request,
      );
    }

    // First encounter — create the workflow step and child workflow run
    const timeoutAt = resolveWaitTimeoutAt(request.timeout);
    const attempt = await this.createNewStepAttempt(
      stepName,
      "workflow",
      createWorkflowContext(timeoutAt),
    );

    const linkedAttempt = await this.linkChildWorkflowRun(
      attempt,
      request,
    ).catch(
      async (cause: unknown) =>
        await this.failWorkflowStepUnlessStale(stepName, attempt.id, cause),
    );

    return await this.resolveRunningWorkflow(stepName, linkedAttempt, request);
  }

  /**
   * Resolve a running workflow attempt — check child status and either complete,
   * fail, or go back to sleep.
   * @param stepName - Workflow step name
   * @param runningAttempt - Previously created workflow step attempt
   * @param request - Workflow step request
   * @returns The child workflow output when available
   */
  private async resolveRunningWorkflow<Input, Output, RunInput = Input>(
    stepName: string,
    runningAttempt: Readonly<StepAttempt>,
    request: Readonly<RunWorkflowStepRequest<Input, Output, RunInput>>,
  ): Promise<Output> {
    // Ensure the workflow attempt has a linked child (may need to create one if
    // a previous attempt crashed before linking)
    const workflowAttempt =
      runningAttempt.childWorkflowRunId &&
      runningAttempt.childWorkflowRunNamespaceId
        ? runningAttempt
        : await this.linkChildWorkflowRun(runningAttempt, request);

    const failWorkflowStep = (error: Error): Promise<never> =>
      this.failStepWithError(
        stepName,
        workflowAttempt.id,
        error,
        TERMINAL_STEP_RETRY_POLICY,
      );

    const childId = workflowAttempt.childWorkflowRunId;
    if (!childId) {
      return await failWorkflowStep(
        new Error(
          `Workflow step "${stepName}" could not find linked child workflow run`,
        ),
      );
    }

    const childRun = await this.backend.getWorkflowRun({
      workflowRunId: childId,
    });
    if (!childRun) {
      return await failWorkflowStep(
        new Error(
          `Workflow step "${stepName}" could not find linked child workflow run "${childId}"`,
        ),
      );
    }

    // Check timeout before checking child result
    if (hasWorkflowTimedOut(workflowAttempt, childRun)) {
      return await failWorkflowStep(
        new Error("Timed out waiting for child workflow to complete"),
      );
    }

    // Child completed successfully — propagate result
    if (childRun.status === "completed" || childRun.status === "succeeded") {
      const completed = await this.completeStepAttemptAndRecord(
        workflowAttempt,
        childRun.output,
      );
      // safety: this output belongs to the current typed workflow or step; output types must stay compatible across replays.
      return completed.output as Output;
    }

    // Child failed — propagate its error
    if (childRun.status === "failed") {
      return await failWorkflowStep(
        childRun.error === null
          ? new Error(`Child workflow run "${childRun.id}" failed`)
          : deserializeError(childRun.error),
      );
    }

    // Child canceled — propagate as error
    if (childRun.status === "canceled") {
      return await failWorkflowStep(
        new Error(
          `Workflow step "${stepName}" failed because child workflow run "${childRun.id}" was canceled`,
        ),
      );
    }

    // Child still running — sleep until timeout
    const timeoutAt = getContextTimeoutAt(workflowAttempt);
    const resumeAt =
      timeoutAt && Number.isFinite(timeoutAt.getTime())
        ? timeoutAt
        : defaultWaitTimeoutAt(workflowAttempt.createdAt);
    throw new SleepSignalError(
      this.history.resolveEarliestRunningWait({
        resumeAt,
        attempt: workflowAttempt,
      }),
    );
  }

  /**
   * Create (or dedupe) the child workflow run and persist the linkage on the
   * parent workflow step attempt.
   * @param attempt - Parent workflow step attempt
   * @param request - Workflow step request
   * @returns Updated step attempt with child linkage
   */
  private async linkChildWorkflowRun<Input, Output, RunInput = Input>(
    attempt: Readonly<StepAttempt>,
    request: Readonly<RunWorkflowStepRequest<Input, Output, RunInput>>,
  ): Promise<StepAttempt> {
    this.assertExecutionActive();
    const validationResult = await validateInput(
      request.workflowSpec.schema,
      request.input,
    );
    if (!validationResult.success) {
      throw new Error(validationResult.error);
    }
    const parsedInput = validationResult.value;

    const childRun = await traceOperation(
      SPAN_NAMES.WORKFLOW_RUN_CREATE,
      {
        kind: await getSpanKind("PRODUCER"),
        attributes: {
          [ATTRIBUTE_NAMES.WORKFLOW_NAME]: request.workflowSpec.name,
          [ATTRIBUTE_NAMES.PARENT_WORKFLOW_RUN_ID]: this.workflowRunId,
        },
      },
      async (span) => {
        const run = await this.backend.createWorkflowRun({
          workflowName: request.workflowSpec.name,
          version: request.workflowSpec.version ?? null,
          idempotencyKey: buildWorkflowIdempotencyKey(attempt),
          config: {},
          context: captureTraceContext(),
          input: normalizeStepOutput(parsedInput),
          parentStepAttemptNamespaceId: attempt.namespaceId,
          parentStepAttemptId: attempt.id,
          availableAt: null,
          deadlineAt: null,
        });
        setAttributes(span, workflowRunAttributes(run));
        return run;
      },
    );

    this.assertExecutionActive();
    const linked = await this.backend.setStepAttemptChildWorkflowRun({
      workflowRunId: this.workflowRunId,
      stepAttemptId: attempt.id,
      workerId: this.workerId,
      childWorkflowRunNamespaceId: childRun.namespaceId,
      childWorkflowRunId: childRun.id,
    });
    this.history.replaceRunningAttempt(linked);

    return linked;
  }

  /**
   * Record a step failure and throw a StepError. Shared by `step.run`
   * failures, workflow failures, signal-send failures, and signal-wait
   * validation failures.
   * @param stepName - Step name
   * @param stepAttemptId - Step attempt id
   * @param cause - Error that caused the failure
   * @param retryPolicy - Retry policy for this failure
   */
  private async failStepWithError(
    stepName: string,
    stepAttemptId: string,
    cause: unknown,
    retryPolicy: RetryPolicy,
  ): Promise<never> {
    this.assertExecutionActive();

    let failedAttempt: StepAttempt;
    try {
      failedAttempt = await this.backend.failStepAttempt({
        workflowRunId: this.workflowRunId,
        stepAttemptId,
        workerId: this.workerId,
        error: serializeError(cause),
      });
    } catch (stepFailError) {
      this.assertExecutionActive();
      throw stepFailError;
    }

    const stepFailedAttempts = this.history.recordFailedAttempt(failedAttempt);

    throw new StepError({
      stepName,
      stepFailedAttempts,
      retryPolicy,
      error: cause,
    });
  }

  private async failWorkflowStepUnlessStale(
    stepName: string,
    stepAttemptId: string,
    cause: unknown,
  ): Promise<never> {
    if (cause instanceof StaleExecutionBranchError) {
      throw cause;
    }

    this.assertExecutionActive();

    return await this.failStepWithError(
      stepName,
      stepAttemptId,
      cause,
      TERMINAL_STEP_RETRY_POLICY,
    );
  }

  // ---- step.sendSignal ----------------------------------------------------

  async sendSignal(
    options: Readonly<{
      name?: string;
      signal: string;
      data?: JsonValue;
    }>,
  ): Promise<{ workflowRunIds: Array<string> }> {
    const stepName = this.history.resolveStepName(
      options.name ?? options.signal,
    );

    const existingAttempt = this.history.findCached(stepName);
    if (existingAttempt) {
      // safety: this signal-send step persists the backend result containing workflowRunIds.
      return existingAttempt.output as { workflowRunIds: Array<string> };
    }

    const runningAttempt = this.history.findRunning(stepName);
    if (runningAttempt?.kind === "signal-send") {
      return await this.resolveSignalSend(stepName, runningAttempt, options);
    }

    const attempt = await this.createNewStepAttempt(
      stepName,
      "signal-send",
      null,
    );

    return await this.resolveSignalSend(stepName, attempt, options);
  }

  private async resolveSignalSend(
    stepName: string,
    attempt: Readonly<StepAttempt>,
    options: Readonly<{ signal: string; data?: JsonValue }>,
  ): Promise<{ workflowRunIds: Array<string> }> {
    try {
      const result = await traceOperation(
        SPAN_NAMES.SIGNAL_SEND,
        {
          kind: await getSpanKind("PRODUCER"),
          attributes: {
            ...stepAttemptAttributes(attempt),
            [ATTRIBUTE_NAMES.SIGNAL_NAME]: options.signal,
          },
        },
        async (span) => {
          const sent = await this.backend.sendSignal({
            signal: options.signal,
            data: options.data ?? null,
            idempotencyKey: buildSignalIdempotencyKey(
              this.workflowRunId,
              stepName,
            ),
          });
          setAttribute(
            span,
            ATTRIBUTE_NAMES.SIGNAL_RECIPIENT_COUNT,
            sent.workflowRunIds.length,
          );
          return sent;
        },
      );

      const completed = await this.completeStepAttemptAndRecord(attempt, {
        ...result,
      });
      // safety: this signal-send step persists the backend result containing workflowRunIds.
      return completed.output as { workflowRunIds: Array<string> };
    } catch (error) {
      return await this.failStepWithError(
        stepName,
        attempt.id,
        error,
        TERMINAL_STEP_RETRY_POLICY,
      );
    }
  }

  // ---- step.waitForSignal ------------------------------------------------

  async waitForSignal<Output>(
    options: Readonly<{
      name?: string;
      signal: string;
      timeout?: StepWaitTimeout;
      schema?: StandardSchemaV1<unknown, Output>;
    }>,
  ): Promise<{ data: Output } | null> {
    const stepName = this.history.resolveStepName(
      options.name ?? options.signal,
    );

    const existingAttempt = this.history.findCached(stepName);
    if (existingAttempt) {
      // safety: signal-wait steps persist either null or the data accepted by this wait operation.
      return existingAttempt.output as { data: Output } | null;
    }

    const runningAttempt = this.history.findRunning(stepName);
    if (runningAttempt?.kind === "signal-wait") {
      return await this.resolveSignalWait<Output>(
        stepName,
        runningAttempt,
        options,
      );
    }

    const conflict = this.history.findConflictingSignalWait(
      options.signal,
      stepName,
    );
    if (conflict) {
      throw new Error(
        `Signal "${options.signal}" is already being waited on by step "${conflict.stepName}"`,
      );
    }

    const timeoutAt = resolveWaitTimeoutAt(options.timeout);
    const attempt = await this.createNewStepAttempt(
      stepName,
      "signal-wait",
      createSignalWaitContext(options.signal, timeoutAt),
    );

    return await this.resolveSignalWait<Output>(stepName, attempt, options);
  }

  private async resolveSignalWait<Output>(
    stepName: string,
    attempt: Readonly<StepAttempt>,
    options: Readonly<{
      schema?: StandardSchemaV1<unknown, Output>;
    }>,
  ): Promise<{ data: Output } | null> {
    const signalData = await this.backend.getSignalDelivery({
      stepAttemptId: attempt.id,
    });

    if (signalData !== undefined) {
      let outputValue: unknown = signalData;

      if (options.schema) {
        const validationResult = await validateInput(
          options.schema,
          signalData,
        );
        if (!validationResult.success) {
          return await this.failStepWithError(
            stepName,
            attempt.id,
            new Error(
              `Signal schema validation failed: ${validationResult.error}`,
            ),
            TERMINAL_STEP_RETRY_POLICY,
          );
        }
        outputValue = validationResult.value;
      }

      return await this.completeSignalWaitStep<Output>(attempt, {
        // safety: this output belongs to the current typed workflow or step; output types must stay compatible across replays.
        data: normalizeStepOutput(outputValue) as Output,
      });
    }

    const timeoutAt =
      getContextTimeoutAt(attempt) ?? defaultWaitTimeoutAt(attempt.createdAt);
    if (Date.now() >= timeoutAt.getTime()) {
      return await this.completeSignalWaitStep<Output>(attempt, null);
    }

    throw new SleepSignalError(
      this.history.resolveEarliestRunningWait({ resumeAt: timeoutAt, attempt }),
    );
  }

  /**
   * Complete a signal-wait step attempt and update internal maps.
   * @param attempt - Step attempt being completed
   * @param output - Envelope with data, or null for timeout
   * @returns The completed step output
   */
  private async completeSignalWaitStep<Output>(
    attempt: Readonly<StepAttempt>,
    output: { data: Output } | null,
  ): Promise<{ data: Output } | null> {
    // safety: workflow and step outputs must be JSON-compatible; persistence serializes them and maps undefined to null.
    const completed = await this.completeStepAttemptAndRecord(
      attempt,
      output as JsonValue | null,
    );
    // safety: signal-wait steps persist either null or the data accepted by this wait operation.
    return completed.output as { data: Output } | null;
  }
}

/**
 * Execute a workflow-run transition and swallow expected stale-write races when
 * this worker no longer owns an actively running execution.
 * @param options - Transition execution options
 */
async function executeWorkflowRunTransition(
  options: Readonly<{
    backend: Backend;
    workflowRunId: string;
    workerId: string;
    transition: () => Promise<WorkflowRun>;
  }>,
): Promise<void> {
  try {
    await options.transition();
  } catch (error) {
    let currentRun: WorkflowRun | null;

    try {
      currentRun = await options.backend.getWorkflowRun({
        workflowRunId: options.workflowRunId,
      });
    } catch {
      throw error;
    }

    if (
      currentRun &&
      (currentRun.status !== "running" ||
        currentRun.workerId !== options.workerId)
    ) {
      return;
    }

    throw error;
  }
}

/**
 * Parameters for the workflow execution use case.
 */
export interface ExecuteWorkflowParams {
  backend: Backend;
  workflowRun: WorkflowRun;
  workflowFn: WorkflowFunction<unknown, unknown>;
  workflowVersion: string | null;
  workerId: string;
  retryPolicy: RetryPolicy;
  onExecutionStart?: () => void;
}

/**
 * Execute a workflow run. This is the core application use case that handles:
 * - Loading step history
 * - Handling paused (sleep/runWorkflow wait) steps
 * - Creating the step executor
 * - Executing the workflow function
 * - Completing, failing, or parking the workflow run based on the outcome
 * @param params - The execution parameters
 * @returns Resolves when this execution is complete
 */
export async function executeWorkflow(
  params: Readonly<ExecuteWorkflowParams>,
): Promise<void> {
  const { workflowRun } = params;
  const otel = await getOtelApi();
  const origin = extractTraceContext(workflowRun.context);
  const originSpan = origin && otel?.trace.getSpanContext(origin);

  return traceOperation(
    SPAN_NAMES.WORKFLOW_RUN_EXECUTE,
    {
      kind: otel?.SpanKind.CONSUMER,
      attributes: {
        ...workflowRunAttributes(workflowRun),
        [ATTRIBUTE_NAMES.EXECUTION_ATTEMPT]: workflowRun.attempts,
      },
      links:
        originSpan && otel?.isSpanContextValid(originSpan)
          ? [{ context: originSpan }]
          : [],
    },
    (span) => executeWorkflowAttempt(params, span),

    // make each execution start its own trace, but keep propagated baggage
    origin && otel?.trace.deleteSpan(origin),
  );
}

/**
 * Process one claimed execution and report its outcome on the active span.
 * @param params - Execution parameters
 * @param span - Execution span
 */
async function executeWorkflowAttempt(
  params: Readonly<ExecuteWorkflowParams>,
  span: Span | undefined,
): Promise<void> {
  const { backend, workflowRun, workflowFn, workflowVersion, workerId } =
    params;
  const executionFence = new ExecutionFence();
  params.onExecutionStart?.();

  /**
   * Run a backend transition for this workflow run, handling stale-write races.
   * @param fn - Backend transition to execute
   * @returns Promise resolved when the transition completes
   */
  function runTransition(fn: () => Promise<WorkflowRun>): Promise<void> {
    return executeWorkflowRunTransition({
      backend,
      workflowRunId: workflowRun.id,
      workerId,
      transition: fn,
    });
  }

  /**
   * Fail the workflow run with the given error and retry policy. Shared by the
   * step-limit, step-error, and catch-all failure branches, which only differ
   * in the error payload and retry policy.
   * @param error - Serialized error payload
   * @param retryPolicy - Retry policy to evaluate
   * @returns Promise resolved when the transition completes
   */
  function failRun(
    error: SerializedError,
    retryPolicy: RetryPolicy,
  ): Promise<void> {
    return runTransition(async () => {
      const run = await backend.failWorkflowRun({
        workflowRunId: workflowRun.id,
        workerId,
        error,
        retryPolicy,
        attempts: workflowRun.attempts,
        deadlineAt: workflowRun.deadlineAt,
      });
      setAttribute(
        span,
        ATTRIBUTE_NAMES.EXECUTION_OUTCOME,
        run.status === "pending"
          ? EXECUTION_OUTCOMES.RETRYING
          : EXECUTION_OUTCOMES.FAILED,
      );
      return run;
    });
  }

  try {
    // load all pages of step history
    const attempts = await listAllStepAttemptsForWorkflowRun(
      backend,
      workflowRun.id,
    );
    const history = new StepHistory({
      attempts,
      stepIndices: getRerunStepIndices(workflowRun.context),
    });

    // Complete any elapsed sleep waits first, then park on the earliest
    // remaining running wait (sleep, signal, or child workflow).
    const hasPendingRunningSleep = await completeElapsedRunningSleepAttempts({
      backend,
      workflowRunId: workflowRun.id,
      workerId,
      history,
    });

    if (hasPendingRunningSleep) {
      const wait = history.earliestRunningWait();
      if (wait && Date.now() < wait.resumeAt.getTime()) {
        throw new SleepSignalError(wait);
      }
    }

    const executor = new StepExecutor({
      backend,
      workflowRunId: workflowRun.id,
      workflowName: workflowRun.workflowName,
      workerId,
      history,
      executionFence,
      lastRunError: workflowRun.error,
    });

    const run = Object.freeze({
      id: workflowRun.id,
      workflowName: workflowRun.workflowName,
      createdAt: workflowRun.createdAt,
      startedAt: workflowRun.startedAt,
    });

    // execute workflow
    const output = await workflowFn({
      input: workflowRun.input,
      step: executor,
      version: workflowVersion,
      run,
    });

    // mark success
    executionFence.deactivate();
    setAttribute(
      span,
      ATTRIBUTE_NAMES.EXECUTION_OUTCOME,
      EXECUTION_OUTCOMES.COMPLETED,
    );
    await runTransition(() =>
      backend.completeWorkflowRun({
        workflowRunId: workflowRun.id,
        workerId,
        // safety: workflow and step outputs must be JSON-compatible; persistence serializes them and maps undefined to null.
        output: (output ?? null) as JsonValue,
      }),
    );
  } catch (error) {
    executionFence.deactivate();

    // handle sleep signal by parking the workflow in running status
    if (error instanceof SleepSignalError) {
      setAttributes(span, stepAttemptAttributes(error.attempt));
      setAttribute(
        span,
        ATTRIBUTE_NAMES.EXECUTION_OUTCOME,
        EXECUTION_OUTCOMES.SUSPENDED,
      );
      await runTransition(() =>
        backend.sleepWorkflowRun({
          workflowRunId: workflowRun.id,
          workerId,
          availableAt: error.resumeAt,
        }),
      );
      return;
    }

    if (error instanceof StaleExecutionBranchError) {
      setAttribute(
        span,
        ATTRIBUTE_NAMES.EXECUTION_OUTCOME,
        EXECUTION_OUTCOMES.STALE,
      );
      return;
    }

    if (error instanceof StepError) {
      setAttribute(span, ATTRIBUTE_NAMES.STEP_NAME, error.stepName);
    }
    recordError(span, error instanceof StepError ? error.originalError : error);
    setAttribute(
      span,
      ATTRIBUTE_NAMES.EXECUTION_OUTCOME,
      EXECUTION_OUTCOMES.FAILED,
    );

    if (error instanceof StepLimitExceededError) {
      await failRun(
        serializeStepLimitExceededError(error),
        DEFAULT_WORKFLOW_RETRY_POLICY,
      );
      return;
    }

    // handle step error
    if (error instanceof StepError) {
      const serializedError = serializeError(error.originalError);
      const retryDecision = computeFailedWorkflowRunUpdate(
        error.retryPolicy,
        error.stepFailedAttempts,
        workflowRun.deadlineAt,
        serializedError,
        new Date(),
      );

      if (retryDecision.status === "failed") {
        await failRun(serializedError, DEFAULT_WORKFLOW_RETRY_POLICY);
        return;
      }

      /* v8 ignore start -- defensive invariant */
      if (!retryDecision.availableAt) {
        // this should not happen when retry decision isn't failed
        // throw error to avoid silently swallowing retries, which we should
        // catch in tests if anything goes wrong
        throw new Error("Step retry decision missing availableAt", {
          cause: error,
        });
      }
      /* v8 ignore stop */

      const availableAt = retryDecision.availableAt;

      setAttribute(
        span,
        ATTRIBUTE_NAMES.EXECUTION_OUTCOME,
        EXECUTION_OUTCOMES.RETRYING,
      );
      await runTransition(() =>
        backend.rescheduleWorkflowRunAfterFailedStepAttempt({
          workflowRunId: workflowRun.id,
          workerId,
          error: serializedError,
          availableAt,
        }),
      );
      return;
    }

    // mark failure
    await failRun(serializeError(error), params.retryPolicy);
  }
}
