import {
  WorkflowRunCounts,
  DEFAULT_NAMESPACE_ID,
  DEFAULT_RUN_IDEMPOTENCY_PERIOD_MS,
  Backend,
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
  toWorkflowRunCounts,
  type EnqueueScheduledRunsParams,
  type PaginationOptions,
  type WorkflowScheduleIdParams,
} from "../core/backend.js";
import {
  buildPaginatedResponse,
  DEFAULT_PAGINATION_PAGE_SIZE,
  decodeListCursor,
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
  newDatabase,
  Database,
  migrate,
  generateUUID,
  now,
  addMilliseconds,
  toJSON,
  fromJSON,
  toISO,
  fromISO,
} from "./sqlite.js";
import type { SQLOutputValue } from "node:sqlite";

interface BackendSqliteOptions {
  namespaceId?: string;
  runMigrations?: boolean;
}

/**
 * WHERE fragment matching a running workflow run currently owned by the given
 * worker. Consumes 3 positional placeholders: `namespace_id`, `id`,
 * `worker_id`. Pair with {@link BackendSqlite#runningWorkflowRunOwnedParams}
 * to keep the placeholders aligned.
 */
const RUNNING_WORKFLOW_RUN_OWNED_WHERE = `
      "namespace_id" = ?
      AND "id" = ?
      AND "status" = 'running'
      AND "worker_id" = ?`;

/**
 * WHERE fragment matching a step attempt whose parent workflow run is running
 * and held by the given worker. Consumes 6 positional
 * placeholders: step attempt's namespace, workflow_run_id, id, then the
 * parent workflow run's namespace, id, worker_id. Pair with
 * {@link BackendSqlite#runningStepAttemptOwnedParams} to keep the
 * placeholders aligned.
 */
const STEP_ATTEMPT_OWNED_WHERE = `
      "namespace_id" = ?
      AND "workflow_run_id" = ?
      AND "id" = ?
      AND EXISTS (
        SELECT 1
        FROM "workflow_runs" wr
        WHERE wr."namespace_id" = ?
        AND wr."id" = ?
        AND wr."status" = 'running'
        AND wr."worker_id" = ?
      )`;

/**
 * Manages a connection to a SQLite database for workflow operations.
 */
export class BackendSqlite implements Backend {
  private db: Database;
  private namespaceId: string;

  private constructor(db: Database, namespaceId: string) {
    this.db = db;
    this.namespaceId = namespaceId;
  }

  /**
   * Create and initialize a new BackendSqlite instance. This will
   * automatically run migrations on startup unless `runMigrations` is set to
   * false.
   * @param path - Database path
   * @param options - Backend options
   * @returns A connected backend instance
   * @throws {Error} Error connecting to the SQLite database
   */
  static connect(path: string, options?: BackendSqliteOptions): BackendSqlite {
    const { namespaceId, runMigrations } = {
      namespaceId: DEFAULT_NAMESPACE_ID,
      runMigrations: true,
      ...options,
    };

    let db: Database | undefined;
    try {
      db = newDatabase(path);

      if (runMigrations) {
        migrate(db);
      }

      return new BackendSqlite(db, namespaceId);
    } catch (error) {
      db?.close();
      throw wrapError(
        "SQLite backend failed to open database. Check the path is valid and writable.",
        error,
      );
    }
  }

  /* oxlint-disable typescript/require-await -- SQLite operations must finish synchronously, while this interface returns rejected promises on failure. */
  async upsertWorkflowSchedule(
    params: WorkflowScheduleDefinition,
  ): Promise<WorkflowSchedule> {
    const now = new Date();
    // safety: RETURNING selects the schedule columns defined by our migration.
    const row = this.db
      .prepare(
        `
      INSERT INTO workflow_schedules
        (namespace_id,id,workflow_name,input,cron,timezone,next_run_at,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(namespace_id,id) DO UPDATE SET
        workflow_name=excluded.workflow_name, input=excluded.input,
        cron=excluded.cron, timezone=excluded.timezone, updated_at=excluded.updated_at,
        next_run_at=CASE WHEN workflow_schedules.next_run_at IS NOT NULL
          AND (workflow_schedules.cron<>excluded.cron OR workflow_schedules.timezone<>excluded.timezone)
          THEN excluded.next_run_at ELSE workflow_schedules.next_run_at END
      RETURNING *
    `,
      )
      .get(
        this.namespaceId,
        params.id,
        params.workflowName,
        toJSON(params.input),
        params.cron,
        params.timezone,
        nextScheduleOccurrence(params, now).toISOString(),
        now.toISOString(),
        now.toISOString(),
      ) as WorkflowScheduleRow;
    return rowToWorkflowSchedule(row);
  }

  async getWorkflowSchedule(
    params: WorkflowScheduleIdParams,
  ): Promise<WorkflowSchedule | null> {
    // safety: SELECT reads a persisted schedule row.
    const row = this.db
      .prepare("SELECT * FROM workflow_schedules WHERE namespace_id=? AND id=?")
      .get(this.namespaceId, params.workflowScheduleId) as
      WorkflowScheduleRow | undefined;
    return row ? rowToWorkflowSchedule(row) : null;
  }

  async listWorkflowSchedules(
    params: PaginationOptions,
  ): Promise<PaginatedResponse<WorkflowSchedule>> {
    const cursor = decodeListCursor(params);
    const limit = params.limit ?? DEFAULT_PAGINATION_PAGE_SIZE;
    const values: Array<unknown> = [this.namespaceId];
    let where = "namespace_id=?";
    if (cursor) {
      where += ` AND (created_at,id) ${params.before ? "<" : ">"} (?,?)`;
      values.push(cursor.createdAt.toISOString(), cursor.id);
    }
    const order = params.before ? "DESC" : "ASC";
    // safety: SELECT reads schedule rows in cursor order.
    const rows = this.db
      .prepare(
        `SELECT * FROM workflow_schedules WHERE ${where}
      ORDER BY created_at ${order},id ${order} LIMIT ?`,
      )
      .all(...values, limit + 1) as Array<WorkflowScheduleRow>;
    return buildPaginatedResponse(
      rows.map((row) => rowToWorkflowSchedule(row)),
      limit,
      !!params.after,
      !!params.before,
    );
  }

  async pauseWorkflowSchedule(
    params: WorkflowScheduleIdParams & { paused: boolean },
  ): Promise<WorkflowSchedule> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // safety: SELECT reads the schedule while holding the writer lock.
      let row = this.db
        .prepare(
          "SELECT * FROM workflow_schedules WHERE namespace_id=? AND id=?",
        )
        .get(this.namespaceId, params.workflowScheduleId) as
        WorkflowScheduleRow | undefined;
      requireRow(row, "change schedule pause state");
      if ((row.next_run_at === null) !== params.paused) {
        const now = new Date();
        const next = params.paused ? null : nextScheduleOccurrence(row, now);
        // safety: the locked schedule exists and UPDATE returns its columns.
        row = this.db
          .prepare(
            `UPDATE workflow_schedules SET next_run_at=?,updated_at=?
          WHERE namespace_id=? AND id=? RETURNING *`,
          )
          .get(
            toISO(next),
            now.toISOString(),
            this.namespaceId,
            params.workflowScheduleId,
          ) as WorkflowScheduleRow;
      }
      this.db.exec("COMMIT");
      return rowToWorkflowSchedule(row);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async deleteWorkflowSchedule(
    params: WorkflowScheduleIdParams,
  ): Promise<void> {
    this.db
      .prepare("DELETE FROM workflow_schedules WHERE namespace_id=? AND id=?")
      .run(this.namespaceId, params.workflowScheduleId);
  }

  async enqueueScheduledRuns(
    params: EnqueueScheduledRunsParams,
  ): Promise<number> {
    const before = params.before.toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // safety: SELECT reads due schedules while holding the writer lock.
      const rows = this.db
        .prepare(
          `SELECT id,workflow_name,input,cron,timezone FROM workflow_schedules
        WHERE namespace_id=? AND next_run_at<=? ORDER BY next_run_at,id LIMIT ?`,
        )
        .all(this.namespaceId, before, params.limit) as Array<
        Pick<
          WorkflowScheduleRow,
          "id" | "workflow_name" | "input" | "cron" | "timezone"
        >
      >;
      const update = this.db
        .prepare(`UPDATE workflow_schedules SET next_run_at=?,updated_at=?
        WHERE namespace_id=? AND id=?`);
      const insert = this.db.prepare(`INSERT INTO workflow_runs
        (namespace_id,id,workflow_name,status,config,input,attempts,
         workflow_schedule_id,available_at,created_at,updated_at)
        VALUES (?,?,?,'pending','{}',?,0,?,?,?,?)`);
      for (const row of rows) {
        update.run(
          nextScheduleOccurrence(row, params.before).toISOString(),
          before,
          this.namespaceId,
          row.id,
        );
        const currentTime = now();
        insert.run(
          this.namespaceId,
          generateUUID(),
          row.workflow_name,
          row.input,
          row.id,
          before,
          currentTime,
          currentTime,
        );
      }
      this.db.exec("COMMIT");
      return rows.length;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  /* oxlint-enable typescript/require-await */

  // oxlint-disable-next-line typescript/require-await
  async stop(): Promise<void> {
    this.db.close();
  }

  createWorkflowRun(params: CreateWorkflowRunParams): Promise<WorkflowRun> {
    const { workflowName, idempotencyKey } = params;

    if (idempotencyKey === null) {
      return Promise.resolve(this.insertWorkflowRun(params));
    }

    try {
      this.db.exec("BEGIN IMMEDIATE");

      const existing = this.getWorkflowRunByIdempotencyKey(
        workflowName,
        idempotencyKey,
        new Date(Date.now() - DEFAULT_RUN_IDEMPOTENCY_PERIOD_MS),
      );
      if (existing) {
        this.db.exec("COMMIT");
        return Promise.resolve(existing);
      }

      const workflowRun = this.insertWorkflowRun(params);
      this.db.exec("COMMIT");
      return Promise.resolve(workflowRun);
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }

      return Promise.reject(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }

  // oxlint-disable-next-line typescript/require-await -- keep the transaction synchronous
  async rerunWorkflowRun(
    request: RerunWorkflowRunParams,
  ): Promise<WorkflowRun> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // safety: these queries select rows from the corresponding tables.
      const source = this.db
        .prepare(
          `
        SELECT * FROM "workflow_runs" WHERE "namespace_id" = ? AND "id" = ?
      `,
        )
        .get(this.namespaceId, request.workflowRunId) as
        WorkflowRunRow | undefined;
      // safety: the query selects step names, nullable indices, and statuses.
      const steps =
        request.fromStep === null
          ? []
          : (this.db
              .prepare(
                `
        SELECT "step_name", "step_index", "status" FROM "step_attempts"
        WHERE "namespace_id" = ? AND "workflow_run_id" = ?
      `,
              )
              .all(this.namespaceId, request.workflowRunId) as Array<
              Pick<StepAttemptRow, "step_name" | "step_index" | "status">
            >);
      const { params, stepIndex } = prepareWorkflowRerun(
        source ? rowToWorkflowRun(source) : null,
        request,
        steps.map((step) => ({
          stepName: step.step_name,
          stepIndex: step.step_index,
          // safety: backend transitions write domain status values.
          status: step.status as StepAttempt["status"],
        })),
      );
      const run = this.insertWorkflowRun(params);
      if (stepIndex !== null) {
        this.db
          .prepare(
            `
          INSERT INTO "step_attempts" (
            "namespace_id", "id", "workflow_run_id", "step_name", "step_index", "kind", "status",
            "config", "context", "output", "child_workflow_run_namespace_id", "child_workflow_run_id",
            "started_at", "finished_at", "created_at", "updated_at"
          )
          SELECT "namespace_id",
            lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' ||
              substr(hex(randomblob(2)), 2) || '-' || substr('89ab', (random() & 3) + 1, 1) ||
              substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
            ?, "step_name", "step_index", "kind", "status",
            "config", "context", "output", "child_workflow_run_namespace_id", "child_workflow_run_id",
            "started_at", "finished_at", "created_at", "updated_at"
          FROM "step_attempts"
          WHERE "namespace_id" = ? AND "workflow_run_id" = ?
            AND "status" IN ('completed', 'succeeded')
            AND "step_index" < ?
        `,
          )
          .run(run.id, this.namespaceId, request.workflowRunId, stepIndex);
      }
      this.db.exec("COMMIT");
      return run;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private insertWorkflowRun(params: CreateWorkflowRunParams): WorkflowRun {
    const id = generateUUID();
    const currentTime = now();
    const availableAt = params.availableAt
      ? toISO(params.availableAt)
      : currentTime;
    const parentStepAttemptNamespaceId =
      params.parentStepAttemptNamespaceId ?? null;
    const parentStepAttemptId = params.parentStepAttemptId ?? null;

    const stmt = this.db.prepare(`
      INSERT INTO "workflow_runs" (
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
      VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
    `);

    stmt.run(
      this.namespaceId,
      id,
      params.workflowName,
      params.version,
      params.idempotencyKey,
      toJSON(params.config),
      toJSON(params.context),
      toJSON(params.input),
      parentStepAttemptNamespaceId,
      parentStepAttemptId,
      availableAt,
      toISO(params.deadlineAt),
      currentTime,
      currentTime,
    );

    // safety: this query selects workflow_runs columns defined by our SQLite migrations.
    const row = this.db
      .prepare(
        `
      SELECT *
      FROM "workflow_runs"
      WHERE "namespace_id" = ? AND "id" = ?
      LIMIT 1
    `,
      )
      .get(this.namespaceId, id) as WorkflowRunRow | null | undefined;
    requireRow(row, "create workflow run");

    return rowToWorkflowRun(row);
  }

  private getWorkflowRunByIdempotencyKey(
    workflowName: string,
    idempotencyKey: string,
    createdAt: Date,
  ): WorkflowRun | null {
    const stmt = this.db.prepare(`
      SELECT *
      FROM "workflow_runs"
      WHERE "namespace_id" = ?
        AND "workflow_name" = ?
        AND "idempotency_key" = ?
        AND "created_at" >= ?
      ORDER BY "created_at" ASC, "id" ASC
      LIMIT 1
    `);

    // safety: this query selects workflow_runs columns defined by our SQLite migrations.
    const row = stmt.get(
      this.namespaceId,
      workflowName,
      idempotencyKey,
      toISO(createdAt),
    ) as WorkflowRunRow | null | undefined;
    return row ? rowToWorkflowRun(row) : null;
  }

  getWorkflowRun(params: GetWorkflowRunParams): Promise<WorkflowRun | null> {
    const stmt = this.db.prepare(`
      SELECT *
      FROM "workflow_runs"
      WHERE "namespace_id" = ? AND "id" = ?
      LIMIT 1
    `);

    // safety: this query selects workflow_runs columns defined by our SQLite migrations.
    const row = stmt.get(this.namespaceId, params.workflowRunId) as
      WorkflowRunRow | null | undefined;

    return Promise.resolve(row ? rowToWorkflowRun(row) : null);
  }

  sendSignal(params: SendSignalParams): Promise<SendSignalResult> {
    const currentTime = now();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (params.idempotencyKey !== null) {
        const existingStmt = this.db.prepare(`
          SELECT DISTINCT "workflow_run_id"
          FROM "workflow_signals"
          WHERE "namespace_id" = ? AND "signal" = ? AND "sender_idempotency_key" = ?
        `);
        // safety: the query selects these non-null text identifiers from the signal and step tables.
        const existing = existingStmt.all(
          this.namespaceId,
          params.signal,
          params.idempotencyKey,
        ) as Array<{ workflow_run_id: string }>;
        if (existing.length > 0) {
          this.db.exec("COMMIT");
          return Promise.resolve({
            workflowRunIds: existing.map((r) => r.workflow_run_id),
          });
        }
      }
      const waitersStmt = this.db.prepare(`
        SELECT sa."id", sa."workflow_run_id"
        FROM "workflow_runs" wr
        JOIN "step_attempts" sa
          ON sa."namespace_id" = wr."namespace_id"
          AND sa."workflow_run_id" = wr."id"
        WHERE sa."namespace_id" = ?
          AND sa."kind" = 'signal-wait'
          AND sa."status" = 'running'
          AND json_extract(sa."context", '$.signal') = ?
          AND wr."status" IN ('pending', 'running', 'sleeping')
      `);
      // safety: the query selects these non-null text identifiers from the signal and step tables.
      const waiters = waitersStmt.all(
        this.namespaceId,
        params.signal,
      ) as Array<{
        id: string;
        workflow_run_id: string;
      }>;

      if (waiters.length === 0) {
        this.db.exec("COMMIT");
        return Promise.resolve({ workflowRunIds: [] });
      }

      const insertStmt = this.db.prepare(`
        INSERT OR IGNORE INTO "workflow_signals" (
          "namespace_id", "id", "signal", "data",
          "sender_idempotency_key", "workflow_run_id",
          "step_attempt_id", "created_at"
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const deliveredRunIds = new Set<string>();
      for (const w of waiters) {
        const result = insertStmt.run(
          this.namespaceId,
          generateUUID(),
          params.signal,
          toJSON(params.data),
          params.idempotencyKey,
          w.workflow_run_id,
          w.id,
          currentTime,
        );
        if (result.changes > 0) {
          deliveredRunIds.add(w.workflow_run_id);
        }
      }

      if (deliveredRunIds.size === 0) {
        this.db.exec("COMMIT");
        return Promise.resolve({ workflowRunIds: [] });
      }

      // wake each waiting workflow run
      const runIds = [...deliveredRunIds];
      const wakeStmt = this.db.prepare(`
        UPDATE "workflow_runs"
        SET
          "available_at" = CASE
            WHEN "available_at" IS NULL OR "available_at" > ? THEN ?
            ELSE "available_at"
          END,
          "updated_at" = ?
        WHERE "namespace_id" = ?
          AND "id" = ?
          AND "status" IN ('pending', 'running', 'sleeping')
          AND "worker_id" IS NULL
      `);
      for (const runId of runIds) {
        wakeStmt.run(
          currentTime,
          currentTime,
          currentTime,
          this.namespaceId,
          runId,
        );
      }

      this.db.exec("COMMIT");
      return Promise.resolve({ workflowRunIds: runIds });
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getSignalDelivery(
    params: GetSignalDeliveryParams,
  ): Promise<JsonValue | undefined> {
    const stmt = this.db.prepare(`
      SELECT "data"
      FROM "workflow_signals"
      WHERE "namespace_id" = ? AND "step_attempt_id" = ?
      LIMIT 1
    `);
    // safety: the query selects the nullable JSON text column from the signal delivery.
    const row = stmt.get(this.namespaceId, params.stepAttemptId) as
      { data: string | null } | null | undefined;

    // oxlint-disable-next-line unicorn/no-useless-undefined
    if (!row) return Promise.resolve<JsonValue | undefined>(undefined);
    return Promise.resolve(fromJSON(row.data));
  }

  async claimWorkflowRun(
    params: ClaimWorkflowRunParams,
  ): Promise<WorkflowRun | null> {
    const currentTime = now();
    const newAvailableAt = addMilliseconds(currentTime, params.leaseDurationMs);

    // SQLite doesn't have SKIP LOCKED, so we need to handle claims differently
    this.db.exec("BEGIN IMMEDIATE");

    try {
      // 1. mark any deadline-expired workflow runs as failed
      const expireStmt = this.db.prepare(`
        UPDATE "workflow_runs"
        SET
          "status" = 'failed',
          "error" = ?,
          "worker_id" = NULL,
          "available_at" = NULL,
          "finished_at" = ?,
          "updated_at" = ?
        WHERE "namespace_id" = ?
          AND "status" IN ('pending', 'running', 'sleeping')
          AND "deadline_at" IS NOT NULL
          AND "deadline_at" <= ?
      `);

      expireStmt.run(
        toJSON({ message: "Workflow run deadline exceeded" }),
        currentTime,
        currentTime,
        this.namespaceId,
        currentTime,
      );

      // 2. find an available workflow run to claim
      const findStmt = this.db.prepare(`
        SELECT "id"
        FROM "workflow_runs"
        WHERE "namespace_id" = ?
          AND "status" IN ('pending', 'running', 'sleeping')
          AND "available_at" <= ?
          AND ("deadline_at" IS NULL OR "deadline_at" > ?)
        ORDER BY
          CASE WHEN "status" = 'pending' THEN 0 ELSE 1 END,
          "available_at",
          "created_at"
        LIMIT 1
      `);

      // safety: the query selects the workflow_runs non-null text id column, or returns no row.
      const candidate = findStmt.get(
        this.namespaceId,
        currentTime,
        currentTime,
      ) as { id: string } | null | undefined;

      if (!candidate) {
        this.db.exec("COMMIT");
        return null;
      }

      // 3. claim the workflow run
      const claimStmt = this.db.prepare(`
        UPDATE "workflow_runs"
        SET
          "status" = 'running',
          "attempts" = "attempts" + 1,
          "worker_id" = ?,
          "available_at" = ?,
          "started_at" = COALESCE("started_at", ?),
          "updated_at" = ?
        WHERE "id" = ?
          AND "namespace_id" = ?
      `);

      claimStmt.run(
        params.workerId,
        newAvailableAt,
        currentTime,
        currentTime,
        candidate.id,
        this.namespaceId,
      );

      this.db.exec("COMMIT");

      return await this.getWorkflowRun({ workflowRunId: candidate.id });
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async extendWorkflowRunLease(
    params: ExtendWorkflowRunLeaseParams,
  ): Promise<WorkflowRun> {
    const currentTime = now();
    const newAvailableAt = addMilliseconds(currentTime, params.leaseDurationMs);

    const stmt = this.db.prepare(`
      UPDATE "workflow_runs"
      SET
        "available_at" = ?,
        "updated_at" = ?
      WHERE ${RUNNING_WORKFLOW_RUN_OWNED_WHERE}
      RETURNING *
    `);

    // safety: this query selects workflow_runs columns defined by our SQLite migrations.
    const row = stmt.get(
      newAvailableAt,
      currentTime,
      ...this.runningWorkflowRunOwnedParams(params),
    ) as WorkflowRunRow | null | undefined;
    requireRow(row, "extend lease for workflow run");

    return await Promise.resolve(rowToWorkflowRun(row));
  }

  async sleepWorkflowRun(params: SleepWorkflowRunParams): Promise<WorkflowRun> {
    const currentTime = now();
    const resumeAt = toISO(params.availableAt);

    const stmt = this.db.prepare(`
      UPDATE "workflow_runs"
      SET
        "status" = 'running',
        "available_at" = CASE
          WHEN (
            EXISTS (
              SELECT 1
              FROM "step_attempts" sa
              JOIN "workflow_runs" child
                ON child."namespace_id" = sa."child_workflow_run_namespace_id"
                AND child."id" = sa."child_workflow_run_id"
              WHERE sa."namespace_id" = "workflow_runs"."namespace_id"
              AND sa."workflow_run_id" = "workflow_runs"."id"
              AND sa."kind" = 'workflow'
              AND sa."status" = 'running'
              AND child."status" IN ('completed', 'succeeded', 'failed', 'canceled')
            )
            OR EXISTS (
              SELECT 1
              FROM "step_attempts" sa
              JOIN "workflow_signals" ws
                ON ws."namespace_id" = sa."namespace_id"
                AND ws."step_attempt_id" = sa."id"
              WHERE sa."namespace_id" = "workflow_runs"."namespace_id"
              AND sa."workflow_run_id" = "workflow_runs"."id"
              AND sa."kind" = 'signal-wait'
              AND sa."status" = 'running'
            )
          ) AND ? > ? THEN ?
          ELSE ?
        END,
        "worker_id" = NULL,
        "updated_at" = ?
      WHERE "namespace_id" = ?
      AND "id" = ?
      AND "status" NOT IN ('succeeded', 'completed', 'failed', 'canceled')
      AND "worker_id" = ?
      RETURNING *
    `);

    // safety: this query selects workflow_runs columns defined by our SQLite migrations.
    const row = stmt.get(
      resumeAt,
      currentTime,
      currentTime,
      resumeAt,
      currentTime,
      this.namespaceId,
      params.workflowRunId,
      params.workerId,
    ) as WorkflowRunRow | null | undefined;
    requireRow(row, "sleep workflow run");

    return await Promise.resolve(rowToWorkflowRun(row));
  }

  async completeWorkflowRun(
    params: CompleteWorkflowRunParams,
  ): Promise<WorkflowRun> {
    const currentTime = now();

    const stmt = this.db.prepare(`
      UPDATE "workflow_runs"
      SET
        "status" = 'completed',
        "output" = ?,
        "error" = NULL,
        "worker_id" = ?,
        "available_at" = NULL,
        "finished_at" = ?,
        "updated_at" = ?
      WHERE ${RUNNING_WORKFLOW_RUN_OWNED_WHERE}
      RETURNING *
    `);

    // safety: this query selects workflow_runs columns defined by our SQLite migrations.
    const row = stmt.get(
      toJSON(params.output),
      params.workerId,
      currentTime,
      currentTime,
      ...this.runningWorkflowRunOwnedParams(params),
    ) as WorkflowRunRow | null | undefined;
    requireRow(row, "mark workflow run completed");

    const updated = rowToWorkflowRun(row);
    this.wakeParentWorkflowRun(updated);
    return await Promise.resolve(updated);
  }

  async failWorkflowRun(params: FailWorkflowRunParams): Promise<WorkflowRun> {
    const { workflowRunId, error } = params;
    const currentTime = new Date();
    const currentTimeIso = currentTime.toISOString();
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

    const stmt = this.db.prepare(`
      UPDATE "workflow_runs"
      SET
        "status" = ?,
        "available_at" = ?,
        "finished_at" = ?,
        "error" = ?,
        "worker_id" = NULL,
        "started_at" = NULL,
        "updated_at" = ?
      WHERE ${RUNNING_WORKFLOW_RUN_OWNED_WHERE}
      RETURNING *
    `);

    // safety: this query selects workflow_runs columns defined by our SQLite migrations.
    const row = stmt.get(
      failureUpdate.status,
      failureUpdate.availableAt?.toISOString() ?? null,
      failureUpdate.finishedAt?.toISOString() ?? null,
      toJSON(failureUpdate.error),
      currentTimeIso,
      ...this.runningWorkflowRunOwnedParams(params),
    ) as WorkflowRunRow | null | undefined;
    requireRow(row, "mark workflow run failed");
    const updated = rowToWorkflowRun(row);
    if (updated.status === "failed") {
      this.wakeParentWorkflowRun(updated);
    }
    return updated;
  }

  rescheduleWorkflowRunAfterFailedStepAttempt(
    params: RescheduleWorkflowRunAfterFailedStepAttemptParams,
  ): Promise<WorkflowRun> {
    const currentTime = now();

    const stmt = this.db.prepare(`
      UPDATE "workflow_runs"
      SET
        "status" = 'pending',
        "available_at" = ?,
        "finished_at" = NULL,
        "error" = ?,
        "worker_id" = NULL,
        "started_at" = NULL,
        "updated_at" = ?
      WHERE ${RUNNING_WORKFLOW_RUN_OWNED_WHERE}
      RETURNING *
    `);

    // safety: this query selects workflow_runs columns defined by our SQLite migrations.
    const row = stmt.get(
      toISO(params.availableAt),
      toJSON(params.error),
      currentTime,
      ...this.runningWorkflowRunOwnedParams(params),
    ) as WorkflowRunRow | null | undefined;
    if (!row) {
      return Promise.reject(
        new Error(
          "Failed to reschedule workflow run after failed step attempt",
        ),
      );
    }

    return Promise.resolve(rowToWorkflowRun(row));
  }

  async cancelWorkflowRun(
    params: CancelWorkflowRunParams,
  ): Promise<WorkflowRun> {
    const currentTime = now();

    const stmt = this.db.prepare(`
      UPDATE "workflow_runs"
      SET
        "status" = 'canceled',
        "worker_id" = NULL,
        "available_at" = NULL,
        "finished_at" = ?,
        "updated_at" = ?
      WHERE "namespace_id" = ?
      AND "id" = ?
      AND "status" IN ('pending', 'running', 'sleeping')
    `);

    const result = stmt.run(
      currentTime,
      currentTime,
      this.namespaceId,
      params.workflowRunId,
    );

    if (result.changes === 0) {
      // workflow may already be in a terminal state
      const existing = await this.getWorkflowRun({
        workflowRunId: params.workflowRunId,
      });
      return resolveCancelWorkflowRunConflict(params.workflowRunId, existing);
    }

    const updated = await this.getWorkflowRun({
      workflowRunId: params.workflowRunId,
    });
    requireRow(updated, "cancel workflow run");

    this.wakeParentWorkflowRun(updated);

    return updated;
  }

  /**
   * Return positional placeholders for {@link RUNNING_WORKFLOW_RUN_OWNED_WHERE}
   * in the order the fragment expects: namespace, run id, worker id.
   * @param params - Workflow run identity params
   * @returns Tuple of placeholder values
   */
  private runningWorkflowRunOwnedParams(
    params: Readonly<{ workflowRunId: string; workerId: string }>,
  ): [string, string, string] {
    return [this.namespaceId, params.workflowRunId, params.workerId];
  }

  /**
   * Return positional placeholders for {@link STEP_ATTEMPT_OWNED_WHERE}
   * in the order the fragment expects.
   * @param params - Step attempt identity params
   * @returns Tuple of placeholder values
   */
  private runningStepAttemptOwnedParams(
    params: Readonly<{
      workflowRunId: string;
      stepAttemptId: string;
      workerId: string;
    }>,
  ): [string, string, string, string, string, string] {
    return [
      this.namespaceId,
      params.workflowRunId,
      params.stepAttemptId,
      this.namespaceId,
      params.workflowRunId,
      params.workerId,
    ];
  }

  private wakeParentWorkflowRun(childWorkflowRun: Readonly<WorkflowRun>): void {
    if (
      !childWorkflowRun.parentStepAttemptNamespaceId ||
      !childWorkflowRun.parentStepAttemptId
    ) {
      return;
    }

    const currentTime = now();
    const stmt = this.db.prepare(`
      UPDATE "workflow_runs"
      SET
        "available_at" = CASE
          WHEN "available_at" IS NULL OR "available_at" > ? THEN ?
          ELSE "available_at"
        END,
        "updated_at" = ?
      WHERE "namespace_id" = ?
      AND "id" = (
        SELECT "workflow_run_id"
        FROM "step_attempts"
        WHERE "namespace_id" = ?
        AND "id" = ?
        AND "kind" = 'workflow'
        AND "status" = 'running'
        AND "child_workflow_run_namespace_id" = ?
        AND "child_workflow_run_id" = ?
        LIMIT 1
      )
      AND (
        "status" = 'sleeping'
        OR ("status" = 'running' AND "worker_id" IS NULL)
      )
    `);

    stmt.run(
      currentTime,
      currentTime,
      currentTime,
      childWorkflowRun.parentStepAttemptNamespaceId,
      childWorkflowRun.parentStepAttemptNamespaceId,
      childWorkflowRun.parentStepAttemptId,
      childWorkflowRun.namespaceId,
      childWorkflowRun.id,
    );
  }

  // oxlint-disable-next-line typescript/require-await
  async countWorkflowRuns(): Promise<WorkflowRunCounts> {
    const stmt = this.db.prepare(`
      SELECT "status", COUNT(*) AS "count"
      FROM "workflow_runs"
      WHERE "namespace_id" = ?
      GROUP BY "status"
    `);

    // safety: the grouped query returns the stored status and COUNT(*) as a numeric count.
    const rows = stmt.all(this.namespaceId) as Array<{
      status: string;
      count: number;
    }>;
    return toWorkflowRunCounts(rows);
  }

  listWorkflowRuns(
    params: ListWorkflowRunsParams,
  ): Promise<PaginatedResponse<WorkflowRun>> {
    const limit = params.limit ?? DEFAULT_PAGINATION_PAGE_SIZE;
    const { after, before } = params;
    const cursor = decodeListCursor(params);

    const conditions = ['"namespace_id" = ?'];
    const values: Array<unknown> = [this.namespaceId];

    if (params.status) {
      conditions.push(`"status" = ?`);
      values.push(params.status);
    }
    if (params.workflowName) {
      conditions.push(`"workflow_name" = ?`);
      values.push(params.workflowName);
    }
    if (params.version) {
      conditions.push(`"version" = ?`);
      values.push(params.version);
    }

    if (cursor) {
      const op = before ? ">" : "<";
      conditions.push(`("created_at", "id") ${op} (?, ?)`);
      values.push(cursor.createdAt.toISOString(), cursor.id);
    }

    const order = before ? "ASC" : "DESC";
    const stmt = this.db.prepare(`
      SELECT * FROM "workflow_runs"
      WHERE ${conditions.join(" AND ")}
      ORDER BY "created_at" ${order}, "id" ${order}
      LIMIT ?
    `);
    // safety: this query selects workflow_runs columns defined by our SQLite migrations.
    const rows = stmt.all(...values, limit + 1) as Array<WorkflowRunRow>;
    return Promise.resolve(
      buildPaginatedResponse(
        rows.map((row) => rowToWorkflowRun(row)),
        limit,
        !!after,
        !!before,
      ),
    );
  }

  listStepAttempts(
    params: ListStepAttemptsParams,
  ): Promise<PaginatedResponse<StepAttempt>> {
    const limit = params.limit ?? DEFAULT_PAGINATION_PAGE_SIZE;
    const { after, before } = params;
    const cursor = decodeListCursor(params);

    const conditions = ['"namespace_id" = ?', '"workflow_run_id" = ?'];
    const values: Array<unknown> = [this.namespaceId, params.workflowRunId];
    if (cursor) {
      const op = before ? "<" : ">";
      conditions.push(
        `("created_at", COALESCE("step_index", -1), "id") ${op} (?, ?, ?)`,
      );
      values.push(
        cursor.createdAt.toISOString(),
        cursor.stepIndex ?? -1,
        cursor.id,
      );
    }

    const order = before ? "DESC" : "ASC";
    const stmt = this.db.prepare(`
      SELECT * FROM "step_attempts"
      WHERE ${conditions.join(" AND ")}
      ORDER BY "created_at" ${order}, "step_index" ${order}, "id" ${order}
      LIMIT ?
    `);
    // safety: this query selects step_attempts columns defined by our SQLite migrations.
    const rows = stmt.all(...values, limit + 1) as Array<StepAttemptRow>;
    return Promise.resolve(
      buildPaginatedResponse(
        rows.map((row) => rowToStepAttempt(row)),
        limit,
        !!after,
        !!before,
      ),
    );
  }

  async createStepAttempt(
    params: CreateStepAttemptParams,
  ): Promise<StepAttempt> {
    const id = generateUUID();
    const currentTime = now();

    const stmt = this.db.prepare(`
      INSERT INTO "step_attempts" (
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
      SELECT ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?
      FROM "workflow_runs"
      WHERE ${RUNNING_WORKFLOW_RUN_OWNED_WHERE}
      RETURNING *
    `);

    // safety: this query selects step_attempts columns defined by our SQLite migrations.
    const row = stmt.get(
      this.namespaceId,
      id,
      params.workflowRunId,
      params.stepName,
      params.stepIndex ?? null,
      params.kind,
      toJSON(params.config),
      toJSON(params.context),
      currentTime,
      currentTime,
      currentTime,
      ...this.runningWorkflowRunOwnedParams(params),
    ) as StepAttemptRow | null | undefined;
    requireRow(row, "create step attempt");

    return await Promise.resolve(rowToStepAttempt(row));
  }

  async setStepAttemptChildWorkflowRun(
    params: SetStepAttemptChildWorkflowRunParams,
  ): Promise<StepAttempt> {
    const currentTime = now();

    const stmt = this.db.prepare(`
      UPDATE "step_attempts"
      SET
        "child_workflow_run_namespace_id" = ?,
        "child_workflow_run_id" = ?,
        "updated_at" = ?
      WHERE "status" = 'running'
      AND ${STEP_ATTEMPT_OWNED_WHERE}
      RETURNING *
    `);

    // safety: this query selects step_attempts columns defined by our SQLite migrations.
    const row = stmt.get(
      params.childWorkflowRunNamespaceId,
      params.childWorkflowRunId,
      currentTime,
      ...this.runningStepAttemptOwnedParams(params),
    ) as StepAttemptRow | null | undefined;
    requireRow(row, "set step attempt child workflow run");

    return await Promise.resolve(rowToStepAttempt(row));
  }

  getStepAttempt(params: GetStepAttemptParams): Promise<StepAttempt | null> {
    const stmt = this.db.prepare(`
      SELECT *
      FROM "step_attempts"
      WHERE "namespace_id" = ? AND "id" = ?
      LIMIT 1
    `);

    // safety: this query selects step_attempts columns defined by our SQLite migrations.
    const row = stmt.get(this.namespaceId, params.stepAttemptId) as
      StepAttemptRow | null | undefined;

    return Promise.resolve(row ? rowToStepAttempt(row) : null);
  }

  async completeStepAttempt(
    params: CompleteStepAttemptParams,
  ): Promise<StepAttempt> {
    const currentTime = now();

    const stmt = this.db.prepare(`
      UPDATE "step_attempts"
      SET
        "status" = 'completed',
        "output" = CASE
          WHEN "status" = 'running' THEN ?
          ELSE "output"
        END,
        "error" = NULL,
        "finished_at" = COALESCE("finished_at", ?),
        "updated_at" = CASE
          WHEN "status" = 'running' THEN ?
          ELSE "updated_at"
        END
      WHERE "status" IN ('running', 'completed')
      AND ${STEP_ATTEMPT_OWNED_WHERE}
      RETURNING *
    `);

    // safety: this query selects step_attempts columns defined by our SQLite migrations.
    const row = stmt.get(
      toJSON(params.output),
      currentTime,
      currentTime,
      ...this.runningStepAttemptOwnedParams(params),
    ) as StepAttemptRow | null | undefined;
    requireRow(row, "mark step attempt completed");

    return await Promise.resolve(rowToStepAttempt(row));
  }

  async failStepAttempt(params: FailStepAttemptParams): Promise<StepAttempt> {
    const currentTime = now();

    const stmt = this.db.prepare(`
      UPDATE "step_attempts"
      SET
        "status" = 'failed',
        "output" = NULL,
        "error" = CASE
          WHEN "status" = 'running' THEN ?
          ELSE "error"
        END,
        "finished_at" = COALESCE("finished_at", ?),
        "updated_at" = CASE
          WHEN "status" = 'running' THEN ?
          ELSE "updated_at"
        END
      WHERE "status" IN ('running', 'failed')
      AND ${STEP_ATTEMPT_OWNED_WHERE}
      RETURNING *
    `);

    // safety: this query selects step_attempts columns defined by our SQLite migrations.
    const row = stmt.get(
      toJSON(params.error),
      currentTime,
      currentTime,
      ...this.runningStepAttemptOwnedParams(params),
    ) as StepAttemptRow | null | undefined;
    requireRow(row, "mark step attempt failed");

    return await Promise.resolve(rowToStepAttempt(row));
  }
}

// Row types for SQLite results
interface WorkflowRunRow extends Record<string, SQLOutputValue> {
  workflow_schedule_id: string | null;
  namespace_id: string;
  id: string;
  workflow_name: string;
  version: string | null;
  status: string;
  idempotency_key: string | null;
  config: string;
  context: string | null;
  input: string | null;
  output: string | null;
  error: string | null;
  attempts: number;
  parent_step_attempt_namespace_id: string | null;
  parent_step_attempt_id: string | null;
  worker_id: string | null;
  available_at: string | null;
  deadline_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
}

interface StepAttemptRow extends Record<string, SQLOutputValue> {
  namespace_id: string;
  id: string;
  workflow_run_id: string;
  step_name: string;
  step_index: number | null;
  kind: string;
  status: string;
  config: string;
  context: string | null;
  output: string | null;
  error: string | null;
  child_workflow_run_namespace_id: string | null;
  child_workflow_run_id: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
}

// Conversion functions
interface ParsedRowFields {
  createdAt: Date;
  updatedAt: Date;
  config: Exclude<JsonValue, null>;
}

/**
 * Parse and validate the `created_at`, `updated_at`, and `config` fields
 * shared by workflow run and step attempt rows.
 * @param row - Row with timestamp and config columns
 * @returns Parsed createdAt/updatedAt dates and decoded config
 * @throws {Error} If any required field is missing
 */
function parseRequiredRowFields(
  row: Readonly<{ created_at: string; updated_at: string; config: string }>,
): ParsedRowFields {
  const createdAt = fromISO(row.created_at);
  const updatedAt = fromISO(row.updated_at);
  const config = fromJSON(row.config);

  if (!createdAt) throw new Error("createdAt is required");
  if (!updatedAt) throw new Error("updatedAt is required");
  if (config === null) throw new Error("config is required");

  return { createdAt, updatedAt, config };
}

/**
 * Convert a database row to a WorkflowRun.
 * @param row - Workflow run row
 * @returns Workflow run
 * @throws {Error} If required fields are missing
 */
function rowToWorkflowRun(row: WorkflowRunRow): WorkflowRun {
  const { createdAt, updatedAt, config } = parseRequiredRowFields(row);

  return {
    namespaceId: row.namespace_id,
    id: row.id,
    workflowName: row.workflow_name,
    workflowScheduleId: row.workflow_schedule_id,
    version: row.version,
    // safety: the status column is written by backend transitions using the domain status values.
    status: row.status as WorkflowRun["status"],
    idempotencyKey: row.idempotency_key,
    config,
    context: fromJSON(row.context),
    input: fromJSON(row.input),
    output: fromJSON(row.output),
    // safety: workflow failures are persisted from the serialized error contract.
    error: fromJSON(row.error) as WorkflowRun["error"],
    attempts: row.attempts,
    parentStepAttemptNamespaceId: row.parent_step_attempt_namespace_id,
    parentStepAttemptId: row.parent_step_attempt_id,
    workerId: row.worker_id,
    availableAt: fromISO(row.available_at),
    deadlineAt: fromISO(row.deadline_at),
    startedAt: fromISO(row.started_at),
    finishedAt: fromISO(row.finished_at),
    createdAt,
    updatedAt,
  };
}

/**
 * Convert a database row to a StepAttempt.
 * @param row - Step attempt row
 * @returns Step attempt
 * @throws {Error} If required fields are missing
 */
function rowToStepAttempt(row: StepAttemptRow): StepAttempt {
  const { createdAt, updatedAt, config } = parseRequiredRowFields(row);

  return {
    namespaceId: row.namespace_id,
    id: row.id,
    workflowRunId: row.workflow_run_id,
    stepName: row.step_name,
    stepIndex: row.step_index,
    // safety: the kind column is written from CreateStepAttemptParams.kind.
    kind: row.kind as StepAttempt["kind"],
    // safety: the status column is written by backend transitions using the domain status values.
    status: row.status as StepAttempt["status"],
    config,
    // safety: step context is persisted from StepAttemptContext and decoded here with the same contract.
    context: fromJSON(row.context) as StepAttempt["context"],
    output: fromJSON(row.output),
    error: fromJSON(row.error),
    childWorkflowRunNamespaceId: row.child_workflow_run_namespace_id,
    childWorkflowRunId: row.child_workflow_run_id,
    startedAt: fromISO(row.started_at),
    finishedAt: fromISO(row.finished_at),
    createdAt,
    updatedAt,
  };
}

interface WorkflowScheduleRow extends Record<string, SQLOutputValue> {
  namespace_id: string;
  id: string;
  workflow_name: string;
  input: string | null;
  cron: string;
  timezone: string;
  next_run_at: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Convert a SQLite row to a schedule.
 * @param row - Persisted schedule
 * @returns Schedule with parsed JSON and timestamps
 */
function rowToWorkflowSchedule(row: WorkflowScheduleRow): WorkflowSchedule {
  return {
    namespaceId: row.namespace_id,
    id: row.id,
    workflowName: row.workflow_name,
    input: fromJSON(row.input),
    cron: row.cron,
    timezone: row.timezone,
    nextRunAt: fromISO(row.next_run_at),
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}
