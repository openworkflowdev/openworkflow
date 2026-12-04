import { DEFAULT_RUN_IDEMPOTENCY_PERIOD_MS } from "../core/backend.js";
import {
  DEFAULT_WORKFLOW_RETRY_POLICY,
  defineWorkflowSpec,
} from "../core/workflow-definition.js";
import type { WorkflowRun } from "../core/workflow-run.js";
import { DEFAULT_SCHEMA, newPostgresMaxOne } from "../postgres/postgres.js";
import {
  createTestBackend,
  TEST_POSTGRES_URL as DEFAULT_POSTGRES_URL,
} from "../postgres/test-backend.testsuite.js";
import { createStubBackend } from "../testing/backend-stub.testsuite.js";
import { OpenWorkflow } from "./client.js";
import { type as arkType } from "arktype";
import { randomUUID } from "node:crypto";
import * as v from "valibot";
import { describe, expect, test, vi } from "vitest";
import {
  number as yupNumber,
  object as yupObject,
  string as yupString,
} from "yup";
import { z } from "zod";

describe("OpenWorkflow", () => {
  test("enqueues workflow runs via backend", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow({ name: "enqueue-test" }, noopFn);
    await workflow.run({ docUrl: "https://example.com" });

    const workerId = "enqueue-worker";
    const claimed = await backend.claimWorkflowRun({
      workerId,
      leaseDurationMs: 1000,
    });

    expect(claimed?.workflowName).toBe("enqueue-test");
    expect(claimed?.workerId).toBe(workerId);
    expect(claimed?.input).toEqual({ docUrl: "https://example.com" });
  });

  describe("schema validation", () => {
    describe("Zod schema", () => {
      const schema = z.object({
        userId: z.uuid(),
        count: z.number().int().positive(),
      });

      test("accepts valid input", async () => {
        const backend = await createTestBackend();
        const client = new OpenWorkflow({ backend });
        const workflow = client.defineWorkflow(
          { name: "schema-zod-valid", schema },
          noopFn,
        );

        const input = {
          userId: randomUUID(),
          count: 3,
        };
        const handle = await workflow.run(input);

        expect(handle.workflowRun.input).toEqual(input);

        await handle.cancel();
      });

      test("rejects invalid input", async () => {
        const backend = await createTestBackend();
        const client = new OpenWorkflow({ backend });
        const workflow = client.defineWorkflow(
          { name: "schema-zod-invalid", schema },
          noopFn,
        );

        await expect(
          workflow.run({ userId: "not-a-uuid", count: 0 }),
        ).rejects.toThrow();
      });
    });

    describe("ArkType schema", () => {
      const schema = arkType({
        name: "string",
        platform: "'android' | 'ios'",
      });

      test("accepts valid input", async () => {
        const backend = await createTestBackend();
        const client = new OpenWorkflow({ backend });
        const workflow = client.defineWorkflow(
          { name: "schema-arktype-valid", schema },
          noopFn,
        );

        const input = {
          name: "Riley",
          platform: "android",
        } as const;
        const handle = await workflow.run(input);

        expect(handle.workflowRun.input).toEqual(input);

        await handle.cancel();
      });

      test("rejects invalid input", async () => {
        const backend = await createTestBackend();
        const client = new OpenWorkflow({ backend });
        const workflow = client.defineWorkflow(
          { name: "schema-arktype-invalid", schema },
          noopFn,
        );

        await expect(
          // @ts-expect-error deliberately invalid input tests runtime validation
          workflow.run({ name: "Riley", platform: "web" }),
        ).rejects.toThrow();
      });
    });

    describe("Valibot schema", () => {
      const schema = v.object({
        key1: v.string(),
        key2: v.number(),
      });

      test("accepts valid input", async () => {
        const backend = await createTestBackend();
        const client = new OpenWorkflow({ backend });
        const workflow = client.defineWorkflow(
          { name: "schema-valibot-valid", schema },
          noopFn,
        );

        const input = {
          key1: "value",
          key2: 42,
        };
        const handle = await workflow.run(input);

        expect(handle.workflowRun.input).toEqual(input);

        await handle.cancel();
      });

      test("rejects invalid input", async () => {
        const backend = await createTestBackend();
        const client = new OpenWorkflow({ backend });
        const workflow = client.defineWorkflow(
          { name: "schema-valibot-invalid", schema },
          noopFn,
        );

        await expect(
          // @ts-expect-error deliberately invalid input tests runtime validation
          workflow.run({ key1: "value", key2: "oops" }),
        ).rejects.toThrow();
      });
    });

    describe("Yup schema", () => {
      const schema = yupObject({
        name: yupString().required(),
        age: yupNumber().required().integer().positive(),
      });

      test("accepts valid input", async () => {
        const backend = await createTestBackend();
        const client = new OpenWorkflow({ backend });
        const workflow = client.defineWorkflow(
          { name: "schema-yup-valid", schema },
          noopFn,
        );

        const input = {
          name: "Mona",
          age: 32,
        };
        const handle = await workflow.run(input);

        expect(handle.workflowRun.input).toEqual(input);

        await handle.cancel();
      });

      test("rejects invalid input", async () => {
        const backend = await createTestBackend();
        const client = new OpenWorkflow({ backend });
        const workflow = client.defineWorkflow(
          { name: "schema-yup-invalid", schema },
          noopFn,
        );

        await expect(
          workflow.run({ name: "Mona", age: -10 }),
        ).rejects.toThrow();
      });
    });
  });

  test("result resolves when workflow succeeds", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow({ name: "result-success" }, noopFn);
    const handle = await workflow.run({ value: 1 });

    const workerId = "test-worker";
    const claimed = await backend.claimWorkflowRun({
      workerId,
      leaseDurationMs: 1000,
    });

    expect(claimed).not.toBeNull();

    if (!claimed) throw new Error("workflow run was not claimed");

    await backend.completeWorkflowRun({
      workflowRunId: claimed.id,
      workerId,
      output: { ok: true },
    });

    // oxlint-disable-next-line typescript/no-confusing-void-expression
    const result = await handle.result();

    expect(result).toEqual({ ok: true });
  });

  test("result rejects when workflow fails", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow({ name: "result-failure" }, noopFn);
    await workflow.run({ value: 1 });

    const workerId = "test-worker";
    const claimed = await backend.claimWorkflowRun({
      workerId,
      leaseDurationMs: 1000,
    });

    expect(claimed).not.toBeNull();

    if (!claimed) throw new Error("workflow run was not claimed");

    // mark as failed (terminal by default)
    await backend.failWorkflowRun({
      workflowRunId: claimed.id,
      workerId,
      error: { message: "boom" },
      retryPolicy: DEFAULT_WORKFLOW_RETRY_POLICY,
    });

    const failedRun = await backend.getWorkflowRun({
      workflowRunId: claimed.id,
    });

    expect(failedRun?.status).toBe("failed");
    expect(failedRun?.error).toEqual({ message: "boom" });
  });

  test("result rejects when workflow run no longer exists", async () => {
    const workflowRun = createMockWorkflowRun({
      workflowName: "missing-result-run",
    });
    const backend = createStubBackend({
      createWorkflowRun: () => Promise.resolve(workflowRun),
      getWorkflowRun: () => Promise.resolve(null),
    });
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "missing-result-run" },
      noopFn,
    );
    const handle = await workflow.run({ value: 1 });

    await expect(handle.result()).rejects.toThrow(
      `Workflow run ${workflowRun.id} no longer exists`,
    );
  });

  test("result rejects when timeout is exceeded", async () => {
    const workflowRun = createMockWorkflowRun({
      workflowName: "result-timeout-run",
    });
    const backend = createStubBackend({
      createWorkflowRun: () => Promise.resolve(workflowRun),
      getWorkflowRun: () =>
        Promise.resolve({
          ...workflowRun,
          status: "pending" as const,
        }),
    });
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "result-timeout-run" },
      noopFn,
    );
    const handle = await workflow.run({ value: 1 });

    await expect(handle.result({ timeoutMs: -1 })).rejects.toThrow(
      `Timed out waiting for workflow run ${workflowRun.id} to finish`,
    );
  });

  test("result resolves when completion is observed after timeout", async () => {
    const workflowRun = createMockWorkflowRun({
      workflowName: "result-timeout-completed-run",
    });
    const backend = createStubBackend({
      createWorkflowRun: () => Promise.resolve(workflowRun),
      getWorkflowRun: () =>
        new Promise<WorkflowRun>((resolve) => {
          setTimeout(() => {
            resolve({
              ...workflowRun,
              status: "completed",
              output: { ok: true },
            });
          }, 50);
        }),
    });
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "result-timeout-completed-run" },
      noopFn,
    );
    const handle = await workflow.run({ value: 1 });

    // oxlint-disable-next-line typescript/no-confusing-void-expression
    const result = await handle.result({ timeoutMs: 10 });

    expect(result).toEqual({ ok: true });
  });

  test("result returns output when Date.now returns start + timeoutMs for completed run", async () => {
    const start = 1_000_000;
    const timeoutMs = 300;
    const workflowRun = createMockWorkflowRun({
      workflowName: "result-boundary-completed-run",
    });
    const backend = createStubBackend({
      createWorkflowRun: () => Promise.resolve(workflowRun),
      getWorkflowRun: () =>
        Promise.resolve({
          ...workflowRun,
          status: "completed" as const,
          output: { success: true },
        }),
    });
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "result-boundary-completed-run" },
      noopFn,
    );
    const handle = await workflow.run({ value: 1 });

    let callCount = 0;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      callCount++;
      return callCount === 1 ? start : start + timeoutMs;
    });

    try {
      // oxlint-disable-next-line typescript/no-confusing-void-expression
      const result = await handle.result({ timeoutMs });

      expect(result).toEqual({ success: true });
    } finally {
      dateSpy.mockRestore();
    }
  });

  test("result throws timeout error when Date.now returns start + timeoutMs + 1 for running run", async () => {
    const start = 1_000_000;
    const timeoutMs = 300;
    const workflowRun = createMockWorkflowRun({
      workflowName: "result-boundary-running-run",
    });
    const backend = createStubBackend({
      createWorkflowRun: () => Promise.resolve(workflowRun),
      getWorkflowRun: () =>
        Promise.resolve({
          ...workflowRun,
          status: "running" as const,
        }),
    });
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "result-boundary-running-run" },
      noopFn,
    );
    const handle = await workflow.run({ value: 1 });

    let callCount = 0;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      callCount++;
      return callCount === 1 ? start : start + timeoutMs + 1;
    });

    try {
      await expect(handle.result({ timeoutMs })).rejects.toThrow(
        `Timed out waiting for workflow run ${workflowRun.id} to finish`,
      );
    } finally {
      dateSpy.mockRestore();
    }
  });

  test("result throws workflow error when failed run is observed at timeout boundary", async () => {
    const start = 1_000_000;
    const timeoutMs = 300;
    const workflowRun = createMockWorkflowRun({
      workflowName: "result-boundary-failed-run",
    });
    const backend = createStubBackend({
      createWorkflowRun: () => Promise.resolve(workflowRun),
      getWorkflowRun: () =>
        Promise.resolve({
          ...workflowRun,
          status: "failed" as const,
          error: { message: "fatal error" },
        }),
    });
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "result-boundary-failed-run" },
      noopFn,
    );
    const handle = await workflow.run({ value: 1 });

    let callCount = 0;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      callCount++;
      return callCount === 1 ? start : start + timeoutMs + 1;
    });

    try {
      await expect(handle.result({ timeoutMs })).rejects.toThrow(
        `Workflow ${workflowRun.workflowName} failed: {"message":"fatal error"}`,
      );
    } finally {
      dateSpy.mockRestore();
    }
  });

  test("result throws canceled error when canceled run is observed at timeout boundary", async () => {
    const start = 1_000_000;
    const timeoutMs = 300;
    const workflowRun = createMockWorkflowRun({
      workflowName: "result-boundary-canceled-run",
    });
    const backend = createStubBackend({
      createWorkflowRun: () => Promise.resolve(workflowRun),
      getWorkflowRun: () =>
        Promise.resolve({
          ...workflowRun,
          status: "canceled" as const,
        }),
    });
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "result-boundary-canceled-run" },
      noopFn,
    );
    const handle = await workflow.run({ value: 1 });

    let callCount = 0;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      callCount++;
      return callCount === 1 ? start : start + timeoutMs + 1;
    });

    try {
      await expect(handle.result({ timeoutMs })).rejects.toThrow(
        `Workflow ${workflowRun.workflowName} was canceled`,
      );
    } finally {
      dateSpy.mockRestore();
    }
  });

  test("creates workflow run with deadline", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow({ name: "deadline-test" }, noopFn);
    const deadline = new Date(Date.now() + 60_000); // in 1 minute
    const handle = await workflow.run({ value: 1 }, { deadlineAt: deadline });

    expect(handle.workflowRun.deadlineAt).not.toBeNull();
    expect(handle.workflowRun.deadlineAt?.getTime()).toBe(deadline.getTime());
  });

  test("creates workflow run with availableAt", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "available-at-test" },
      noopFn,
    );
    const availableAt = new Date(Date.now() + 60_000); // in 1 minute
    const handle = await workflow.run({ value: 1 }, { availableAt });

    expect(handle.workflowRun.availableAt).not.toBeNull();
    expect(handle.workflowRun.availableAt?.getTime()).toBe(
      availableAt.getTime(),
    );
  });

  test("creates workflow run with availableAt duration", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "available-at-duration-test" },
      noopFn,
    );

    const start = Date.now();
    const handle = await workflow.run({ value: 1 }, { availableAt: "2s" });

    expect(handle.workflowRun.availableAt).not.toBeNull();

    if (!handle.workflowRun.availableAt) {
      throw new Error("availableAt should be set");
    }

    const delayMs = handle.workflowRun.availableAt.getTime() - start;

    expect(delayMs).toBeGreaterThanOrEqual(1900);
    expect(delayMs).toBeLessThanOrEqual(10_000);
  });

  test("throws for invalid availableAt duration", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "available-at-invalid-test" },
      noopFn,
    );

    await expect(
      // @ts-expect-error - invalid duration format
      workflow.run({ value: 1 }, { availableAt: "not-a-duration" }),
    ).rejects.toThrow('Invalid duration format: "not-a-duration"');
  });

  test("creates workflow run with version", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "versioned-test", version: "v2.0" },
      noopFn,
    );
    const handle = await workflow.run({ value: 1 });

    expect(handle.workflowRun.version).toBe("v2.0");
  });

  test("creates workflow run without version", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "unversioned-test" },
      noopFn,
    );
    const handle = await workflow.run({ value: 1 });

    expect(handle.workflowRun.version).toBeNull();
  });

  test("creates workflow run with idempotency key", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "idempotency-test" },
      noopFn,
    );
    const key = randomUUID();
    const handle = await workflow.run({ value: 1 }, { idempotencyKey: key });

    expect(handle.workflowRun.idempotencyKey).toBe(key);
  });

  test("reuses existing workflow run for same idempotency key", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "idempotency-dedupe-test" },
      noopFn,
    );
    const key = randomUUID();

    const first = await workflow.run({ value: 1 }, { idempotencyKey: key });
    const second = await workflow.run({ value: 2 }, { idempotencyKey: key });

    expect(second.workflowRun.id).toBe(first.workflowRun.id);
    expect(second.workflowRun.input).toEqual(first.workflowRun.input);
  });

  test("creates a new workflow run after the 24h idempotency window", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });
    const workflow = client.defineWorkflow(
      { name: "idempotency-expiration-test" },
      noopFn,
    );
    const key = randomUUID();

    const first = await workflow.run({ value: 1 }, { idempotencyKey: key });

    const staleCreatedAt = new Date(
      Date.now() - DEFAULT_RUN_IDEMPOTENCY_PERIOD_MS - 60_000,
    );
    const pg = newPostgresMaxOne(DEFAULT_POSTGRES_URL);
    try {
      const workflowRunsTable = pg`${pg(DEFAULT_SCHEMA)}.${pg("workflow_runs")}`;
      await pg`
        UPDATE ${workflowRunsTable}
        SET "created_at" = ${staleCreatedAt}
        WHERE "namespace_id" = ${first.workflowRun.namespaceId}
          AND "id" = ${first.workflowRun.id}
      `;
    } finally {
      await pg.end();
    }

    const second = await workflow.run({ value: 2 }, { idempotencyKey: key });

    expect(second.workflowRun.id).not.toBe(first.workflowRun.id);
  });

  test("cancels workflow run via handle", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow({ name: "cancel-test" }, noopFn);
    const handle = await workflow.run({ value: 1 });

    await handle.cancel();

    const workflowRun = await backend.getWorkflowRun({
      workflowRunId: handle.workflowRun.id,
    });

    expect(workflowRun?.status).toBe("canceled");
    expect(workflowRun?.finishedAt).not.toBeNull();
  });

  test("cancels workflow run via client by ID", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow({ name: "cancel-test" }, noopFn);
    const handle = await workflow.run({ value: 1 });

    await client.cancelWorkflowRun(handle.workflowRun.id);

    const workflowRun = await backend.getWorkflowRun({
      workflowRunId: handle.workflowRun.id,
    });

    expect(workflowRun?.status).toBe("canceled");
    expect(workflowRun?.finishedAt).not.toBeNull();
  });

  test("throws when canceling a non-existent workflow run", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const nonExistentId = randomUUID();

    await expect(client.cancelWorkflowRun(nonExistentId)).rejects.toThrow(
      `Workflow run ${nonExistentId} does not exist`,
    );
  });

  describe("defineWorkflowSpec / implementWorkflow API", () => {
    test("defineWorkflowSpec returns a spec that can be used to schedule runs", async () => {
      const backend = await createTestBackend();
      const client = new OpenWorkflow({ backend });

      const spec = defineWorkflowSpec({ name: "declare-test" });

      const handle = await client.runWorkflow(spec, { message: "hello" });

      expect(handle.workflowRun.workflowName).toBe("declare-test");

      await handle.cancel();
    });

    test("implementWorkflow registers the workflow for worker execution", async () => {
      const backend = await createTestBackend();
      const client = new OpenWorkflow({ backend });

      const spec = defineWorkflowSpec({ name: "implement-test" });
      client.implementWorkflow(spec, ({ input }) => {
        return { received: input };
      });

      const handle = await client.runWorkflow(spec, { data: 42 });
      const worker = client.newWorker();
      await worker.tick();

      const result = await handle.result();

      expect(result).toEqual({ received: { data: 42 } });
    });

    test("implementWorkflow throws when workflow is already registered", async () => {
      const backend = await createTestBackend();
      const client = new OpenWorkflow({ backend });

      const spec = defineWorkflowSpec({ name: "duplicate-test" });
      client.implementWorkflow(spec, noopFn);

      expect(() => {
        client.implementWorkflow(spec, noopFn);
      }).toThrow('Workflow "duplicate-test" is already registered');
    });

    test("implementWorkflow allows registering different versions of the same workflow", async () => {
      const backend = await createTestBackend();
      const client = new OpenWorkflow({ backend });

      const specV1 = defineWorkflowSpec({
        name: "multi-version",
        version: "v1",
      });
      const specV2 = defineWorkflowSpec({
        name: "multi-version",
        version: "v2",
      });

      client.implementWorkflow(specV1, noopFn);
      client.implementWorkflow(specV2, noopFn);

      const handleV1 = await client.runWorkflow(specV1);
      const handleV2 = await client.runWorkflow(specV2);

      expect(handleV1.workflowRun.version).toBe("v1");
      expect(handleV2.workflowRun.version).toBe("v2");

      await handleV1.cancel();
      await handleV2.cancel();
    });

    test("implementWorkflow throws for same name+version combination", async () => {
      const backend = await createTestBackend();
      const client = new OpenWorkflow({ backend });

      const spec1 = defineWorkflowSpec({
        name: "version-duplicate",
        version: "v1",
      });
      const spec2 = defineWorkflowSpec({
        name: "version-duplicate",
        version: "v1",
      });

      client.implementWorkflow(spec1, noopFn);

      expect(() => {
        client.implementWorkflow(spec2, noopFn);
      }).toThrow(
        'Workflow "version-duplicate" (version: v1) is already registered',
      );
    });

    test("defineWorkflowSpec with schema validates input on runWorkflow", async () => {
      const backend = await createTestBackend();
      const client = new OpenWorkflow({ backend });

      const schema = z.object({
        email: z.email(),
      });
      const spec = defineWorkflowSpec({
        name: "declare-schema-test",
        schema,
      });

      const handle = await client.runWorkflow(spec, {
        email: "test@example.com",
      });
      await handle.cancel();

      await expect(
        client.runWorkflow(spec, { email: "not-an-email" }),
      ).rejects.toThrow();
    });

    test("defineWorkflowSpec with version sets version on workflow run", async () => {
      const backend = await createTestBackend();
      const client = new OpenWorkflow({ backend });

      const spec = defineWorkflowSpec({
        name: "declare-version-test",
        version: "v1.2.3",
      });

      const handle = await client.runWorkflow(spec);

      expect(handle.workflowRun.version).toBe("v1.2.3");

      await handle.cancel();
    });

    test("defineWorkflow defines a workflow", async () => {
      const backend = await createTestBackend();
      const client = new OpenWorkflow({ backend });

      const workflow = client.defineWorkflow<
        { n: number },
        { doubled: number }
      >({ name: "define-wrap-test" }, ({ input }) => ({
        doubled: input.n * 2,
      }));

      const handle = await workflow.run({ n: 21 });
      const worker = client.newWorker();
      await worker.tick();

      const result = await handle.result();

      expect(result).toEqual({ doubled: 42 });
    });
  });
});

function createMockWorkflowRun(
  overrides: Partial<WorkflowRun> = {},
): WorkflowRun {
  const currentTime = new Date();
  return {
    workflowScheduleId: null,
    namespaceId: randomUUID(),
    id: randomUUID(),
    workflowName: "mock-workflow",
    version: null,
    status: "pending",
    idempotencyKey: null,
    config: {},
    context: null,
    input: null,
    output: null,
    error: null,
    attempts: 0,
    parentStepAttemptNamespaceId: null,
    parentStepAttemptId: null,
    workerId: null,
    availableAt: currentTime,
    deadlineAt: null,
    startedAt: null,
    finishedAt: null,
    createdAt: currentTime,
    updatedAt: currentTime,
    ...overrides,
  };
}

async function noopFn() {
  // no-op
}
