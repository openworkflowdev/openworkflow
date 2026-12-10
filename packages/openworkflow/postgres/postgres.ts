import {
  MIGRATION_WAIT_TIMEOUT_MS,
  pendingStatements,
} from "../core/migration.js";
import { setTimeout } from "node:timers/promises";
import postgres from "postgres";

export const DEFAULT_POSTGRES_URL =
  "postgresql://postgres:postgres@localhost:5432/postgres";

// The default schema to use for OpenWorkflow data.
export const DEFAULT_SCHEMA = "openworkflow";

export type Postgres = ReturnType<typeof postgres>;
export type PostgresOptions = Parameters<typeof postgres>[1];
export type PostgresFragment = postgres.Fragment;

const SCHEMA_NAME_PATTERN = /^[a-zA-Z_]\w*$/;
const MAX_POSTGRES_IDENTIFIER_BYTES = 63;

/**
 * newPostgres creates a new Postgres client.
 * @param url - Database connection URL
 * @param options - Postgres client options
 * @returns A Postgres client
 */
export function newPostgres(url: string, options?: PostgresOptions) {
  return postgres(url, {
    ...options,
    transform: {
      column: {
        from: postgres.toCamel,
      },
    },
  });
}

/**
 * newPostgresMaxOne creates a new Postgres client with a maximum pool size of
 * one, which is useful for migrations.
 * @param url - Database connection URL
 * @param options - Postgres client options
 * @returns A Postgres client
 */
export function newPostgresMaxOne(url: string, options?: PostgresOptions) {
  return newPostgres(url, { ...options, max: 1 });
}

/**
 * migrations returns the list of migration SQL statements.
 * Use -- statement-breakpoint to separate SQL batches that must run
 * independently. CREATE INDEX CONCURRENTLY needs its own batch outside
 * BEGIN/COMMIT. Keep each version insert last, after all of that migration's
 * changes succeed. Keep additions compatible with running releases. Remove or
 * change existing columns only after workers that depend on them have retired.
 * @param schema - Schema name
 * @returns Migration SQL statements
 */
export function migrations(schema: string): Array<string> {
  assertValidSchemaName(schema);
  const quotedSchema = quoteIdentifier(schema);

  return [
    // 0 - init
    `BEGIN;

    CREATE SCHEMA IF NOT EXISTS ${quotedSchema};

    CREATE TABLE IF NOT EXISTS ${quotedSchema}."openworkflow_migrations" (
      "version" BIGINT NOT NULL PRIMARY KEY
    );

    INSERT INTO ${quotedSchema}."openworkflow_migrations" ("version")
    VALUES (0)
    ON CONFLICT DO NOTHING;

    COMMIT;`,

    // 1 - add workflow_runs and step_attempts tables
    `BEGIN;

    CREATE TABLE IF NOT EXISTS ${quotedSchema}."workflow_runs" (
      "namespace_id" TEXT NOT NULL,
      "id" TEXT NOT NULL,
      --
      "workflow_name" TEXT NOT NULL,
      "version" TEXT,
      "status" TEXT NOT NULL,
      "idempotency_key" TEXT,
      "config" JSONB NOT NULL,
      "context" JSONB,
      "input" JSONB,
      "output" JSONB,
      "error" JSONB,
      -- Attempts count retries of one workflow run, not a global sequence.
      -- squawk-ignore prefer-bigint-over-int
      "attempts" INTEGER NOT NULL,
      "parent_step_attempt_namespace_id" TEXT,
      "parent_step_attempt_id" TEXT,
      "worker_id" TEXT,
      "available_at" TIMESTAMPTZ,
      "deadline_at" TIMESTAMPTZ,
      "started_at" TIMESTAMPTZ,
      "finished_at" TIMESTAMPTZ,
      "created_at" TIMESTAMPTZ NOT NULL,
      "updated_at" TIMESTAMPTZ NOT NULL,
      PRIMARY KEY ("namespace_id", "id")
    );

    CREATE TABLE IF NOT EXISTS ${quotedSchema}."step_attempts" (
      "namespace_id" TEXT NOT NULL,
      "id" TEXT NOT NULL,
      --
      "workflow_run_id" TEXT NOT NULL,
      "step_name" TEXT NOT NULL,
      "kind" TEXT NOT NULL,
      "status" TEXT NOT NULL,
      "config" JSONB NOT NULL,
      "context" JSONB,
      "output" JSONB,
      "error" JSONB,
      "child_workflow_run_namespace_id" TEXT,
      "child_workflow_run_id" TEXT,
      "started_at" TIMESTAMPTZ,
      "finished_at" TIMESTAMPTZ,
      "created_at" TIMESTAMPTZ NOT NULL,
      "updated_at" TIMESTAMPTZ NOT NULL,
      PRIMARY KEY ("namespace_id", "id")
    );

    INSERT INTO ${quotedSchema}."openworkflow_migrations" ("version")
    VALUES (1)
    ON CONFLICT DO NOTHING;
    
    COMMIT;`,

    // 2 - foreign keys
    `BEGIN;

    ALTER TABLE ${quotedSchema}."step_attempts"
    ADD CONSTRAINT "step_attempts_workflow_run_fk"
    FOREIGN KEY ("namespace_id", "workflow_run_id")
    REFERENCES ${quotedSchema}."workflow_runs" ("namespace_id", "id")
    ON DELETE CASCADE
    NOT VALID;

    ALTER TABLE ${quotedSchema}."workflow_runs"
    ADD CONSTRAINT "workflow_runs_parent_step_attempt_fk"
    FOREIGN KEY ("parent_step_attempt_namespace_id", "parent_step_attempt_id")
    REFERENCES ${quotedSchema}."step_attempts" ("namespace_id", "id")
    ON DELETE SET NULL
    NOT VALID;

    ALTER TABLE ${quotedSchema}."step_attempts"
    ADD CONSTRAINT "step_attempts_child_workflow_run_fk"
    FOREIGN KEY ("child_workflow_run_namespace_id", "child_workflow_run_id")
    REFERENCES ${quotedSchema}."workflow_runs" ("namespace_id", "id")
    ON DELETE SET NULL
    NOT VALID;

    INSERT INTO ${quotedSchema}."openworkflow_migrations" ("version")
    VALUES (2)
    ON CONFLICT DO NOTHING;

    COMMIT;`,

    // 3 - validate foreign keys
    `BEGIN;

    ALTER TABLE ${quotedSchema}."step_attempts"
    VALIDATE CONSTRAINT "step_attempts_workflow_run_fk";
    
    ALTER TABLE ${quotedSchema}."workflow_runs" VALIDATE CONSTRAINT
    "workflow_runs_parent_step_attempt_fk";

    ALTER TABLE ${quotedSchema}."step_attempts"
    VALIDATE CONSTRAINT "step_attempts_child_workflow_run_fk";

    INSERT INTO ${quotedSchema}."openworkflow_migrations" ("version")
    VALUES (3)
    ON CONFLICT DO NOTHING;

    COMMIT;`,

    // 4 - indexes
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS "workflow_runs_status_available_at_created_at_idx"
    ON ${quotedSchema}."workflow_runs" ("namespace_id", "status", "available_at", "created_at");

    -- statement-breakpoint
    CREATE INDEX CONCURRENTLY IF NOT EXISTS "workflow_runs_workflow_name_idempotency_key_created_at_idx"
    ON ${quotedSchema}."workflow_runs" ("namespace_id", "workflow_name", "idempotency_key", "created_at");

    -- statement-breakpoint
    CREATE INDEX CONCURRENTLY IF NOT EXISTS "workflow_runs_parent_step_idx"
    ON ${quotedSchema}."workflow_runs" ("parent_step_attempt_namespace_id", "parent_step_attempt_id")
    WHERE parent_step_attempt_namespace_id IS NOT NULL AND parent_step_attempt_id IS NOT NULL;

    -- statement-breakpoint
    CREATE INDEX CONCURRENTLY IF NOT EXISTS "workflow_runs_created_at_desc_idx"
    ON ${quotedSchema}."workflow_runs" ("namespace_id", "created_at" DESC);

    -- statement-breakpoint
    CREATE INDEX CONCURRENTLY IF NOT EXISTS "workflow_runs_status_created_at_desc_idx"
    ON ${quotedSchema}."workflow_runs" ("namespace_id", "status", "created_at" DESC);

    -- statement-breakpoint
    CREATE INDEX CONCURRENTLY IF NOT EXISTS "workflow_runs_workflow_name_status_created_at_desc_idx"
    ON ${quotedSchema}."workflow_runs" ("namespace_id", "workflow_name", "status", "created_at" DESC);

    -- statement-breakpoint
    CREATE INDEX CONCURRENTLY IF NOT EXISTS "step_attempts_workflow_run_created_at_idx"
    ON ${quotedSchema}."step_attempts" ("namespace_id", "workflow_run_id", "created_at");

    -- statement-breakpoint
    CREATE INDEX CONCURRENTLY IF NOT EXISTS "step_attempts_workflow_run_step_name_created_at_idx"
    ON ${quotedSchema}."step_attempts" ("namespace_id", "workflow_run_id", "step_name", "created_at");

    -- statement-breakpoint
    CREATE INDEX CONCURRENTLY IF NOT EXISTS "step_attempts_child_workflow_run_idx"
    ON ${quotedSchema}."step_attempts" ("child_workflow_run_namespace_id", "child_workflow_run_id")
    WHERE child_workflow_run_namespace_id IS NOT NULL AND child_workflow_run_id IS NOT NULL;

    -- statement-breakpoint
    BEGIN;

    INSERT INTO ${quotedSchema}."openworkflow_migrations"("version")
    VALUES (4)
    ON CONFLICT DO NOTHING;

    COMMIT;`,

    // 5 - workflow signals
    `BEGIN;

    CREATE TABLE IF NOT EXISTS ${quotedSchema}."workflow_signals" (
      "namespace_id" TEXT NOT NULL,
      "id" TEXT NOT NULL,
      --
      "signal" TEXT NOT NULL,
      "data" JSONB,
      "sender_idempotency_key" TEXT,
      "workflow_run_id" TEXT NOT NULL,
      "step_attempt_id" TEXT NOT NULL,
      "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY ("namespace_id", "id")
    );

    CREATE UNIQUE INDEX IF NOT EXISTS "workflow_signals_step_attempt_idx"
    ON ${quotedSchema}."workflow_signals" ("namespace_id", "step_attempt_id");

    CREATE INDEX IF NOT EXISTS "workflow_signals_idempotency_idx"
    ON ${quotedSchema}."workflow_signals" ("namespace_id", "signal", "sender_idempotency_key")
    WHERE "sender_idempotency_key" IS NOT NULL;

    COMMIT;

    -- statement-breakpoint
    CREATE INDEX CONCURRENTLY IF NOT EXISTS "step_attempts_signal_wait_idx"
    ON ${quotedSchema}."step_attempts" ("namespace_id", ("context"->>'signal'))
    WHERE "kind" = 'signal-wait' AND "status" = 'running';

    -- statement-breakpoint
    BEGIN;

    INSERT INTO ${quotedSchema}."openworkflow_migrations"("version")
    VALUES (5)
    ON CONFLICT DO NOTHING;

    COMMIT;`,

    // 6 - add step index to steps
    `BEGIN;

    ALTER TABLE ${quotedSchema}."step_attempts"

    -- step indexes are positions within one workflow run, int is big enough
    -- squawk-ignore prefer-bigint-over-int
    ADD COLUMN "step_index" INTEGER;

    INSERT INTO ${quotedSchema}."openworkflow_migrations" ("version")
    VALUES (6)
    ON CONFLICT DO NOTHING;

    COMMIT;`,

    // 7 - recurring schedules
    `BEGIN;
    ALTER TABLE ${quotedSchema}."workflow_runs"
      ADD COLUMN IF NOT EXISTS "workflow_schedule_id" TEXT;

    CREATE TABLE IF NOT EXISTS ${quotedSchema}."workflow_schedules" (
      "namespace_id" TEXT NOT NULL,
      "id" TEXT NOT NULL,
      --
      "workflow_name" TEXT NOT NULL,
      "input" JSONB,
      "cron" TEXT NOT NULL,
      "timezone" TEXT NOT NULL,
      "next_run_at" TIMESTAMPTZ,
      "created_at" TIMESTAMPTZ NOT NULL,
      "updated_at" TIMESTAMPTZ NOT NULL,
      PRIMARY KEY ("namespace_id", "id")
    );
    -- same transaction as new, empty table.
    -- squawk-ignore require-concurrent-index-creation
    CREATE INDEX IF NOT EXISTS "workflow_schedules_due_idx"
      ON ${quotedSchema}."workflow_schedules" ("namespace_id", "next_run_at", "id")
      WHERE "next_run_at" IS NOT NULL;
    -- same transaction as new, empty table.
    -- squawk-ignore require-concurrent-index-creation
    CREATE INDEX IF NOT EXISTS "workflow_schedules_created_at_idx"
      ON ${quotedSchema}."workflow_schedules" ("namespace_id", "created_at", "id");

    INSERT INTO ${quotedSchema}."openworkflow_migrations" ("version")
    VALUES (7) ON CONFLICT DO NOTHING;
    COMMIT;`,
  ];
}

// Bound table-lock waits and statement execution separately from the wait
// for another migrator to finish.
export const migrationSetup = `SET lock_timeout = '1s';
SET statement_timeout = '5min';`;

/**
 * Apply pending SQL batches, allowing one migrator per schema at a time.
 * SQL errors stop startup and propagate to the caller. The caller is responsible
 * for resolving the cause and retrying; this function does not repair indexes.
 * @param url - Database connection URL
 * @param schema - Schema name
 * @returns Promise resolved when migrations complete
 */
export async function migrate(url: string, schema: string) {
  assertValidSchemaName(schema);
  const connectionState = { disconnected: false };
  // The advisory lock belongs to one database session. Keep that session alive
  // for the entire migration, including gaps between SQL batches.
  const pg = newPostgresMaxOne(url, {
    // Only built-in types are needed. Skip the driver's type lookup, which can
    // reject outside the query promise if the connection closes during discovery.
    fetch_types: false,
    idle_timeout: 0,
    max_lifetime: 0,
    connection: { application_name: `openworkflow:migrate:${schema}` },
    onclose: () => {
      // Prevent reconnection: a replacement session would not own the lock.
      connectionState.disconnected = true;
      void pg.end({ timeout: 0 });
    },
  });

  try {
    await pg.unsafe(migrationSetup);
    // Poll instead of waiting inside a blocking SQL query. That query could hold
    // a snapshot that prevents the active migrator's concurrent index build
    // from finishing, leaving both migrators waiting on each other.
    const deadline = performance.now() + MIGRATION_WAIT_TIMEOUT_MS;
    for (;;) {
      if (connectionState.disconnected)
        throw new Error(`Migration connection closed for schema "${schema}"`);
      const [lock] = await pg<Array<{ acquired: boolean }>>`
        SELECT pg_try_advisory_lock(hashtextextended(${`openworkflow:migrations:${schema}`}, 0)) AS acquired`;
      if (lock?.acquired) break;
      if (performance.now() >= deadline) {
        throw new Error(
          `Timed out waiting for migrations in schema "${schema}"`,
        );
      }
      await setTimeout(100);
    }

    // Another startup may have applied migrations while we waited for the lock.
    const version = await getMigrationVersion(pg, schema);
    const statements = pendingStatements(migrations(schema), version);
    if (statements.length === 0) return;

    // An interrupted concurrent build can leave an index that exists but is invalid.
    // IF NOT EXISTS would skip it and let the migration be recorded as complete.
    // Report invalid indexes for manual resolution; do not drop or rebuild them.
    const invalidIndexes = await pg<Array<{ name: string }>>`
      SELECT c.relname AS name FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${schema} AND NOT i.indisvalid
      ORDER BY c.relname`;
    if (invalidIndexes.length > 0) {
      throw new Error(
        `Cannot migrate schema "${schema}" with invalid indexes: ${invalidIndexes.map((index) => index.name).join(", ")}. Resolve them before retrying.`,
      );
    }

    for (const sql of statements) {
      await pg.unsafe(sql);
    }
  } finally {
    // Closing releases the advisory lock and rolls back any unfinished transaction.
    await pg.end({ timeout: 0 });
  }
}

/**
 * dropSchema drops the specified schema from the database.
 * @param pg - Postgres client
 * @param schema - Schema name
 * @returns Promise resolved when the schema is dropped
 */
export async function dropSchema(pg: Postgres, schema: string) {
  assertValidSchemaName(schema);
  await pg.unsafe(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schema)} CASCADE;`);
}

/**
 * getMigrationVersion returns the current migration version of the database.
 * @param pg - Postgres client
 * @param schema - Schema name
 * @returns Current migration version
 */
async function getMigrationVersion(
  pg: Pick<Postgres, "unsafe">,
  schema: string,
): Promise<number> {
  assertValidSchemaName(schema);

  // check if migrations table exists
  const existsRes = await pg.unsafe<Array<{ exists: boolean }>>(
    `
    SELECT EXISTS (
      SELECT 1
      FROM information_schema.tables
      WHERE table_schema = $1
      AND table_name = 'openworkflow_migrations'
    )`,
    [schema],
  );
  if (!existsRes[0]?.exists) return -1;

  // get current version
  const quotedSchema = quoteIdentifier(schema);
  const currentVersionRes = await pg.unsafe<Array<{ version: string | null }>>(
    `SELECT MAX("version") AS "version" FROM ${quotedSchema}."openworkflow_migrations";`,
  );
  return Number(currentVersionRes[0]?.version ?? -1);
}

/**
 * assertValidSchemaName validates Postgres schema names used by OpenWorkflow.
 * @param schema - Schema name to validate
 * @throws {Error} If the schema name is not a valid Postgres identifier
 */
export function assertValidSchemaName(schema: string): void {
  if (!SCHEMA_NAME_PATTERN.test(schema)) {
    throw new Error(
      `Invalid schema name "${schema}". Use a Postgres identifier (letters, numbers, underscores; cannot start with a number).`,
    );
  }

  if (Buffer.byteLength(schema, "utf8") > MAX_POSTGRES_IDENTIFIER_BYTES) {
    throw new Error(
      `Invalid schema name "${schema}". Postgres identifiers must be at most ${String(MAX_POSTGRES_IDENTIFIER_BYTES)} bytes.`,
    );
  }
}

/**
 * quoteIdentifier returns a SQL-quoted identifier.
 * @param identifier - Identifier that has already been validated
 * @returns Quoted identifier
 */
function quoteIdentifier(identifier: string): string {
  return `"${identifier}"`;
}
