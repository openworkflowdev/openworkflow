import {
  toWorkflowRunCounts,
  DEFAULT_NAMESPACE_ID,
  DEFAULT_RUN_IDEMPOTENCY_PERIOD_MS,
  Backend,
  WorkflowRunCounts,
  CancelWorkflowRunParams,
  ClaimWorkflowRunParams,
  CreateStepAttemptParams,
  CreateWorkflowRunParams,
  RerunWorkflowRunParams,
  GetStepAttemptParams,
  GetWorkflowRunParams,
  ExtendWorkflowRunLeaseParams,
  ListStepAttemptsParams,
  ListWorkflowRunsParams,
  PaginatedResponse,
  FailStepAttemptParams,
  CompleteStepAttemptParams,
  SetStepAttemptChildWorkflowRunParams,
  FailWorkflowRunParams,
  RescheduleWorkflowRunAfterFailedStepAttemptParams,
  CompleteWorkflowRunParams,
  SleepWorkflowRunParams,
  SendSignalParams,
  SendSignalResult,
  GetSignalDeliveryParams,
  type EnqueueScheduledRunsParams,
  type PaginationOptions,
  type WorkflowScheduleIdParams,
} from "../core/backend.js";
import {
  buildPaginatedResponse,
  DEFAULT_PAGINATION_PAGE_SIZE,
  decodeListCursor,
  type Cursor,
} from "../core/cursor.js";
import { requireRow, wrapError } from "../core/error.js";
import { JsonValue } from "../core/json.js";
import { prepareWorkflowRerun } from "../core/rerun.js";
import {
  nextScheduleOccurrence,
  type WorkflowSchedule,
  type WorkflowScheduleDefinition,
} from "../core/schedule.js";
import { StepAttempt } from "../core/step-attempt.js";
import { computeFailedWorkflowRunUpdate } from "../core/workflow-definition.js";
import {
  resolveCancelWorkflowRunConflict,
  WorkflowRun,
} from "../core/workflow-run.js";
import {
  newPostgres,
  Postgres,
  PostgresFragment,
  migrate,
  DEFAULT_SCHEMA,
  assertValidSchemaName,
} from "./postgres.js";
import type { ReservedSql } from "postgres";

type PG = Postgres | ReservedSql; // v3+v4 compat

interface BackendPostgresOptions {
  namespaceId?: string;
  runMigrations?: boolean;
  schema?: string;
}

const workflowRunColumns = [
  "workflow_schedule_id",
  "namespace_id",
  "id",
  "workflow_name",
  "version",
  "status",
  "idempotency_key",
  "config",
  "context",
  "input",
  "output",
  "error",
  "attempts",
  "parent_step_attempt_namespace_id",
  "parent_step_attempt_id",
  "worker_id",
  "available_at",
  "deadline_at",
  "started_at",
  "finished_at",
  "created_at",
  "updated_at",
];

const stepAttemptColumns = [
  "namespace_id",
  "id",
  "workflow_run_id",
  "step_name",
  "step_index",
  "kind",
  "status",
  "config",
  "context",
  "output",
  "error",
  "child_workflow_run_namespace_id",
  "child_workflow_run_id",
  "started_at",
  "finished_at",
  "created_at",
  "updated_at",
];

/**
 * Manages a connection to a Postgres database for workflow operations.
 */
export class BackendPostgres implements Backend {
  private pg: Postgres;
  private namespaceId: string;
  private schema: string;

  private constructor(pg: Postgres, namespaceId: string, schema: string) {
    this.pg = pg;
    this.namespaceId = namespaceId;
    this.schema = schema;
  }

  /**
   * Create and initialize a new BackendPostgres instance. This will
   * automatically run migrations on startup unless `runMigrations` is set to
   * false.
   * @param url - Postgres connection URL
   * @param options - Backend options
   * @returns A connected backend instance
   * @throws {Error} Error connecting to the Postgres database
   */
  static async connect(
    url: string,
    options?: BackendPostgresOptions,
  ): Promise<BackendPostgres> {
    const { namespaceId, runMigrations, schema } = {
      namespaceId: DEFAULT_NAMESPACE_ID,
      runMigrations: true,
      schema: DEFAULT_SCHEMA,
      ...options,
    };
    assertValidSchemaName(schema);

    try {
      if (runMigrations) {
        await migrate(url, schema);
      }

      const pg = newPostgres(url);
      return new BackendPostgres(pg, namespaceId, schema);
    } catch (error) {
      throw wrapError(
        'Postgres backend failed to connect. Check the connection URL (e.g. "postgresql://user:pass@host:port/db").',
        error,
      );
    }
  }

  /**
   * Create a BackendPostgres instance from an existing Postgres connection pool.
   * Unlike `connect`, this does not create a new pool or run migrations — the
   * caller is responsible for pool lifecycle and ensuring migrations have
   * already been applied.
   * @param pg - An existing Postgres connection pool
   * @param options - Backend options (namespaceId, schema)
   * @returns A BackendPostgres instance sharing the provided pool
   */
  static fromPool(
    pg: Postgres,
    options?: Omit<BackendPostgresOptions, "runMigrations">,
  ): BackendPostgres {
    const { namespaceId, schema } = {
      namespaceId: DEFAULT_NAMESPACE_ID,
      schema: DEFAULT_SCHEMA,
      ...options,
    };
    assertValidSchemaName(schema);
    return new BackendPostgres(pg, namespaceId, schema);
  }

  async stop(): Promise<void> {
    await this.pg.end();
  }

  /**
   * Run a callback in a transaction on a connection reserved before BEGIN.
   *
   * postgres.js normally reserves a connection as part of `sql.begin()`, but
   * when the pool is saturated it can dispatch queued work on the same
   * connection before the BEGIN reservation takes effect. That can run
   * unrelated statements inside the transaction or dispatch multiple BEGINs
   * on one connection. Reserving first establishes exclusive ownership before
   * BEGIN is sent.
   *
   * The corresponding postgres.js defect is tracked upstream:
   * https://github.com/porsager/postgres/issues/823
   *
   * Closed connections are not released here because postgres.js has already
   * removed them from the pool; releasing the stale handle would put a dead
   * connection back into circulation.
   * @param callback - Work to execute in the reserved transaction
   * @returns Callback result after the transaction commits
   */
  private async withTransaction<Result>(
    callback: (transaction: PG) => Promise<Result>,
  ): Promise<Result> {
    const reserved = await this.pg.reserve();
    let connectionClosed = false;

    try {
      await reserved.unsafe("BEGIN ISOLATION LEVEL READ COMMITTED");
      const result = await callback(reserved);
      await reserved.unsafe("COMMIT");
      return result;
    } catch (error) {
      connectionClosed =
        error instanceof Error &&
        ("errno" in error ||
          ("severity" in error &&
            (error.severity === "FATAL" || error.severity === "PANIC")));
      if (!connectionClosed) {
        try {
          await reserved.unsafe("ROLLBACK");
        } catch {
          connectionClosed = true;
        }
      }
      throw error;
    } finally {
      if (!connectionClosed) {
        reserved.release();
      }
    }
  }

  async upsertWorkflowSchedule(
    params: WorkflowScheduleDefinition,
  ): Promise<WorkflowSchedule> {
    const pg = this.pg;
    const now = new Date();
    const [row] = await pg<Array<WorkflowSchedule>>`
      INSERT INTO ${pg(this.schema)}."workflow_schedules" AS s
        (namespace_id,id,workflow_name,input,cron,timezone,next_run_at,created_at,updated_at)
      VALUES (${this.namespaceId},${params.id},${params.workflowName},${pg.json(params.input)},
        ${params.cron},${params.timezone},${nextScheduleOccurrence(params, now)},${now},${now})
      ON CONFLICT(namespace_id,id) DO UPDATE SET
        workflow_name=excluded.workflow_name, input=excluded.input,
        cron=excluded.cron, timezone=excluded.timezone, updated_at=excluded.updated_at,
        next_run_at=CASE WHEN s.next_run_at IS NOT NULL
          AND (s.cron<>excluded.cron OR s.timezone<>excluded.timezone)
          THEN excluded.next_run_at ELSE s.next_run_at END
      RETURNING *
    `;
    requireRow(row, "register schedule");
    return row;
  }

  async getWorkflowSchedule(
    params: WorkflowScheduleIdParams,
  ): Promise<WorkflowSchedule | null> {
    const pg = this.pg;
    const [row] = await pg<Array<WorkflowSchedule>>`
      SELECT * FROM ${pg(this.schema)}."workflow_schedules"
      WHERE namespace_id=${this.namespaceId} AND id=${params.workflowScheduleId}`;
    return row ?? null;
  }

  async listWorkflowSchedules(
    params: PaginationOptions,
  ): Promise<PaginatedResponse<WorkflowSchedule>> {
    const pg = this.pg;
    const cursor = decodeListCursor(params);
    const limit = params.limit ?? DEFAULT_PAGINATION_PAGE_SIZE;
    const where = cursor
      ? pg`AND (created_at,id) ${params.before ? pg`<` : pg`>`} (${cursor.createdAt},${cursor.id})`
      : pg``;
    const order = params.before ? pg`DESC` : pg`ASC`;
    const rows = await pg<Array<WorkflowSchedule>>`
      SELECT * FROM ${pg(this.schema)}."workflow_schedules"
      WHERE namespace_id=${this.namespaceId} ${where}
      ORDER BY created_at ${order},id ${order} LIMIT ${limit + 1}`;
    return buildPaginatedResponse(rows, limit, !!params.after, !!params.before);
  }

  async pauseWorkflowSchedule(
    params: WorkflowScheduleIdParams & { paused: boolean },
  ): Promise<WorkflowSchedule> {
    return await this.withTransaction(async (tx) => {
      const [schedule] = await tx<Array<WorkflowSchedule>>`
        SELECT * FROM ${tx(this.schema)}."workflow_schedules"
        WHERE namespace_id=${this.namespaceId} AND id=${params.workflowScheduleId} FOR UPDATE`;
      requireRow(schedule, "change schedule pause state");
      if ((schedule.nextRunAt === null) === params.paused) return schedule;
      const now = new Date();
      const next = params.paused ? null : nextScheduleOccurrence(schedule, now);
      const [updated] = await tx<Array<WorkflowSchedule>>`
        UPDATE ${tx(this.schema)}."workflow_schedules"
        SET next_run_at=${next},updated_at=${now}
        WHERE namespace_id=${this.namespaceId} AND id=${params.workflowScheduleId} RETURNING *`;
      requireRow(updated, "read updated schedule");
      return updated;
    });
  }

  async deleteWorkflowSchedule(
    params: WorkflowScheduleIdParams,
  ): Promise<void> {
    const pg = this.pg;
    await pg`DELETE FROM ${pg(this.schema)}."workflow_schedules"
      WHERE namespace_id=${this.namespaceId} AND id=${params.workflowScheduleId}`;
  }

  async enqueueScheduledRuns(
    params: EnqueueScheduledRunsParams,
  ): Promise<number> {
    return await this.withTransaction(async (tx) => {
      const schedules = await tx<
        Array<Pick<WorkflowSchedule, "id" | "cron" | "timezone">>
      >`
        SELECT id,cron,timezone FROM ${tx(this.schema)}."workflow_schedules"
        WHERE namespace_id=${this.namespaceId} AND next_run_at<=${params.before}
        ORDER BY next_run_at,id LIMIT ${params.limit} FOR UPDATE SKIP LOCKED`;
      if (schedules.length === 0) return 0;
      const advances = schedules.map((schedule) => ({
        id: schedule.id,
        next_run_at: nextScheduleOccurrence(
          schedule,
          params.before,
        ).toISOString(),
      }));
      await tx`
        WITH advances AS (
          SELECT * FROM jsonb_to_recordset(${tx.json(advances)})
            AS a(id TEXT,next_run_at TIMESTAMPTZ)
        ), advanced AS (
          UPDATE ${tx(this.schema)}."workflow_schedules" s
          SET next_run_at=a.next_run_at,updated_at=${params.before}
          FROM advances a WHERE s.namespace_id=${this.namespaceId} AND s.id=a.id
          RETURNING s.namespace_id,s.id,s.workflow_name,s.input
        )
        INSERT INTO ${tx(this.schema)}."workflow_runs"
          (namespace_id,id,workflow_name,status,config,input,attempts,
           workflow_schedule_id,available_at,created_at,updated_at)
        SELECT namespace_id,gen_random_uuid(),workflow_name,'pending','{}'::jsonb,input,0,
          id,${params.before},date_trunc('milliseconds',clock_timestamp()),clock_timestamp()
        FROM advanced
      `;
      return schedules.length;
    });
  }

  async createWorkflowRun(
    params: CreateWorkflowRunParams,
  ): Promise<WorkflowRun> {
    if (params.idempotencyKey === null) {
      return await this.insertWorkflowRun(this.pg, params);
    }

    const { workflowName, idempotencyKey } = params;
    const lockScope = JSON.stringify({
      namespaceId: this.namespaceId,
      workflowName,
      idempotencyKey,
    });

    return await this.withTransaction(async (tx) => {
      await tx.unsafe(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0::bigint))",
        [lockScope],
      );

      const existing = await this.getWorkflowRunByIdempotencyKey(
        tx,
        workflowName,
        idempotencyKey,
        new Date(Date.now() - DEFAULT_RUN_IDEMPOTENCY_PERIOD_MS),
      );
      if (existing) {
        return existing;
      }

      return await this.insertWorkflowRun(tx, params);
    });
  }

  async rerunWorkflowRun(
    request: RerunWorkflowRunParams,
  ): Promise<WorkflowRun> {
    return await this.withTransaction(async (tx) => {
      const [source] = await tx<Array<WorkflowRun>>`
        SELECT ${tx(workflowRunColumns)} FROM ${this.workflowRunsTable(tx)}
        WHERE "namespace_id" = ${this.namespaceId} AND "id" = ${request.workflowRunId}
        FOR UPDATE
      `;
      const stepAttemptsTable = this.stepAttemptsTable(tx);
      const steps =
        request.fromStep === null
          ? []
          : await tx<
              Array<Pick<StepAttempt, "stepName" | "stepIndex" | "status">>
            >`
        SELECT "step_name", "step_index", "status" FROM ${stepAttemptsTable}
        WHERE "namespace_id" = ${this.namespaceId} AND "workflow_run_id" = ${request.workflowRunId}
      `;
      const { params, stepIndex } = prepareWorkflowRerun(
        source ?? null,
        request,
        steps,
      );
      const run = await this.insertWorkflowRun(tx, params);
      if (stepIndex !== null) {
        await tx`
          INSERT INTO ${stepAttemptsTable} (
            "namespace_id", "id", "workflow_run_id", "step_name", "step_index", "kind", "status",
            "config", "context", "output", "child_workflow_run_namespace_id", "child_workflow_run_id",
            "started_at", "finished_at", "created_at", "updated_at"
          )
          SELECT "namespace_id", gen_random_uuid(), ${run.id}, "step_name", "step_index", "kind", "status",
            "config", "context", "output", "child_workflow_run_namespace_id", "child_workflow_run_id",
            "started_at", "finished_at", "created_at", "updated_at"
          FROM ${stepAttemptsTable}
          WHERE "namespace_id" = ${this.namespaceId} AND "workflow_run_id" = ${request.workflowRunId}
            AND "status" IN ('completed', 'succeeded')
            AND "step_index" < ${stepIndex}
        `;
      }
      return run;
    });
  }

  private async insertWorkflowRun(
    pg: PG,
    params: CreateWorkflowRunParams,
  ): Promise<WorkflowRun> {
    const workflowRunsTable = this.workflowRunsTable(pg);
    const parentStepAttemptNamespaceId =
      params.parentStepAttemptNamespaceId ?? null;
    const parentStepAttemptId = params.parentStepAttemptId ?? null;

    const [workflowRun] = await pg<Array<WorkflowRun>>`
      INSERT INTO ${workflowRunsTable} (
        "namespace_id",
        "id",
        "workflow_name",
        "version",
        "status",
        "idempotency_key",
        "config",
        "context",
        "input",
        "attempts",
        "parent_step_attempt_namespace_id",
        "parent_step_attempt_id",
        "available_at",
        "deadline_at",
        "created_at",
        "updated_at"
      )
      VALUES (
        ${this.namespaceId},
        gen_random_uuid(),
        ${params.workflowName},
        ${params.version},
        'pending',
        ${params.idempotencyKey},
        ${pg.json(params.config)},
        ${pg.json(params.context)},
        ${pg.json(params.input)},
        0,
        ${parentStepAttemptNamespaceId},
        ${parentStepAttemptId},
        ${sqlDateDefaultNow(pg, params.availableAt)},
        ${params.deadlineAt},
        date_trunc('milliseconds', NOW()),
        NOW()
      )
      RETURNING ${pg(workflowRunColumns)}
    `;

    requireRow(workflowRun, "create workflow run");

    return workflowRun;
  }

  private async getWorkflowRunByIdempotencyKey(
    pg: PG,
    workflowName: string,
    idempotencyKey: string,
    createdAt: Date,
  ): Promise<WorkflowRun | null> {
    const workflowRunsTable = this.workflowRunsTable(pg);

    const [workflowRun] = await pg<Array<WorkflowRun>>`
      SELECT ${pg(workflowRunColumns)}
      FROM ${workflowRunsTable}
      WHERE "namespace_id" = ${this.namespaceId}
        AND "workflow_name" = ${workflowName}
        AND "idempotency_key" = ${idempotencyKey}
        AND "created_at" >= ${createdAt}
      ORDER BY "created_at" ASC, "id" ASC
      LIMIT 1
    `;

    return workflowRun ?? null;
  }

  async getWorkflowRun(
    params: GetWorkflowRunParams,
  ): Promise<WorkflowRun | null> {
    const workflowRunsTable = this.workflowRunsTable();

    const [workflowRun] = await this.pg<Array<WorkflowRun>>`
      SELECT ${this.pg(workflowRunColumns)}
      FROM ${workflowRunsTable}
      WHERE "namespace_id" = ${this.namespaceId}
      AND "id" = ${params.workflowRunId}
      LIMIT 1
    `;

    return workflowRun ?? null;
  }

  async sendSignal(params: SendSignalParams): Promise<SendSignalResult> {
    return await this.withTransaction(async (tx) => {
      const stepAttemptsTable = this.stepAttemptsTable(tx);
      const workflowSignalsTable = this.workflowSignalsTable(tx);

      if (params.idempotencyKey !== null) {
        const existing = await tx<Array<{ workflowRunId: string }>>`
            SELECT DISTINCT "workflow_run_id" AS "workflowRunId"
            FROM ${workflowSignalsTable}
            WHERE "namespace_id" = ${this.namespaceId}
              AND "signal" = ${params.signal}
              AND "sender_idempotency_key" = ${params.idempotencyKey}
          `;
        if (existing.length > 0) {
          return { workflowRunIds: existing.map((r) => r.workflowRunId) };
        }
      }
      const workflowRunsTable = this.workflowRunsTable(tx);

      const waiters = await tx<Array<{ id: string; workflowRunId: string }>>`
          SELECT sa."id", sa."workflow_run_id" AS "workflowRunId"
          FROM ${workflowRunsTable} wr
          JOIN ${stepAttemptsTable} sa
            ON sa."namespace_id" = wr."namespace_id"
            AND sa."workflow_run_id" = wr."id"
          WHERE sa."namespace_id" = ${this.namespaceId}
            AND sa."kind" = 'signal-wait'
            AND sa."status" = 'running'
            AND sa."context"->>'signal' = ${params.signal}
            AND wr."status" IN ('pending', 'running', 'sleeping')
          FOR UPDATE OF wr, sa
        `;

      if (waiters.length === 0) {
        return { workflowRunIds: [] };
      }

      const deliveredRunIds = new Set<string>();
      for (const w of waiters) {
        const inserted = await tx`
            INSERT INTO ${workflowSignalsTable} (
              "namespace_id", "id", "signal", "data",
              "sender_idempotency_key", "workflow_run_id",
              "step_attempt_id", "created_at"
            )
            VALUES (
              ${this.namespaceId},
              gen_random_uuid(),
              ${params.signal},
              ${tx.json(params.data)},
              ${params.idempotencyKey},
              ${w.workflowRunId},
              ${w.id},
              NOW()
            )
            ON CONFLICT ("namespace_id", "step_attempt_id") DO NOTHING
            RETURNING "workflow_run_id"
          `;
        if (inserted.length > 0) {
          deliveredRunIds.add(w.workflowRunId);
        }
      }

      if (deliveredRunIds.size === 0) {
        return { workflowRunIds: [] };
      }

      // wake each waiting workflow run
      const runIds = [...deliveredRunIds];
      await tx`
          UPDATE ${workflowRunsTable}
          SET
            "available_at" = CASE
              WHEN "available_at" IS NULL OR "available_at" > NOW()
                THEN NOW()
              ELSE "available_at"
            END,
            "updated_at" = NOW()
          WHERE "namespace_id" = ${this.namespaceId}
            AND "id" = ANY(${runIds})
            AND "status" IN ('pending', 'running', 'sleeping')
            AND "worker_id" IS NULL
        `;

      return { workflowRunIds: runIds };
    });
  }

  async getSignalDelivery(
    params: GetSignalDeliveryParams,
  ): Promise<JsonValue | undefined> {
    const workflowSignalsTable = this.workflowSignalsTable();

    const [row] = await this.pg<Array<{ data: JsonValue | null }>>`
      SELECT "data"
      FROM ${workflowSignalsTable}
      WHERE "namespace_id" = ${this.namespaceId}
        AND "step_attempt_id" = ${params.stepAttemptId}
      LIMIT 1
    `;

    return row ? (row.data ?? null) : undefined;
  }

  async listWorkflowRuns(
    params: ListWorkflowRunsParams,
  ): Promise<PaginatedResponse<WorkflowRun>> {
    const limit = params.limit ?? DEFAULT_PAGINATION_PAGE_SIZE;
    const { after, before } = params;
    const cursor = decodeListCursor(params);

    const whereClause = this.buildListWorkflowRunsWhere(params, cursor);
    const order = before
      ? this.pg`ORDER BY "created_at" ASC, "id" ASC`
      : this.pg`ORDER BY "created_at" DESC, "id" DESC`;
    const workflowRunsTable = this.workflowRunsTable();

    const rows = await this.pg<Array<WorkflowRun>>`
      SELECT ${this.pg(workflowRunColumns)}
      FROM ${workflowRunsTable}
      WHERE ${whereClause}
      ${order}
      LIMIT ${limit + 1}
    `;

    return buildPaginatedResponse(rows, limit, !!after, !!before);
  }

  private buildListWorkflowRunsWhere(
    params: ListWorkflowRunsParams,
    cursor: Cursor | null,
  ) {
    const { after } = params;
    const conditions = [this.pg`"namespace_id" = ${this.namespaceId}`];

    if (params.status) {
      conditions.push(this.pg`"status" = ${params.status}`);
    }

    if (params.workflowName) {
      conditions.push(this.pg`"workflow_name" = ${params.workflowName}`);
    }

    if (params.version) {
      conditions.push(this.pg`"version" = ${params.version}`);
    }

    if (cursor) {
      const op = after ? this.pg`<` : this.pg`>`;
      conditions.push(
        this.pg`("created_at", "id") ${op} (${cursor.createdAt}, ${cursor.id})`,
      );
    }

    return this.joinConditionsWithAnd(conditions);
  }

  async countWorkflowRuns(): Promise<WorkflowRunCounts> {
    const workflowRunsTable = this.workflowRunsTable();

    const rows = await this.pg<Array<{ status: string; count: string }>>`
      SELECT "status", COUNT(*) AS "count"
      FROM ${workflowRunsTable}
      WHERE "namespace_id" = ${this.namespaceId}
      GROUP BY "status"
    `;

    return toWorkflowRunCounts(rows);
  }

  async claimWorkflowRun(
    params: ClaimWorkflowRunParams,
  ): Promise<WorkflowRun | null> {
    // 1. mark any deadline-expired workflow runs as failed
    // 2. find an available workflow run to claim
    // 3. claim the workflow run
    const workflowRunsTable = this.workflowRunsTable();

    const [claimed] = await this.pg<Array<WorkflowRun>>`
      WITH expired AS (
        UPDATE ${workflowRunsTable}
        SET
          "status" = 'failed',
          "error" = ${this.pg.json({ message: "Workflow run deadline exceeded" })},
          "worker_id" = NULL,
          "available_at" = NULL,
          "finished_at" = NOW(),
          "updated_at" = NOW()
        WHERE "namespace_id" = ${this.namespaceId}
          AND "status" IN ('pending', 'running', 'sleeping')
          AND "deadline_at" IS NOT NULL
          AND "deadline_at" <= NOW()
        RETURNING "id"
      ),
      candidate AS (
        SELECT "id"
        FROM ${workflowRunsTable}
        WHERE "namespace_id" = ${this.namespaceId}
          AND "status" IN ('pending', 'running', 'sleeping')
          AND "available_at" <= NOW()
          AND ("deadline_at" IS NULL OR "deadline_at" > NOW())
        ORDER BY
          CASE WHEN "status" = 'pending' THEN 0 ELSE 1 END,
          "available_at",
          "created_at"
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      UPDATE ${workflowRunsTable} AS wr
      SET
        "status" = 'running',
        "attempts" = "attempts" + 1,
        "worker_id" = ${params.workerId},
        "available_at" = NOW() + ${params.leaseDurationMs} * INTERVAL '1 millisecond',
        "started_at" = COALESCE("started_at", NOW()),
        "updated_at" = NOW()
      FROM candidate
      WHERE wr."id" = candidate."id"
        AND wr."namespace_id" = ${this.namespaceId}
      RETURNING ${this.pg(workflowRunColumns.map((column) => `wr.${column}`))};
    `;

    return claimed ?? null;
  }

  async extendWorkflowRunLease(
    params: ExtendWorkflowRunLeaseParams,
  ): Promise<WorkflowRun> {
    const workflowRunsTable = this.workflowRunsTable();

    const [updated] = await this.pg<Array<WorkflowRun>>`
      UPDATE ${workflowRunsTable}
      SET
        "available_at" = ${this.pg`NOW() + ${params.leaseDurationMs} * INTERVAL '1 millisecond'`},
        "updated_at" = NOW()
      WHERE ${this.runningWorkflowRunOwnedByWorkerWhere(params)}
      RETURNING ${this.pg(workflowRunColumns)}
    `;

    requireRow(updated, "extend lease for workflow run");

    return updated;
  }

  async sleepWorkflowRun(params: SleepWorkflowRunParams): Promise<WorkflowRun> {
    // 'sleeping' and 'succeeded' statuses are deprecated
    const workflowRunsTable = this.workflowRunsTable();

    const [updated] = await this.pg<Array<WorkflowRun>>`
      UPDATE ${workflowRunsTable}
      SET
        "status" = 'running',
        "available_at" = ${params.availableAt},
        "worker_id" = NULL,
        "updated_at" = NOW()
      WHERE "namespace_id" = ${this.namespaceId}
      AND "id" = ${params.workflowRunId}
      AND "status" != 'succeeded'
      AND "status" != 'completed'
      AND "status" != 'failed'
      AND "status" != 'canceled'
      AND "worker_id" = ${params.workerId}
      RETURNING ${this.pg(workflowRunColumns)}
    `;

    requireRow(updated, "sleep workflow run");

    const reconciled = await this.reconcileWorkflowSleepWakeUp(
      params.workflowRunId,
    );
    return reconciled ?? updated;
  }

  /**
   * Reconcile a just-parked parent run that is waiting on workflow replay. If the
   * child already reached a terminal state before the parent cleared workerId,
   * the normal child-completion wake-up can be missed. This forces an immediate
   * wake-up for that case.
   * @param workflowRunId - Parent workflow run id
   * @returns Updated run when reconciliation changed availability, otherwise null
   */
  private async reconcileWorkflowSleepWakeUp(
    workflowRunId: string,
  ): Promise<WorkflowRun | null> {
    const workflowRunsTable = this.workflowRunsTable();
    const stepAttemptsTable = this.stepAttemptsTable();

    const [updated] = await this.pg<Array<WorkflowRun>>`
      UPDATE ${workflowRunsTable} wr
      SET
        "available_at" = CASE
          WHEN wr."available_at" IS NULL OR wr."available_at" > NOW()
            THEN NOW()
          ELSE wr."available_at"
        END,
        "updated_at" = NOW()
      WHERE wr."namespace_id" = ${this.namespaceId}
      AND wr."id" = ${workflowRunId}
      AND wr."status" = 'running'
      AND wr."worker_id" IS NULL
      AND (
        EXISTS (
          SELECT 1
          FROM ${stepAttemptsTable} sa
          JOIN ${workflowRunsTable} child
            ON child."namespace_id" = sa."child_workflow_run_namespace_id"
            AND child."id" = sa."child_workflow_run_id"
          WHERE sa."namespace_id" = wr."namespace_id"
          AND sa."workflow_run_id" = wr."id"
          AND sa."kind" = 'workflow'
          AND sa."status" = 'running'
          AND child."status" IN ('completed', 'succeeded', 'failed', 'canceled')
        )
        OR EXISTS (
          SELECT 1
          FROM ${stepAttemptsTable} sa
          JOIN ${this.workflowSignalsTable()} ws
            ON ws."namespace_id" = sa."namespace_id"
            AND ws."step_attempt_id" = sa."id"
          WHERE sa."namespace_id" = wr."namespace_id"
          AND sa."workflow_run_id" = wr."id"
          AND sa."kind" = 'signal-wait'
          AND sa."status" = 'running'
        )
      )
      RETURNING ${this.pg(workflowRunColumns.map((column) => `wr.${column}`))}
    `;

    return updated ?? null;
  }

  async completeWorkflowRun(
    params: CompleteWorkflowRunParams,
  ): Promise<WorkflowRun> {
    const workflowRunsTable = this.workflowRunsTable();

    const [updated] = await this.pg<Array<WorkflowRun>>`
      UPDATE ${workflowRunsTable}
      SET
        "status" = 'completed',
        "output" = ${this.pg.json(params.output)},
        "error" = NULL,
        "worker_id" = ${params.workerId},
        "available_at" = NULL,
        "finished_at" = NOW(),
        "updated_at" = NOW()
      WHERE ${this.runningWorkflowRunOwnedByWorkerWhere(params)}
      RETURNING ${this.pg(workflowRunColumns)}
    `;

    requireRow(updated, "mark workflow run completed");

    await this.wakeParentWorkflowRun(updated);

    return updated;
  }

  async failWorkflowRun(params: FailWorkflowRunParams): Promise<WorkflowRun> {
    const { workflowRunId, error } = params;
    const currentTime = new Date();
    let attempts = params.attempts;
    let deadlineAt = params.deadlineAt;

    // Backward-compatible fallback for external callers that don't pass state.
    if (attempts === undefined || deadlineAt === undefined) {
      const workflowRun = await this.getWorkflowRun({ workflowRunId });
      if (!workflowRun) throw new Error("Workflow run not found");
      attempts = workflowRun.attempts;
      deadlineAt = workflowRun.deadlineAt;
    }

    const failureUpdate = computeFailedWorkflowRunUpdate(
      params.retryPolicy,
      attempts,
      deadlineAt,
      error,
      currentTime,
    );

    const workflowRunsTable = this.workflowRunsTable();

    const [updated] = await this.pg<Array<WorkflowRun>>`
      UPDATE ${workflowRunsTable}
      SET
        "status" = ${failureUpdate.status},
        "available_at" = ${failureUpdate.availableAt},
        "finished_at" = ${failureUpdate.finishedAt},
        "error" = ${this.pg.json(failureUpdate.error)},
        "worker_id" = NULL,
        "started_at" = NULL,
        "updated_at" = NOW()
      WHERE ${this.runningWorkflowRunOwnedByWorkerWhere(params)}
      RETURNING ${this.pg(workflowRunColumns)}
    `;

    requireRow(updated, "mark workflow run failed");

    if (updated.status === "failed") {
      await this.wakeParentWorkflowRun(updated);
    }

    return updated;
  }

  async rescheduleWorkflowRunAfterFailedStepAttempt(
    params: RescheduleWorkflowRunAfterFailedStepAttemptParams,
  ): Promise<WorkflowRun> {
    const workflowRunsTable = this.workflowRunsTable();

    const [updated] = await this.pg<Array<WorkflowRun>>`
      UPDATE ${workflowRunsTable}
      SET
        "status" = 'pending',
        "available_at" = ${params.availableAt},
        "finished_at" = NULL,
        "error" = ${this.pg.json(params.error)},
        "worker_id" = NULL,
        "started_at" = NULL,
        "updated_at" = NOW()
      WHERE ${this.runningWorkflowRunOwnedByWorkerWhere(params)}
      RETURNING ${this.pg(workflowRunColumns)}
    `;

    requireRow(updated, "reschedule workflow run after failed step attempt");

    return updated;
  }

  async cancelWorkflowRun(
    params: CancelWorkflowRunParams,
  ): Promise<WorkflowRun> {
    const workflowRunsTable = this.workflowRunsTable();

    const [updated] = await this.pg<Array<WorkflowRun>>`
      UPDATE ${workflowRunsTable}
      SET
        "status" = 'canceled',
        "worker_id" = NULL,
        "available_at" = NULL,
        "finished_at" = NOW(),
        "updated_at" = NOW()
      WHERE "namespace_id" = ${this.namespaceId}
      AND "id" = ${params.workflowRunId}
      AND "status" IN ('pending', 'running', 'sleeping')
      RETURNING ${this.pg(workflowRunColumns)}
    `;

    if (!updated) {
      // workflow may already be in a terminal state
      const existing = await this.getWorkflowRun({
        workflowRunId: params.workflowRunId,
      });
      return resolveCancelWorkflowRunConflict(params.workflowRunId, existing);
    }

    await this.wakeParentWorkflowRun(updated);

    return updated;
  }

  private async wakeParentWorkflowRun(
    childWorkflowRun: Readonly<WorkflowRun>,
  ): Promise<void> {
    if (
      !childWorkflowRun.parentStepAttemptNamespaceId ||
      !childWorkflowRun.parentStepAttemptId
    ) {
      return;
    }

    const workflowRunsTable = this.workflowRunsTable();
    const stepAttemptsTable = this.stepAttemptsTable();

    await this.pg`
      UPDATE ${workflowRunsTable} wr
      SET
        "available_at" = CASE
          WHEN wr."available_at" IS NULL OR wr."available_at" > NOW()
            THEN NOW()
          ELSE wr."available_at"
        END,
        "updated_at" = NOW()
      FROM ${stepAttemptsTable} sa
      WHERE sa."namespace_id" = ${childWorkflowRun.parentStepAttemptNamespaceId}
      AND sa."id" = ${childWorkflowRun.parentStepAttemptId}
      AND sa."kind" = 'workflow'
      AND sa."status" = 'running'
      AND sa."child_workflow_run_namespace_id" = ${childWorkflowRun.namespaceId}
      AND sa."child_workflow_run_id" = ${childWorkflowRun.id}
      AND wr."namespace_id" = sa."namespace_id"
      AND wr."id" = sa."workflow_run_id"
      AND (
        wr."status" = 'sleeping'
        OR (wr."status" = 'running' AND wr."worker_id" IS NULL)
      )
    `;
  }

  async createStepAttempt(
    params: CreateStepAttemptParams,
  ): Promise<StepAttempt> {
    const stepAttemptsTable = this.stepAttemptsTable();

    // safety: every StepAttemptContext variant contains only JSON-compatible fields.
    const context = params.context as JsonValue;
    const [stepAttempt] = await this.pg<Array<StepAttempt>>`
      WITH owned_workflow_run AS (
        ${this.runningWorkflowRunOwnedByWorkerForUpdate(params)}
      )
      INSERT INTO ${stepAttemptsTable} (
        "namespace_id",
        "id",
        "workflow_run_id",
        "step_name",
        "step_index",
        "kind",
        "status",
        "config",
        "context",
        "started_at",
        "created_at",
        "updated_at"
      )
      SELECT
        ${this.namespaceId},
        gen_random_uuid(),
        ${params.workflowRunId},
        ${params.stepName},
        ${params.stepIndex ?? null},
        ${params.kind},
        'running',
        ${this.pg.json(params.config)},
        ${this.pg.json(context)},
        NOW(),
        date_trunc('milliseconds', NOW()),
        NOW()
      FROM owned_workflow_run
      RETURNING ${this.pg(stepAttemptColumns)}
    `;

    requireRow(stepAttempt, "create step attempt");

    return stepAttempt;
  }

  async setStepAttemptChildWorkflowRun(
    params: SetStepAttemptChildWorkflowRunParams,
  ): Promise<StepAttempt> {
    const stepAttemptsTable = this.stepAttemptsTable();

    const [updated] = await this.pg<Array<StepAttempt>>`
      WITH owned_workflow_run AS (
        ${this.runningWorkflowRunOwnedByWorkerForUpdate(params)}
      )
      UPDATE ${stepAttemptsTable} sa
      SET
        "child_workflow_run_namespace_id" = ${params.childWorkflowRunNamespaceId},
        "child_workflow_run_id" = ${params.childWorkflowRunId},
        "updated_at" = NOW()
      FROM owned_workflow_run
      WHERE sa."status" = 'running'
      AND ${this.stepAttemptByIdWhere(params)}
      RETURNING ${this.pg(stepAttemptColumns.map((column) => `sa.${column}`))}
    `;

    requireRow(updated, "set step attempt child workflow run");

    return updated;
  }

  async getStepAttempt(
    params: GetStepAttemptParams,
  ): Promise<StepAttempt | null> {
    const stepAttemptsTable = this.stepAttemptsTable();

    const [stepAttempt] = await this.pg<Array<StepAttempt>>`
      SELECT ${this.pg(stepAttemptColumns)}
      FROM ${stepAttemptsTable}
      WHERE "namespace_id" = ${this.namespaceId}
      AND "id" = ${params.stepAttemptId}
      LIMIT 1
    `;
    return stepAttempt ?? null;
  }

  async listStepAttempts(
    params: ListStepAttemptsParams,
  ): Promise<PaginatedResponse<StepAttempt>> {
    const limit = params.limit ?? DEFAULT_PAGINATION_PAGE_SIZE;
    const { after, before } = params;
    const cursor = decodeListCursor(params);

    const whereClause = this.buildListStepAttemptsWhere(params, cursor);
    const order = before
      ? this
          .pg`ORDER BY "created_at" DESC, "step_index" DESC NULLS LAST, "id" DESC`
      : this
          .pg`ORDER BY "created_at" ASC, "step_index" ASC NULLS FIRST, "id" ASC`;
    const stepAttemptsTable = this.stepAttemptsTable();

    const rows = await this.pg<Array<StepAttempt>>`
      SELECT ${this.pg(stepAttemptColumns)}
      FROM ${stepAttemptsTable}
      WHERE ${whereClause}
      ${order}
      LIMIT ${limit + 1}
    `;

    return buildPaginatedResponse(rows, limit, !!after, !!before);
  }

  private buildListStepAttemptsWhere(
    params: ListStepAttemptsParams,
    cursor: Cursor | null,
  ) {
    const { after } = params;
    const conditions = [
      this.pg`"namespace_id" = ${this.namespaceId}`,
      this.pg`"workflow_run_id" = ${params.workflowRunId}`,
    ];

    if (cursor) {
      const op = after ? this.pg`>` : this.pg`<`;
      conditions.push(
        this
          .pg`("created_at", COALESCE("step_index", -1), "id") ${op} (${cursor.createdAt}, ${cursor.stepIndex ?? -1}, ${cursor.id})`,
      );
    }

    return this.joinConditionsWithAnd(conditions);
  }

  /**
   * Match a running workflow run currently owned by the given worker. Shared
   * by the workflow-run mutation queries which all fence on this same
   * condition.
   * @param params - Identifiers for the workflow run and owning worker
   * @returns Combined WHERE fragment for the unaliased workflow_runs table
   */
  private runningWorkflowRunOwnedByWorkerWhere(
    params: Readonly<{ workflowRunId: string; workerId: string }>,
  ): PostgresFragment {
    return this.pg`
      "namespace_id" = ${this.namespaceId}
      AND "id" = ${params.workflowRunId}
      AND "status" = 'running'
      AND "worker_id" = ${params.workerId}
    `;
  }

  /**
   * Select and lock a running workflow run currently owned by the given
   * worker. Step-attempt mutations use this before touching their target row so
   * lease transfers serialize with all durable step writes.
   * @param params - Identifiers for the workflow run and owning worker
   * @returns Locking SELECT fragment for an owned workflow run
   */
  private runningWorkflowRunOwnedByWorkerForUpdate(
    params: Readonly<{ workflowRunId: string; workerId: string }>,
  ): PostgresFragment {
    const workflowRunsTable = this.workflowRunsTable();

    return this.pg`
      SELECT 1
      FROM ${workflowRunsTable}
      WHERE ${this.runningWorkflowRunOwnedByWorkerWhere(params)}
      FOR NO KEY UPDATE
    `;
  }

  /**
   * Match a step attempt by namespace, workflow run, and attempt id. The
   * caller is responsible for locking and validating the workflow lease.
   * @param params - Identifiers for the step attempt
   * @returns Combined WHERE fragment using the `sa` alias
   */
  private stepAttemptByIdWhere(
    params: Readonly<{
      workflowRunId: string;
      stepAttemptId: string;
    }>,
  ): PostgresFragment {
    return this.pg`
      sa."namespace_id" = ${this.namespaceId}
      AND sa."workflow_run_id" = ${params.workflowRunId}
      AND sa."id" = ${params.stepAttemptId}
    `;
  }

  /**
   * AND-compose a non-empty array of query fragments into a single WHERE
   * expression. Empty arrays are rejected because the caller's conditions
   * list is always seeded with at least one predicate.
   * @param conditions - Query fragments to AND together
   * @returns Combined WHERE fragment
   * @throws {Error} When the array is empty
   */
  private joinConditionsWithAnd(
    conditions: Array<PostgresFragment>,
  ): PostgresFragment {
    let whereClause = conditions[0];
    if (!whereClause) throw new Error("No conditions");

    for (let i = 1; i < conditions.length; i++) {
      const condition = conditions[i];
      if (condition) {
        whereClause = this.pg`${whereClause} AND ${condition}`;
      }
    }
    return whereClause;
  }

  async completeStepAttempt(
    params: CompleteStepAttemptParams,
  ): Promise<StepAttempt> {
    const stepAttemptsTable = this.stepAttemptsTable();

    const [updated] = await this.pg<Array<StepAttempt>>`
      WITH owned_workflow_run AS (
        ${this.runningWorkflowRunOwnedByWorkerForUpdate(params)}
      )
      UPDATE ${stepAttemptsTable} sa
      SET
        "status" = 'completed',
        "output" = CASE
          WHEN sa."status" = 'running' THEN ${this.pg.json(params.output)}
          ELSE sa."output"
        END,
        "error" = NULL,
        "finished_at" = COALESCE(sa."finished_at", NOW()),
        "updated_at" = CASE
          WHEN sa."status" = 'running' THEN NOW()
          ELSE sa."updated_at"
        END
      FROM owned_workflow_run
      WHERE sa."status" IN ('running', 'completed')
      AND ${this.stepAttemptByIdWhere(params)}
      RETURNING ${this.pg(stepAttemptColumns.map((column) => `sa.${column}`))}
    `;

    requireRow(updated, "mark step attempt completed");

    return updated;
  }

  async failStepAttempt(params: FailStepAttemptParams): Promise<StepAttempt> {
    const stepAttemptsTable = this.stepAttemptsTable();

    const [updated] = await this.pg<Array<StepAttempt>>`
      WITH owned_workflow_run AS (
        ${this.runningWorkflowRunOwnedByWorkerForUpdate(params)}
      )
      UPDATE ${stepAttemptsTable} sa
      SET
        "status" = 'failed',
        "output" = NULL,
        "error" = CASE
          WHEN sa."status" = 'running' THEN ${this.pg.json(params.error)}
          ELSE sa."error"
        END,
        "finished_at" = COALESCE(sa."finished_at", NOW()),
        "updated_at" = CASE
          WHEN sa."status" = 'running' THEN NOW()
          ELSE sa."updated_at"
        END
      FROM owned_workflow_run
      WHERE sa."status" IN ('running', 'failed')
      AND ${this.stepAttemptByIdWhere(params)}
      RETURNING ${this.pg(stepAttemptColumns.map((column) => `sa.${column}`))}
    `;

    requireRow(updated, "mark step attempt failed");

    return updated;
  }

  private workflowRunsTable(pg: PG = this.pg) {
    return pg`${pg(this.schema)}.${pg("workflow_runs")}`;
  }

  private stepAttemptsTable(pg: PG = this.pg) {
    return pg`${pg(this.schema)}.${pg("step_attempts")}`;
  }

  private workflowSignalsTable(pg: PG = this.pg) {
    return pg`${pg(this.schema)}.${pg("workflow_signals")}`;
  }
}

/**
 * sqlDateDefaultNow returns the provided date or `NOW()` if not.
 * This is needed so we don't have to disable the lint rule for every query.
 * @param pg - Postgres client
 * @param date - Date to use (or null)
 * @returns The provided date or a NOW() expression
 */
function sqlDateDefaultNow(pg: PG, date: Date | null) {
  return date ?? pg`NOW()`;
}
