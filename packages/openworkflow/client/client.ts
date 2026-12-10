import type {
  Backend,
  PaginatedResponse,
  PaginationOptions,
  SendSignalResult,
} from "../core/backend.js";
import type { DurationString } from "../core/duration.js";
import type { JsonValue } from "../core/json.js";
import type { Logger } from "../core/logger.js";
import {
  prepareWorkflowSchedule,
  validateWorkflowScheduleId,
  type WorkflowSchedule,
  type WorkflowScheduleOptions,
} from "../core/schedule.js";
import type { StandardSchemaV1 } from "../core/standard-schema.js";
import { calculateDateFromDuration } from "../core/step-attempt.js";
import {
  defineWorkflow,
  type Workflow,
  type WorkflowSpec,
} from "../core/workflow-definition.js";
import type { WorkflowFunction } from "../core/workflow-function.js";
import { WorkflowRegistry } from "../core/workflow-registry.js";
import type {
  SchemaInput,
  SchemaOutput,
  WorkflowRun,
} from "../core/workflow-run.js";
import { validateInput } from "../core/workflow-run.js";
import {
  ATTRIBUTE_NAMES,
  getSpanKind,
  setAttribute,
  setAttributes,
  workflowRunAttributes,
  captureTraceContext,
  linkToCreationSpan,
  SPAN_NAMES,
  traceOperation,
} from "../telemetry.js";
import { Worker, type WorkerOptions } from "../worker/worker.js";
import { rerunWorkflowRun } from "./rerun.js";
import { isDate } from "node:util/types";

const DEFAULT_RESULT_POLL_INTERVAL_MS = 1000; // 1s
const DEFAULT_RESULT_TIMEOUT_MS = 5 * 60 * 1000; // 5m

/* The data the worker function receives (after transformation). */
type WorkflowHandlerInput<TSchema, Input> = SchemaOutput<TSchema, Input>;

/* The data the client sends (before transformation) */
type WorkflowRunInput<TSchema, Input> = SchemaInput<TSchema, Input>;

/**
 * Options for the OpenWorkflow client.
 */
export interface OpenWorkflowOptions {
  backend: Backend;
  /**
   * Default logger for workers created with `newWorker()`.
   * @default console
   */
  logger?: Logger | undefined;
}

/**
 * Client used to register workflows and start runs.
 */
export class OpenWorkflow {
  readonly schedules: ScheduleManager;
  private backend: Backend;
  private logger: Logger | undefined;
  private registry = new WorkflowRegistry();

  constructor(options: OpenWorkflowOptions) {
    this.backend = options.backend;
    this.logger = options.logger;
    this.schedules = new ScheduleManager(options.backend);
  }

  /**
   * Register or replace a recurring schedule. The last declaration for its ID wins.
   * @param spec - Target workflow specification
   * @param input - Workflow input, validated and transformed once
   * @param options - Schedule declaration; omitted ID defaults to the workflow name
   * @returns Persisted schedule, preserving administrative pause state
   */
  async scheduleWorkflow<Input, Output, RunInput = Input>(
    spec: WorkflowSpec<Input, Output, RunInput>,
    input: RunInput | undefined,
    options: WorkflowScheduleOptions,
  ): Promise<WorkflowSchedule> {
    const definition = await prepareWorkflowSchedule(spec, input, options);
    return this.backend.upsertWorkflowSchedule(definition);
  }

  /**
   * Create a new Worker with this client's backend and workflows.
   * @param options - Worker options
   * @param options.concurrency - Max concurrent workflow runs
   * @param options.leaseDurationMs - Workflow run lease duration
   * @param options.logger - Logger, overriding the client's logger
   * @returns Worker instance
   */
  newWorker(
    options?: Pick<WorkerOptions, "concurrency" | "leaseDurationMs" | "logger">,
  ): Worker {
    return new Worker({
      backend: this.backend,
      workflows: this.registry.getAll(),
      concurrency: options?.concurrency,
      leaseDurationMs: options?.leaseDurationMs,
      logger: options?.logger ?? this.logger,
    });
  }

  /**
   * Provide the implementation for a declared workflow. This links the workflow
   * specification to its execution logic and registers it with this
   * OpenWorkflow instance for worker execution.
   * @param spec - Workflow spec
   * @param fn - Workflow implementation
   */
  implementWorkflow<Input, Output, RunInput = Input>(
    spec: WorkflowSpec<Input, Output, RunInput>,
    fn: WorkflowFunction<Input, Output>,
  ): void {
    const workflow: Workflow<Input, Output, RunInput> = {
      spec,
      fn,
    };

    // safety: the registry stores heterogeneous workflows; each typed registration keeps its matching spec and function together.
    this.registry.register(workflow as Workflow<unknown, unknown, unknown>);
  }

  /**
   * Run a workflow from its specification. This is the primary way to schedule
   * a workflow using only its WorkflowSpec.
   * @param spec - Workflow spec
   * @param input - Workflow input
   * @param options - Run options
   * @returns Handle for awaiting the result
   * @example
   * ```ts
   * const handle = await ow.runWorkflow(emailWorkflow.spec, { to: 'user@example.com' });
   * const result = await handle.result();
   * ```
   */
  async runWorkflow<Input, Output, RunInput = Input>(
    spec: WorkflowSpec<Input, Output, RunInput>,
    input?: RunInput,
    options?: WorkflowRunOptions,
  ): Promise<WorkflowRunHandle<Output>> {
    return traceOperation(
      SPAN_NAMES.WORKFLOW_RUN_CREATE,
      {
        kind: await getSpanKind("PRODUCER"),
        attributes: { [ATTRIBUTE_NAMES.WORKFLOW_NAME]: spec.name },
      },
      async (span) => {
        const validationResult = await validateInput(spec.schema, input);
        if (!validationResult.success) {
          throw new Error(validationResult.error);
        }
        const parsedInput = validationResult.value;
        const availableAt = resolveAvailableAt(options?.availableAt);

        const workflowRun = await this.backend.createWorkflowRun({
          workflowName: spec.name,
          version: spec.version ?? null,
          idempotencyKey: options?.idempotencyKey ?? null,
          config: {},
          context: captureTraceContext(),
          input: parsedInput ?? null,
          parentStepAttemptNamespaceId: null,
          parentStepAttemptId: null,
          availableAt,
          deadlineAt: options?.deadlineAt ?? null,
        });

        setAttributes(span, workflowRunAttributes(workflowRun));
        return new WorkflowRunHandle<Output>({
          backend: this.backend,
          workflowRun,
          resultPollIntervalMs: DEFAULT_RESULT_POLL_INTERVAL_MS,
          resultTimeoutMs: DEFAULT_RESULT_TIMEOUT_MS,
        });
      },
    );
  }

  /**
   * Define and register a new workflow.
   * @param spec - Workflow spec
   * @param fn - Workflow implementation
   * @returns Runnable workflow
   * @example
   * ```ts
   * const workflow = ow.defineWorkflow(
   *   { name: 'my-workflow' },
   *   async ({ input, step }) => {
   *     // workflow implementation
   *   },
   * );
   * ```
   */
  defineWorkflow<
    Input,
    Output,
    TSchema extends StandardSchemaV1 | undefined = undefined,
  >(
    spec: WorkflowSpec<
      WorkflowHandlerInput<TSchema, Input>,
      Output,
      WorkflowRunInput<TSchema, Input>
    >,
    fn: WorkflowFunction<WorkflowHandlerInput<TSchema, Input>, Output>,
  ): RunnableWorkflow<
    WorkflowHandlerInput<TSchema, Input>,
    Output,
    WorkflowRunInput<TSchema, Input>
  > {
    const workflow = defineWorkflow(spec, fn);

    // safety: the registry stores heterogeneous workflows; each typed registration keeps its matching spec and function together.
    this.registry.register(workflow as Workflow<unknown, unknown, unknown>);

    return new RunnableWorkflow(this, workflow);
  }

  /**
   * Cancels the workflow run with the given ID. Workflow runs in `pending`,
   * `running`, or legacy `sleeping` status can be canceled.
   * @param workflowRunId - The ID of the workflow run to cancel
   * @returns Promise<void>
   * @example
   * ```ts
   * await ow.cancelWorkflowRun("123");
   * ```
   */
  async cancelWorkflowRun(workflowRunId: string): Promise<void> {
    await cancelWorkflowRun(this.backend, workflowRunId);
  }

  /**
   * Rerun a finished workflow with its original input and version.
   * @param workflowRunId - ID of a failed, completed, or canceled run
   * @param options - Rerun options
   * @param options.fromStep - Recorded step name to rerun, reusing earlier
   * successful results; omit to run every step again
   * @returns A new pending run, leaving the source run unchanged
   */
  async rerunWorkflowRun(
    workflowRunId: string,
    options?: { fromStep?: string },
  ): Promise<WorkflowRun> {
    return await rerunWorkflowRun(
      this.backend,
      workflowRunId,
      options?.fromStep,
    );
  }

  /**
   * Send a signal to all workflows currently waiting on the given signal
   * string. If no workflow is waiting, the signal is silently dropped.
   * @param options - Signal options
   * @returns IDs of workflow runs that received the signal
   * @example
   * ```ts
   * const { workflowRunIds } = await ow.sendSignal({
   *   signal: "approval:order_456",
   *   data: { approved: true },
   * });
   * ```
   */
  async sendSignal(
    options: Readonly<{
      signal: string;
      data?: JsonValue;
      idempotencyKey?: string;
    }>,
  ): Promise<SendSignalResult> {
    return traceOperation(
      SPAN_NAMES.SIGNAL_SEND,
      {
        kind: await getSpanKind("PRODUCER"),
        attributes: { [ATTRIBUTE_NAMES.SIGNAL_NAME]: options.signal },
      },
      async (span) => {
        const result = await this.backend.sendSignal({
          signal: options.signal,
          data: options.data ?? null,
          idempotencyKey: options.idempotencyKey ?? null,
        });
        setAttribute(
          span,
          ATTRIBUTE_NAMES.SIGNAL_RECIPIENT_COUNT,
          result.workflowRunIds.length,
        );
        return result;
      },
    );
  }
}

/**
 * A fully defined workflow with its implementation. This class is returned by
 * `client.defineWorkflow` and provides the `.run()` method for scheduling
 * workflow runs.
 */
class RunnableWorkflow<Input, Output, RunInput = Input> {
  private readonly ow: OpenWorkflow;
  readonly workflow: Workflow<Input, Output, RunInput>;

  constructor(ow: OpenWorkflow, workflow: Workflow<Input, Output, RunInput>) {
    this.ow = ow;
    this.workflow = workflow;
  }

  /**
   * Starts a new workflow run.
   * @param input - Workflow input
   * @param options - Run options
   * @returns Workflow run handle
   */
  async run(
    input?: RunInput,
    options?: WorkflowRunOptions,
  ): Promise<WorkflowRunHandle<Output>> {
    return this.ow.runWorkflow(this.workflow.spec, input, options);
  }

  /**
   * Register or replace a recurring schedule for this workflow.
   * @param input - Workflow input
   * @param options - Schedule declaration
   * @returns Persisted schedule
   */
  schedule(
    input: RunInput | undefined,
    options: WorkflowScheduleOptions,
  ): Promise<WorkflowSchedule> {
    return this.ow.scheduleWorkflow(this.workflow.spec, input, options);
  }
}

/** Inspect and manage schedules in this client's backend namespace. */
class ScheduleManager {
  private readonly backend: Backend;

  constructor(backend: Backend) {
    this.backend = backend;
  }

  get(id: string): Promise<WorkflowSchedule | null> {
    validateWorkflowScheduleId(id);
    return this.backend.getWorkflowSchedule({ workflowScheduleId: id });
  }

  list(
    options: PaginationOptions = {},
  ): Promise<PaginatedResponse<WorkflowSchedule>> {
    return this.backend.listWorkflowSchedules(options);
  }

  pause(id: string): Promise<WorkflowSchedule> {
    validateWorkflowScheduleId(id);
    return this.backend.pauseWorkflowSchedule({
      workflowScheduleId: id,
      paused: true,
    });
  }

  resume(id: string): Promise<WorkflowSchedule> {
    validateWorkflowScheduleId(id);
    return this.backend.pauseWorkflowSchedule({
      workflowScheduleId: id,
      paused: false,
    });
  }

  delete(id: string): Promise<void> {
    validateWorkflowScheduleId(id);
    return this.backend.deleteWorkflowSchedule({ workflowScheduleId: id });
  }
}

//
// --- Workflow Run
//

/**
 * Options for creating a new workflow run from a runnable workflow when calling
 * `workflowDef.run()`.
 */
export interface WorkflowRunOptions {
  /**
   * Schedule the workflow run for a future time. When set, the run will stay
   * pending until the timestamp is reached. Accepts an absolute Date or a
   * duration string (e.g. "5m", "2 hours").
   */
  availableAt?: Date | DurationString;
  /**
   * Set a deadline for the workflow run. If the workflow exceeds this deadline,
   * it will be marked as failed.
   */
  deadlineAt?: Date;
  /**
   * Prevent duplicate workflow run creation for the same workflow and key.
   * Reusing the same key returns the existing run for up to 24 hours.
   */
  idempotencyKey?: string;
}

/**
 * Resolve availableAt to an absolute Date or null.
 * @param availableAt - Absolute Date or duration string
 * @returns Absolute Date or null
 * @throws {Error} When a duration string is invalid
 */
function resolveAvailableAt(
  availableAt: Date | DurationString | undefined,
): Date | null {
  if (!availableAt) return null;
  if (isDate(availableAt)) return availableAt;

  const result = calculateDateFromDuration(availableAt);
  if (!result.ok) {
    throw result.error;
  }

  return result.value;
}

/**
 * Options for WorkflowHandle.
 */
export interface WorkflowHandleOptions {
  backend: Backend;
  workflowRun: WorkflowRun;
  resultPollIntervalMs: number;
  resultTimeoutMs: number;
}

/**
 * Options for result() on a WorkflowRunHandle.
 */
export interface WorkflowRunHandleResultOptions {
  /**
   * Time to wait for a workflow run to complete. Throws an error if the timeout
   * is exceeded.
   * @default 300000 (5 minutes)
   */
  timeoutMs?: number;
}

/**
 * Represents a started workflow run and provides methods to await its result.
 * Returned from `workflowDef.run()`.
 */
class WorkflowRunHandle<Output> {
  private backend: Backend;
  readonly workflowRun: WorkflowRun;
  private resultPollIntervalMs: number;
  private resultTimeoutMs: number;

  constructor(options: WorkflowHandleOptions) {
    this.backend = options.backend;
    this.workflowRun = options.workflowRun;
    this.resultPollIntervalMs = options.resultPollIntervalMs;
    this.resultTimeoutMs = options.resultTimeoutMs;
  }

  /**
   * Waits for the workflow run to complete and returns the result.
   * @param options - Options for waiting for the result
   * @returns Workflow output
   */
  async result(options?: WorkflowRunHandleResultOptions): Promise<Output> {
    const start = Date.now();
    const timeout = options?.timeoutMs ?? this.resultTimeoutMs;

    // oxlint-disable-next-line typescript/no-unnecessary-condition
    while (true) {
      const latest = await this.backend.getWorkflowRun({
        workflowRunId: this.workflowRun.id,
      });

      if (!latest) {
        throw new Error(`Workflow run ${this.workflowRun.id} no longer exists`);
      }

      // 'succeeded' status is deprecated
      if (latest.status === "succeeded" || latest.status === "completed") {
        // safety: the completed run belongs to this typed workflow handle and uses its declared output contract.
        return latest.output as Output;
      }

      if (latest.status === "failed") {
        throw new Error(
          `Workflow ${this.workflowRun.workflowName} failed: ${JSON.stringify(latest.error)}`,
        );
      }

      if (latest.status === "canceled") {
        throw new Error(
          `Workflow ${this.workflowRun.workflowName} was canceled`,
        );
      }

      if (Date.now() - start > timeout) {
        throw new Error(
          `Timed out waiting for workflow run ${this.workflowRun.id} to finish`,
        );
      }

      await new Promise((resolve) => {
        setTimeout(resolve, this.resultPollIntervalMs);
      });
    }
  }

  /**
   * Cancels the workflow run. Workflows in `pending`, `running`, or legacy
   * `sleeping` status can be canceled.
   */
  async cancel(): Promise<void> {
    await cancelWorkflowRun(this.backend, this.workflowRun.id);
  }
}

/**
 * Cancel a run through either client API.
 * @param backend - Workflow storage
 * @param workflowRunId - Run to cancel
 */
async function cancelWorkflowRun(
  backend: Backend,
  workflowRunId: string,
): Promise<void> {
  await traceOperation(
    SPAN_NAMES.WORKFLOW_RUN_CANCEL,
    { attributes: { [ATTRIBUTE_NAMES.WORKFLOW_RUN_ID]: workflowRunId } },
    async (span) => {
      const run = await backend.cancelWorkflowRun({ workflowRunId });
      setAttributes(span, workflowRunAttributes(run));
      linkToCreationSpan(span, run.context);
    },
  );
}
