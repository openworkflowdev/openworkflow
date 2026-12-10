import { Database, migrate, migrations, newDatabase } from "./sqlite.js";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

// Helper to get the current migration version (exported for testing)
// Note: This function exists in sqlite.ts but isn't exported, so we'll
// test it indirectly through migrate() and by checking the migrations table
function getMigrationVersion(db: Database): number {
  const existsStmt = db.prepare(`
    SELECT COUNT(*) as count
    FROM sqlite_master
    WHERE type = 'table' AND name = 'openworkflow_migrations'
  `);
  // safety: COUNT(*) returns a numeric count column for this query.
  const existsResult = existsStmt.get() as { count: number } | null | undefined;
  if (!existsResult || existsResult.count === 0) return -1;

  const versionStmt = db.prepare(
    `SELECT MAX("version") AS "version" FROM "openworkflow_migrations";`,
  );
  // safety: MAX(version) returns an integer, or null when the migration table is empty.
  const versionResult = versionStmt.get() as
    { version: number | null } | null | undefined;
  return versionResult?.version ?? -1;
}

describe("sqlite", () => {
  let db: Database;
  let dbPath: string;

  beforeEach(() => {
    // Use a unique file path for each test to ensure isolation
    dbPath = path.join(tmpdir(), `test_${randomUUID()}.db`);
    db = newDatabase(dbPath);
  });

  afterEach(() => {
    db.close();
    const walPath = `${dbPath}-wal`;
    const shmPath = `${dbPath}-shm`;
    // clean up the test database, WAL, and SHM files if they exist
    if (existsSync(dbPath)) {
      unlinkSync(dbPath);
    }
    if (existsSync(walPath)) {
      unlinkSync(walPath);
    }
    if (existsSync(shmPath)) {
      unlinkSync(shmPath);
    }
  });

  // a bit of a hacky test, but needed since vitest still loads requires even
  // though the package is type:module
  test("newDatabase does not depend on global require", () => {
    // safety: the test temporarily removes the optional global require binding and restores it afterward.
    const globals = globalThis as { require?: unknown };
    const originalRequire = globals.require;

    try {
      globals.require = undefined;
      const tempDb = newDatabase(":memory:");
      try {
        // safety: SELECT 1 AS value always returns one row with a numeric value.
        const result = tempDb.prepare("SELECT 1 AS value;").get() as {
          value: number;
        };

        expect(result.value).toBe(1);
      } finally {
        tempDb.close();
      }
    } finally {
      if (originalRequire === undefined) {
        delete globals.require;
      } else {
        globals.require = originalRequire;
      }
    }
  });

  describe("migrations()", () => {
    test("returns migration SQL statements with correct table names", () => {
      const migs = migrations();

      expect(migs.length).toBeGreaterThan(0);

      // Check that migrations reference the openworkflow_migrations table
      for (const mig of migs) {
        expect(mig).toContain("openworkflow_migrations");
      }

      // Verify first migration creates the migrations table
      expect(migs[0]).toContain(
        'CREATE TABLE IF NOT EXISTS "openworkflow_migrations"',
      );
      expect(migs[0]).toContain('"version"');
    });

    test("migrations create workflow_runs and step_attempts tables", () => {
      const migs = migrations();

      // Migration 1 should create workflow_runs and step_attempts
      const migration1 = migs[1];

      expect(migration1).toContain(
        'CREATE TABLE IF NOT EXISTS "workflow_runs"',
      );
      expect(migration1).toContain(
        'CREATE TABLE IF NOT EXISTS "step_attempts"',
      );
    });
  });

  describe("migrate()", () => {
    test("runs database migrations idempotently", () => {
      // First migration
      migrate(db);
      const version1 = getMigrationVersion(db);

      expect(version1).toBeGreaterThanOrEqual(0);

      // Second migration - should not cause errors
      migrate(db);
      const version2 = getMigrationVersion(db);

      expect(version2).toBe(version1); // Version should not change

      // Third migration - should still work
      migrate(db);
      const version3 = getMigrationVersion(db);

      expect(version3).toBe(version1);
    });

    test("tracks migration versions correctly", () => {
      // Before migration, version should be -1 (table doesn't exist)
      let version = getMigrationVersion(db);

      expect(version).toBe(-1);

      // After migration, version should be the latest migration version
      migrate(db);
      version = getMigrationVersion(db);

      const allMigrations = migrations();
      const expectedLatestVersion = allMigrations.length - 1;

      expect(version).toBe(expectedLatestVersion);
    });

    test("treats empty migrations table as no applied version", () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS "openworkflow_migrations" (
          "version" INTEGER NOT NULL PRIMARY KEY
        );
      `);

      migrate(db);

      const allMigrations = migrations();
      const expectedLatestVersion = allMigrations.length - 1;

      expect(getMigrationVersion(db)).toBe(expectedLatestVersion);
    });

    test("applies migrations incrementally", () => {
      // Create the migrations table manually with version 0
      db.exec(`
        CREATE TABLE IF NOT EXISTS "openworkflow_migrations" (
          "version" INTEGER NOT NULL PRIMARY KEY
        );
        INSERT OR IGNORE INTO "openworkflow_migrations" ("version")
        VALUES (0);
      `);

      let version = getMigrationVersion(db);

      expect(version).toBe(0);

      // Run migrate - should apply remaining migrations
      migrate(db);
      version = getMigrationVersion(db);

      const allMigrations = migrations();
      const expectedLatestVersion = allMigrations.length - 1;

      expect(version).toBe(expectedLatestVersion);
    });

    test("rolls back the whole pending upgrade before retrying", () => {
      db.exec("PRAGMA busy_timeout = 1234");
      for (const sql of migrations().slice(0, 5)) db.exec(sql);
      db.exec("ALTER TABLE step_attempts ADD COLUMN step_index INTEGER");

      expect(() => {
        migrate(db);
      }).toThrow(/duplicate column/i);
      expect(getMigrationVersion(db)).toBe(4);
      expect(db.prepare("PRAGMA busy_timeout").get()).toEqual({
        timeout: 1234,
      });
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE name = 'workflow_signals'",
          )
          .all(),
      ).toEqual([]);

      db.exec("ALTER TABLE step_attempts DROP COLUMN step_index");
      migrate(db);

      expect(getMigrationVersion(db)).toBe(migrations().length - 1);
    });

    test.each(["pending", "current"])(
      "coordinates %s migrations across processes",
      async (state) => {
        if (state === "current") migrate(db);
        db.exec("BEGIN IMMEDIATE");
        const script = `
        import { newDatabase, migrate } from ${JSON.stringify(new URL("sqlite.ts", import.meta.url).href)};
        const db = newDatabase(${JSON.stringify(dbPath)});
        db.exec("PRAGMA busy_timeout = 1");
        process.stdout.write("ready");
        try {
          migrate(db);
          if (db.prepare("PRAGMA busy_timeout").get().timeout !== 1) {
            throw new Error("Migration changed the database's write timeout");
          }
        } finally { db.close(); }
      `;
        const args = process.versions["bun"]
          ? ["--eval", script]
          : ["--import", "tsx", "--input-type=module", "--eval", script];
        const workers = Array.from({ length: 2 }, () => {
          const child = spawn(process.execPath, args, {
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stderr = "";
          child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
            stderr += chunk;
          });
          const completed = new Promise<void>((resolve, reject) => {
            child.once("error", reject);
            child.once("exit", (code) => {
              if (code === 0) resolve();
              else
                reject(
                  new Error(
                    `Migration process exited ${String(code)}: ${stderr}`,
                  ),
                );
            });
          });
          const ready = Promise.race([
            once(child.stdout, "data"),
            completed.then(() => {
              throw new Error("Migration process exited before becoming ready");
            }),
          ]);
          return { child, completed, ready };
        });
        try {
          await Promise.all(workers.map((worker) => worker.ready));
          // A current schema must finish while the existing writer still holds its lock.
          await (state === "current"
            ? Promise.all(workers.map((worker) => worker.completed))
            : setTimeout(100));
          db.exec("COMMIT");
          await Promise.all(workers.map((worker) => worker.completed));

          expect(getMigrationVersion(db)).toBe(migrations().length - 1);
        } finally {
          try {
            db.exec("ROLLBACK");
          } catch {
            /* The writer lock was already released. */
          }
          for (const worker of workers) worker.child.kill();
          await Promise.allSettled(workers.map((worker) => worker.completed));
        }
      },
    );

    test("creates all required tables after migration", () => {
      migrate(db);

      // Check that migrations table exists
      // safety: COUNT(*) returns a numeric count column for this query.
      const migrationsCheck = db
        .prepare(
          `
        SELECT COUNT(*) as count
        FROM sqlite_master
        WHERE type = 'table' AND name = 'openworkflow_migrations'
      `,
        )
        .get() as { count: number };

      expect(migrationsCheck.count).toBe(1);

      // Check that workflow_runs table exists
      // safety: COUNT(*) returns a numeric count column for this query.
      const workflowRunsCheck = db
        .prepare(
          `
        SELECT COUNT(*) as count
        FROM sqlite_master
        WHERE type = 'table' AND name = 'workflow_runs'
      `,
        )
        .get() as { count: number };

      expect(workflowRunsCheck.count).toBe(1);

      // Check that step_attempts table exists
      // safety: COUNT(*) returns a numeric count column for this query.
      const stepAttemptsCheck = db
        .prepare(
          `
        SELECT COUNT(*) as count
        FROM sqlite_master
        WHERE type = 'table' AND name = 'step_attempts'
      `,
        )
        .get() as { count: number };

      expect(stepAttemptsCheck.count).toBe(1);
    });
  });

  describe("migration version tracking", () => {
    test("migrations table stores version numbers correctly", () => {
      migrate(db);

      const versionStmt = db.prepare(
        `SELECT "version" FROM "openworkflow_migrations" ORDER BY "version";`,
      );
      // safety: the migration table stores integer versions, and this query selects that column.
      const versions = versionStmt.all() as Array<{ version: number }>;

      // Should have all migration versions from 0 to latest
      const allMigrations = migrations();
      const expectedLatestVersion = allMigrations.length - 1;

      expect(versions).toHaveLength(expectedLatestVersion + 1);

      for (let i = 0; i <= expectedLatestVersion; i++) {
        const version = versions[i];

        expect(version).toBeDefined();
        expect(version?.version).toBe(i);
      }
    });

    test("migrations can be run multiple times safely with INSERT OR IGNORE", () => {
      migrate(db);
      const versionAfterFirst = getMigrationVersion(db);

      // Run migrations again
      migrate(db);
      const versionAfterSecond = getMigrationVersion(db);

      expect(versionAfterSecond).toBe(versionAfterFirst);

      // Check that version entries aren't duplicated
      const versionStmt = db.prepare(
        `SELECT COUNT(*) as count FROM "openworkflow_migrations";`,
      );
      // safety: COUNT(*) returns a numeric count column for this query.
      const countResult = versionStmt.get() as { count: number };
      const allMigrations = migrations();
      const expectedCount = allMigrations.length;

      expect(countResult.count).toBe(expectedCount);
    });
  });
});
