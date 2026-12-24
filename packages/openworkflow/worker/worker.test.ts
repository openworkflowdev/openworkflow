import { OpenWorkflow } from "../client/client.js";
import type { Backend } from "../core/backend.js";
import type { StepAttempt } from "../core/step-attempt.js";
import {
  DEFAULT_WORKFLOW_RETRY_POLICY,
  defineWorkflowSpec,
} from "../core/workflow-definition.js";
import type { WorkflowRun } from "../core/workflow-run.js";
import { createTestBackend } from "../postgres/test-backend.testsuite.js";
import { createStubBackend } from "../testing/backend-stub.testsuite.js";
import { Worker, resolveRetryPolicy } from "./worker.js";
import { randomUUID } from "node:crypto";
import { describe, expect, test, vi } from "vitest";

describe("Worker", () => {
  test("passes workflow input to handlers", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "context" },
      ({ input }) => input,
    );
    const worker = client.newWorker();

    const payload = { value: 10 };
    const handle = await workflow.run(payload);
    await worker.tick();

    const result = await handle.result();

    expect(result).toEqual(payload);
  });

  test("processes workflow runs to completion", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "process" },
      ({ input }: { input: { value: number } }) => input.value * 2,
    );
    const worker = client.newWorker();

    const handle = await workflow.run({ value: 21 });
    await worker.tick();

    const result = await handle.result();

    expect(result).toBe(42);
  });

  test("step.run auto-indexes duplicate names", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    let executionCount = 0;
    const workflow = client.defineWorkflow(
      { name: "cached-step" },
      async ({ step }) => {
        const first = await step.run({ name: "once" }, () => {
          executionCount++;
          return "value";
        });
        const second = await step.run({ name: "once" }, () => {
          executionCount++;
          return "second-value";
        });
        return { first, second };
      },
    );

    const worker = client.newWorker();

    const handle = await workflow.run();
    await worker.tick();

    const result = await handle.result();

    expect(result).toEqual({ first: "value", second: "second-value" });
    expect(executionCount).toBe(2);

    const steps = await backend.listStepAttempts({
      workflowRunId: handle.workflowRun.id,
      limit: 100,
    });
    const stepNames = steps.data
      .map((stepAttempt) => stepAttempt.stepName)
      .toSorted((a, b) => a.localeCompare(b));

    expect(stepNames).toEqual(["once", "once:1"]);
    expect(
      Object.fromEntries(
        steps.data.map((attempt) => [attempt.stepName, attempt.stepIndex]),
      ),
    ).toEqual({ once: 0, "once:1": 1 });
  });

  test("reschedules workflow when definition is missing", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflowRun = await backend.createWorkflowRun({
      workflowName: "missing",
      version: null,
      idempotencyKey: null,
      config: {},
      context: null,
      input: null,
      parentStepAttemptNamespaceId: null,
      parentStepAttemptId: null,
      availableAt: null,
      deadlineAt: null,
    });

    const worker = client.newWorker();
    await worker.tick();

    const updated = await backend.getWorkflowRun({
      workflowRunId: workflowRun.id,
    });

    expect(updated?.status).toBe("pending");
    expect(updated?.error).toEqual({
      message: 'Workflow "missing" is not registered',
    });
    expect(updated?.availableAt).not.toBeNull();
  });

  test("retries failed workflows when workflow retry policy allows it", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    let attemptCount = 0;

    const workflow = client.defineWorkflow(
      {
        name: "retry-test",
        retryPolicy: { maximumAttempts: 2 },
      },
      () => {
        attemptCount++;
        if (attemptCount < 2) {
          throw new Error(`Attempt ${String(attemptCount)} failed`);
        }
        return { success: true, attempts: attemptCount };
      },
    );

    const worker = client.newWorker();

    // run the workflow
    const handle = await workflow.run();

    // first attempt - will fail and reschedule
    await worker.tick();
    const firstAttempt = await waitForWorkflowRun(
      backend,
      handle.workflowRun.id,
      (run) => run.status === "pending",
      "first workflow attempt to be rescheduled",
    );

    expect(attemptCount).toBe(1);

    await sleepUntilAfter(firstAttempt.availableAt);

    // second attempt - will succeed
    await worker.tick();

    const result = await handle.result();

    expect(attemptCount).toBe(2);
    expect(result).toEqual({ success: true, attempts: 2 });
  });

  test("fails non-step workflow errors terminally by default", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    let attemptCount = 0;
    const workflow = client.defineWorkflow(
      { name: "default-workflow-retry-terminal" },
      () => {
        attemptCount++;
        throw new Error("always fails");
      },
    );

    const worker = client.newWorker();
    const handle = await workflow.run();

    await worker.tick();

    const failed = await waitForWorkflowRun(
      backend,
      handle.workflowRun.id,
      (run) => run.status === "failed",
      "workflow to fail",
    );

    expect(failed.status).toBe("failed");
    expect(failed.availableAt).toBeNull();
    expect(attemptCount).toBe(1);
  });

  test("tick is a no-op when no work is available", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    client.defineWorkflow({ name: "noop" }, () => null);
    const worker = client.newWorker();
    await worker.tick(); // no runs queued

    const workflowRuns = await backend.listWorkflowRuns({});

    expect(workflowRuns.data).toHaveLength(0);
  });

  test("handles step functions that return undefined", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "undefined-steps" },
      async ({ step }) => {
        await step.run({ name: "step-1" }, () => {
          return; // explicit undefined
        });
        await step.run({ name: "step-2" }, () => {
          // implicit undefined
        });
        return { success: true };
      },
    );

    const worker = client.newWorker();

    const handle = await workflow.run();
    await worker.tick();

    const result = await handle.result();

    expect(result).toEqual({ success: true });
  });

  test("executes steps synchronously within workflow", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const executionOrder: Array<string> = [];
    const workflow = client.defineWorkflow(
      { name: "sync-steps" },
      async ({ step }) => {
        executionOrder.push("start");
        await step.run({ name: "step1" }, () => {
          executionOrder.push("step1");
          return 1;
        });
        executionOrder.push("between");
        await step.run({ name: "step2" }, () => {
          executionOrder.push("step2");
          return 2;
        });
        executionOrder.push("end");
        return executionOrder;
      },
    );

    const worker = client.newWorker();

    const handle = await workflow.run();
    await worker.tick();

    const result = await handle.result();

    expect(result).toEqual(["start", "step1", "between", "step2", "end"]);
  });

  test("executes parallel steps with Promise.all", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const thirdRecorded = Promise.withResolvers<void>();
    const createStepAttempt = backend.createStepAttempt.bind(backend);
    vi.spyOn(backend, "createStepAttempt").mockImplementation(
      async (params) => {
        if (params.stepName === "step-a") await thirdRecorded.promise;
        const attempt = await createStepAttempt(params);
        if (params.stepName === "step-c") thirdRecorded.resolve();
        return attempt;
      },
    );

    const startedSteps = new Set<string>();
    let resolveAllStepsStarted: (() => void) | null = null;
    const allStepsStarted = new Promise<void>((resolve) => {
      resolveAllStepsStarted = resolve;
    });

    async function waitForParallelStepStart(stepName: string): Promise<void> {
      startedSteps.add(stepName);
      if (startedSteps.size === 3) {
        resolveAllStepsStarted?.();
      }
      await allStepsStarted;
    }

    const workflow = client.defineWorkflow(
      { name: "parallel" },
      async ({ step }) => {
        const [a, b, c] = await Promise.all([
          step.run({ name: "step-a" }, async () => {
            await waitForParallelStepStart("step-a");
            return "a";
          }),
          step.run({ name: "step-b" }, async () => {
            await waitForParallelStepStart("step-b");
            return "b";
          }),
          step.run({ name: "step-c" }, async () => {
            await waitForParallelStepStart("step-c");
            return "c";
          }),
        ]);
        return { a, b, c };
      },
    );

    const worker = client.newWorker();

    const handle = await workflow.run();
    await worker.tick();

    const result = await handle.result();

    expect(result).toEqual({ a: "a", b: "b", c: "c" });
    expect(startedSteps).toEqual(new Set(["step-a", "step-b", "step-c"]));

    const attempts = await backend.listStepAttempts({
      workflowRunId: handle.workflowRun.id,
    });

    expect(
      Object.fromEntries(
        attempts.data.map((attempt) => [attempt.stepName, attempt.stepIndex]),
      ),
    ).toEqual({ "step-a": 0, "step-b": 1, "step-c": 2 });
  });

  test("respects worker concurrency limit", { timeout: 15_000 }, async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow({ name: "concurrency-test" }, () => {
      return "done";
    });

    const worker = client.newWorker({ concurrency: 2 });

    // create 5 workflow runs, though only 2 (concurrency limit) should be
    // completed per tick
    const handles = await Promise.all([
      workflow.run(),
      workflow.run(),
      workflow.run(),
      workflow.run(),
      workflow.run(),
    ]);

    const claimedCount = await worker.tick();

    expect(claimedCount).toBe(2);

    await waitForCompletedWorkflowRunCount(
      backend,
      handles.map((handle) => handle.workflowRun.id),
      2,
    );

    let completed = 0;
    for (const handle of handles) {
      const run = await backend.getWorkflowRun({
        workflowRunId: handle.workflowRun.id,
      });
      if (run?.status === "completed") completed++;
    }

    expect(completed).toBe(2);
  });

  test("worker starts, processes work, and stops gracefully", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow({ name: "lifecycle" }, () => {
      return "complete";
    });

    const worker = client.newWorker();

    await worker.start();
    const handle = await workflow.run();
    try {
      await waitForWorkflowRun(
        backend,
        handle.workflowRun.id,
        (run) => run.status === "completed",
        "started worker to complete the workflow",
      );

      const result = await handle.result();

      expect(result).toBe("complete");
    } finally {
      await worker.stop();
    }
  });

  test("recovers from crashes during parallel step execution", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    let attemptCount = 0;

    const workflow = client.defineWorkflow(
      { name: "crash-recovery" },
      async ({ step }) => {
        attemptCount++;

        const aPromise = step.run({ name: "step-a" }, () => {
          if (attemptCount > 1) return "x"; // should not happen since "a" will be cached
          return "a";
        });
        const bPromise = step.run({ name: "step-b" }, async () => {
          // wait for step-a's completion to be persisted before crashing.
          await aPromise;
          if (attemptCount === 1) throw new Error("Simulated crash");
          return "b";
        });

        const [a, b] = await Promise.all([aPromise, bPromise]);

        return { a, b, attempts: attemptCount };
      },
    );

    const worker = client.newWorker();

    const handle = await workflow.run();

    // first attempt will fail
    await worker.tick();
    const failedAttempt = await waitForWorkflowRun(
      backend,
      handle.workflowRun.id,
      (run) => run.status === "pending",
      "workflow to be rescheduled after simulated crash",
    );

    expect(attemptCount).toBe(1);

    // wait for backoff
    await sleepUntilAfter(failedAttempt.availableAt);

    // second attempt should succeed
    await worker.tick();

    const result = await handle.result();

    expect(result).toEqual({ a: "a", b: "b", attempts: 2 });
    expect(attemptCount).toBe(2);
  });

  test("reclaims workflow run when heartbeat stops", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "heartbeat-test" },
      () => "done",
    );

    const handle = await workflow.run();
    const workerId = randomUUID();

    const claimed = await backend.claimWorkflowRun({
      workerId,
      leaseDurationMs: 50,
    });

    expect(claimed).not.toBeNull();

    // let lease expire before starting worker
    await sleepUntilAfter(claimed?.availableAt);

    // worker should be able to reclaim
    const worker = client.newWorker();
    await worker.tick();

    const result = await handle.result();

    expect(result).toBe("done");
  });

  test("tick() returns count of claimed workflows", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "count-test" },
      () => "result",
    );

    // enqueue 3 workflows
    await workflow.run();
    await workflow.run();
    await workflow.run();

    const worker = client.newWorker({ concurrency: 5 });

    // first tick should claim 3 workflows (all available)
    const claimed = await worker.tick();

    expect(claimed).toBe(3);

    // second tick should claim 0 (all already claimed)
    const claimedAgain = await worker.tick();

    expect(claimedAgain).toBe(0);

    await worker.stop();
  });

  test("tick() respects concurrency limit", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "concurrency-test" },
      async () => {
        await sleep(100);
        return "done";
      },
    );

    // enqueue 10 workflows
    for (let i = 0; i < 10; i++) {
      await workflow.run();
    }

    const worker = client.newWorker({ concurrency: 3 });

    // first tick should claim exactly 3 (concurrency limit)
    const claimed = await worker.tick();

    expect(claimed).toBe(3);

    // second tick should claim 0 (all slots occupied)
    const claimedAgain = await worker.tick();

    expect(claimedAgain).toBe(0);

    await worker.stop();
  });

  test("tick() claims only unoccupied worker IDs", async () => {
    const claimWorkflowRun = vi.fn().mockResolvedValue(null);

    const worker = new Worker({
      backend: createStubBackend({
        claimWorkflowRun,
      }),
      workflows: [],
      concurrency: 3,
    });

    worker["workerIds"].splice(
      0,
      worker["workerIds"].length,
      "slot-0",
      "slot-1",
      "slot-2",
    );
    worker["activeExecutions"].add({ workerId: "slot-0" });
    worker["activeExecutions"].add({ workerId: "slot-2" });

    const claimed = await worker.tick();

    expect(claimed).toBe(0);
    expect(claimWorkflowRun).toHaveBeenCalledTimes(1);
    expect(claimWorkflowRun).toHaveBeenCalledWith({
      workerId: "slot-1",
      leaseDurationMs: 30 * 1000,
    });
  });

  test("claims workflow runs with a custom lease duration", async () => {
    const claimWorkflowRun = vi.fn().mockResolvedValue(null);

    const worker = new Worker({
      backend: createStubBackend({
        claimWorkflowRun,
      }),
      workflows: [],
      leaseDurationMs: 5000,
    });

    await worker.tick();

    expect(claimWorkflowRun.mock.calls[0]?.[0]).toMatchObject({
      leaseDurationMs: 5000,
    });
  });

  test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    "falls back to the default lease duration for invalid value %s",
    async (leaseDurationMs) => {
      const claimWorkflowRun = vi.fn().mockResolvedValue(null);

      const worker = new Worker({
        backend: createStubBackend({
          claimWorkflowRun,
        }),
        workflows: [],
        leaseDurationMs,
      });

      await worker.tick();

      expect(claimWorkflowRun.mock.calls[0]?.[0]).toMatchObject({
        leaseDurationMs: 30 * 1000,
      });
    },
  );

  test("heartbeats at half the custom lease duration", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

    const backend = await createTestBackend();
    const extendWorkflowRunLease = vi.spyOn(backend, "extendWorkflowRunLease");
    const client = new OpenWorkflow({ backend });
    const stepStarted = Promise.withResolvers<null>();
    const releaseStep = Promise.withResolvers<null>();

    const workflow = client.defineWorkflow(
      { name: "custom-lease-heartbeat" },
      async ({ step }) => {
        await step.run({ name: "wait" }, async () => {
          stepStarted.resolve(null);
          await releaseStep.promise;
        });
        return "done";
      },
    );
    const worker = client.newWorker({ leaseDurationMs: 100 });

    try {
      const handle = await workflow.run();
      await worker.tick();
      await stepStarted.promise;

      await vi.advanceTimersByTimeAsync(49);

      expect(extendWorkflowRunLease).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);

      expect(extendWorkflowRunLease).toHaveBeenCalledTimes(1);
      expect(extendWorkflowRunLease.mock.calls[0]?.[0]).toMatchObject({
        workflowRunId: handle.workflowRun.id,
        leaseDurationMs: 100,
      });

      releaseStep.resolve(null);

      await expect(handle.result()).resolves.toBe("done");
    } finally {
      releaseStep.resolve(null);
      await worker.stop();
      vi.useRealTimers();
    }
  });

  test("caps the heartbeat interval at the maximum timer delay", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "long-lease-heartbeat" },
      () => "done",
    );
    const worker = client.newWorker({
      leaseDurationMs: 60 * 24 * 60 * 60 * 1000, // 60 days
    });

    try {
      const handle = await workflow.run();
      await worker.tick();

      await expect(handle.result()).resolves.toBe("done");

      const heartbeatDelays = setIntervalSpy.mock.calls.map(
        ([, delay]) => delay,
      );

      expect(heartbeatDelays).toContain(2_147_483_647);
    } finally {
      await worker.stop();
      setIntervalSpy.mockRestore();
    }
  });

  test(
    "worker only sleeps between claims when no work is available",
    { timeout: 15_000 },
    async () => {
      const backend = await createTestBackend();
      const client = new OpenWorkflow({ backend });

      const workflow = client.defineWorkflow(
        { name: "adaptive-test" },
        async ({ step }) => {
          await step.run({ name: "step-1" }, () => "done");
          return "complete";
        },
      );

      // enqueue many workflows
      const handles = [];
      for (let i = 0; i < 20; i++) {
        handles.push(await workflow.run());
      }

      const worker = client.newWorker({ concurrency: 5 });

      const startTime = Date.now();
      await worker.start();

      // wait for all workflows to complete
      await Promise.all(handles.map((h) => h.result()));
      await worker.stop();

      const duration = Date.now() - startTime;

      // with this conditional sleep, all workflows should complete quickly
      // without it (with 100ms sleep between ticks), it would take much longer
      expect(duration).toBeLessThan(10_000);
    },
  );

  test(
    "only failed steps re-execute on retry",
    { timeout: 15_000 },
    async () => {
      const backend = await createTestBackend();
      const client = new OpenWorkflow({ backend });

      const executionCounts = {
        stepA: 0,
        stepB: 0,
        stepC: 0,
      };

      const workflow = client.defineWorkflow(
        { name: "mixed-retry" },
        async ({ step }) => {
          const a = await step.run({ name: "step-a" }, () => {
            executionCounts.stepA++;
            return "a-result";
          });

          const b = await step.run({ name: "step-b" }, () => {
            executionCounts.stepB++;
            if (executionCounts.stepB === 1) {
              throw new Error("Step B fails on first attempt");
            }
            return "b-result";
          });

          const c = await step.run({ name: "step-c" }, () => {
            executionCounts.stepC++;
            return "c-result";
          });

          return { a, b, c };
        },
      );

      const worker = client.newWorker();
      const handle = await workflow.run();

      // first workflow attempt
      // - step-a succeeds
      // - step-b fails
      // - step-c never runs (workflow fails at step-b)
      await worker.tick();
      const firstAttempt = await waitForWorkflowRun(
        backend,
        handle.workflowRun.id,
        (run) => run.status === "pending",
        "parallel workflow attempt to be rescheduled",
      );

      expect(executionCounts.stepA).toBe(1);
      expect(executionCounts.stepB).toBe(1);
      expect(executionCounts.stepC).toBe(0);

      // wait for backoff
      await sleepUntilAfter(firstAttempt.availableAt);

      // second workflow attempt
      // - step-a should be cached (not re-executed)
      // - step-b should be re-executed (failed previously)
      // - step-c should execute for first time
      await worker.tick();

      const result = await handle.result();

      expect(executionCounts.stepA).toBe(1); // still 1, was cached
      expect(executionCounts.stepB).toBe(2); // incremented, was retried
      expect(executionCounts.stepC).toBe(1); // incremented, first execution
      expect(result).toEqual({
        a: "a-result",
        b: "b-result",
        c: "c-result",
      });

      const attempts = await backend.listStepAttempts({
        workflowRunId: handle.workflowRun.id,
      });

      expect(
        attempts.data
          .filter((attempt) => attempt.stepName === "step-b")
          .map((attempt) => attempt.stepIndex),
      ).toEqual([1, 1]);
      expect(
        attempts.data.find((attempt) => attempt.stepName === "step-c")
          ?.stepIndex,
      ).toBe(2);
    },
  );

  test(
    "step.sleep postpones workflow execution",
    { timeout: 15_000 },
    async () => {
      const backend = await createTestBackend();
      const client = new OpenWorkflow({ backend });

      let stepCount = 0;
      const workflow = client.defineWorkflow(
        { name: "sleep-test" },
        async ({ step }) => {
          const before = await step.run({ name: "before-sleep" }, () => {
            stepCount++;
            return "before";
          });

          await step.sleep("pause", "500ms");

          const after = await step.run({ name: "after-sleep" }, () => {
            stepCount++;
            return "after";
          });

          return { before, after };
        },
      );

      const worker = client.newWorker();
      const handle = await workflow.run();

      // first execution - runs before-sleep, then sleeps
      await worker.tick();
      const slept = await waitForWorkflowRun(
        backend,
        handle.workflowRun.id,
        (run) =>
          run.status === "running" &&
          run.workerId === null &&
          run.availableAt !== null,
        "workflow to park on sleep",
      );

      expect(stepCount).toBe(1);

      // verify workflow was postponed while remaining in running status
      expect(slept.status).toBe("running");
      expect(slept.workerId).toBeNull(); // released during sleep
      expect(slept.availableAt).not.toBeNull();

      if (!slept.availableAt) throw new Error("availableAt should be set");
      const delayMs = slept.availableAt.getTime() - Date.now();

      expect(delayMs).toBeGreaterThan(0);
      expect(delayMs).toBeLessThan(550); // should be ~500ms

      // verify sleep step is in "running" state during sleep
      const attempts = await backend.listStepAttempts({
        workflowRunId: handle.workflowRun.id,
      });
      const sleepStep = attempts.data.find((a) => a.stepName === "pause");

      expect(sleepStep?.status).toBe("running");

      // wait for sleep duration
      await sleepUntilAfter(slept.availableAt);

      // second execution (after sleep)
      await worker.tick();
      await waitForWorkflowRun(
        backend,
        handle.workflowRun.id,
        (run) => run.status === "completed",
        "workflow to complete after sleep",
      );

      expect(stepCount).toBe(2);

      // verify sleep step is now "completed"
      const refreshedAttempts = await backend.listStepAttempts({
        workflowRunId: handle.workflowRun.id,
      });
      const completedSleepStep = refreshedAttempts.data.find(
        (a) => a.stepName === "pause",
      );

      expect(completedSleepStep?.status).toBe("completed");

      const result = await handle.result();

      expect(result).toEqual({ before: "before", after: "after" });
    },
  );

  test("step.sleep is cached on replay", { timeout: 15_000 }, async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    let step1Count = 0;
    let step2Count = 0;
    const workflow = client.defineWorkflow(
      { name: "sleep-cache-test" },
      async ({ step }) => {
        await step.run({ name: "step-1" }, () => {
          step1Count++;
          return "one";
        });

        // this should only postpone once
        await step.sleep("wait", "200ms");

        await step.run({ name: "step-2" }, () => {
          step2Count++;
          return "two";
        });

        return "done";
      },
    );

    const worker = client.newWorker();
    const handle = await workflow.run();

    // first attempt: execute step-1, then sleep (step-2 not executed)
    await worker.tick();
    const parked = await waitForWorkflowRun(
      backend,
      handle.workflowRun.id,
      (run) =>
        run.status === "running" &&
        run.workerId === null &&
        run.availableAt !== null,
      "workflow to park on cached sleep",
    );

    expect(step1Count).toBe(1);
    expect(step2Count).toBe(0);

    await sleepUntilAfter(parked.availableAt);

    // second attempt: step-1 is cached (not re-executed), sleep is cached, step-2 executes
    await worker.tick();
    await waitForWorkflowRun(
      backend,
      handle.workflowRun.id,
      (run) => run.status === "completed",
      "workflow to complete after cached sleep",
    );

    expect(step1Count).toBe(1); // still 1, was cached
    expect(step2Count).toBe(1); // now 1, executed after sleep

    const result = await handle.result();

    expect(result).toBe("done");
  });

  test("step.sleep throws error for invalid duration format", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "invalid-duration" },
      async ({ step }) => {
        // @ts-expect-error - testing invalid duration
        await step.sleep("bad", "invalid");
        return "should-not-reach";
      },
    );

    const worker = client.newWorker();
    const handle = await workflow.run();

    await worker.tick();

    const failed = await waitForWorkflowRun(
      backend,
      handle.workflowRun.id,
      (run) => run.status === "failed",
      "workflow with an invalid sleep duration to fail",
    );

    expect(failed.status).toBe("failed");
    expect(failed.availableAt).toBeNull();
    expect(failed.error).toBeDefined();
    expect(failed.error?.message).toContain("Invalid duration format");
  });

  test("step.sleep handles multiple sequential sleeps", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    let executionCount = 0;
    const workflow = client.defineWorkflow(
      { name: "sequential-sleeps" },
      async ({ step }) => {
        executionCount++;

        await step.run({ name: "step-1" }, () => "one");
        await step.sleep("sleep-1", "200ms");
        await step.run({ name: "step-2" }, () => "two");
        await step.sleep("sleep-2", "200ms");
        await step.run({ name: "step-3" }, () => "three");

        return "done";
      },
    );

    const worker = client.newWorker();
    const handle = await workflow.run();

    // first execution: step-1, then sleep-1
    await worker.tick();
    const firstParked = await waitForWorkflowRun(
      backend,
      handle.workflowRun.id,
      (run) =>
        run.status === "running" &&
        run.workerId === null &&
        run.availableAt !== null,
      "workflow to park on first sleep",
    );

    expect(executionCount).toBe(1);

    // verify first sleep is running
    const sleep1 = await waitForStepAttempt(
      backend,
      handle.workflowRun.id,
      (attempt) =>
        attempt.stepName === "sleep-1" && attempt.status === "running",
      "first sleep attempt to be running",
    );

    expect(sleep1.status).toBe("running");

    // wait for first sleep
    await sleepUntilAfter(firstParked.availableAt);

    // second execution: sleep-1 completed, step-2, then sleep-2
    await worker.tick();
    const secondParked = await waitForWorkflowRun(
      backend,
      handle.workflowRun.id,
      (run) =>
        run.status === "running" &&
        run.workerId === null &&
        run.availableAt !== null,
      "workflow to park on second sleep",
    );

    expect(executionCount).toBe(2);

    // verify second sleep is running
    const attempts2 = await backend.listStepAttempts({
      workflowRunId: handle.workflowRun.id,
    });

    expect(attempts2.data.find((a) => a.stepName === "sleep-1")?.status).toBe(
      "completed",
    );
    expect(attempts2.data.find((a) => a.stepName === "sleep-2")?.status).toBe(
      "running",
    );

    // wait for second sleep
    await sleepUntilAfter(secondParked.availableAt);

    // third execution: sleep-2 completed, step-3, complete
    await worker.tick();
    await waitForWorkflowRun(
      backend,
      handle.workflowRun.id,
      (run) => run.status === "completed",
      "workflow to complete after sequential sleeps",
    );

    expect(executionCount).toBe(3);

    const result = await handle.result();

    expect(result).toBe("done");

    // verify all steps completed
    const finalAttempts = await backend.listStepAttempts({
      workflowRunId: handle.workflowRun.id,
    });

    expect(finalAttempts.data).toHaveLength(5); // 3 regular steps + 2 sleeps
    expect(finalAttempts.data.every((a) => a.status === "completed")).toBe(
      true,
    );
  });

  test(
    "parked workflows can be claimed after availableAt",
    { timeout: 15_000 },
    async () => {
      const backend = await createTestBackend();
      const client = new OpenWorkflow({ backend });

      const workflow = client.defineWorkflow(
        { name: "parked-claim-test" },
        async ({ step }) => {
          await step.run({ name: "before" }, () => "before");
          await step.sleep("wait", "100ms");
          await step.run({ name: "after" }, () => "after");
          return "done";
        },
      );

      const worker = client.newWorker();
      const handle = await workflow.run();

      // first execution - sleep
      await worker.tick();

      // verify workflow is parked in running state
      const parked = await waitForWorkflowRun(
        backend,
        handle.workflowRun.id,
        (run) =>
          run.status === "running" &&
          run.workerId === null &&
          run.availableAt !== null,
        "workflow to park before being claimed again",
      );

      expect(parked.status).toBe("running");
      expect(parked.workerId).toBeNull();

      // wait for sleep duration
      await sleepUntilAfter(parked.availableAt);

      // verify workflow can be claimed again
      const claimed = await backend.claimWorkflowRun({
        workerId: "test-worker",
        leaseDurationMs: 30_000,
      });

      expect(claimed?.id).toBe(handle.workflowRun.id);
      expect(claimed?.status).toBe("running");
      expect(claimed?.workerId).toBe("test-worker");
    },
  );

  test(
    "sleep is not skipped when worker crashes after creating sleep step but before parking workflow",
    { timeout: 15_000 },
    async () => {
      const backend = await createTestBackend();
      const client = new OpenWorkflow({ backend });

      let executionCount = 0;
      let beforeSleepCount = 0;
      let afterSleepCount = 0;

      const workflow = client.defineWorkflow(
        { name: "crash-during-sleep" },
        async ({ step }) => {
          executionCount++;

          await step.run({ name: "before-sleep" }, () => {
            beforeSleepCount++;
            return "before";
          });

          // this sleep should NOT be skipped even if crash happens
          await step.sleep("critical-pause", "200ms");

          await step.run({ name: "after-sleep" }, () => {
            afterSleepCount++;
            return "after";
          });

          return { executionCount, beforeSleepCount, afterSleepCount };
        },
      );

      const handle = await workflow.run();

      // first worker processes the workflow until sleep
      const worker1 = client.newWorker();
      await worker1.tick();

      const workflowAfterFirst = await waitForWorkflowRun(
        backend,
        handle.workflowRun.id,
        (run) =>
          run.status === "running" &&
          run.workerId === null &&
          run.availableAt !== null,
        "workflow to park at the critical pause",
      );

      expect(workflowAfterFirst.status).toBe("running");
      expect(workflowAfterFirst.workerId).toBeNull();

      const attemptsAfterFirst = await backend.listStepAttempts({
        workflowRunId: handle.workflowRun.id,
      });
      const sleepStep = attemptsAfterFirst.data.find(
        (a) => a.stepName === "critical-pause",
      );

      expect(sleepStep).toBeDefined();
      expect(sleepStep?.kind).toBe("sleep");
      expect(sleepStep?.status).toBe("running");

      // if there's a running sleep step, the workflow should be properly parked
      const worker2 = client.newWorker();
      await worker2.tick();

      // after-sleep step should NOT have executed yet
      expect(afterSleepCount).toBe(0);

      // wait for the full sleep duration to elapse then check to make sure
      // workflow is claimable and resume
      await sleepUntilAfter(workflowAfterFirst.availableAt);
      await worker2.tick();

      const result = await handle.result();

      expect(afterSleepCount).toBe(1);
      expect(result.afterSleepCount).toBe(1);
    },
  );

  test("version enables conditional code paths", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "conditional-workflow", version: "v2" },
      async ({ version, step }) => {
        return version === "v1"
          ? await step.run({ name: "old-step" }, () => "old-logic")
          : await step.run({ name: "new-step" }, () => "new-logic");
      },
    );
    const worker = client.newWorker();

    const handle = await workflow.run();
    await worker.tick();

    const result = await handle.result();

    expect(result).toBe("new-logic");
  });

  test("workflow version is null when not specified", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "unversioned-workflow" },
      async ({ version, step }) => {
        const result = await step.run({ name: "check-version" }, () => {
          return { version };
        });
        return result;
      },
    );
    const worker = client.newWorker();

    const handle = await workflow.run();
    await worker.tick();

    const result = await handle.result();

    expect(result.version).toBeNull();
  });

  test("cancels a pending workflow", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "cancel-pending" },
      async ({ step }) => {
        await step.run({ name: "step-1" }, () => "result");
        return { completed: true };
      },
    );

    const handle = await workflow.run();

    // cancel before worker processes it
    await handle.cancel();

    const workflowRun = await backend.getWorkflowRun({
      workflowRunId: handle.workflowRun.id,
    });

    expect(workflowRun?.status).toBe("canceled");
    expect(workflowRun?.finishedAt).not.toBeNull();
    expect(workflowRun?.availableAt).toBeNull();
    expect(workflowRun?.workerId).toBeNull();
  });

  test("cancels a parked workflow", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "cancel-parked" },
      async ({ step }) => {
        await step.sleep("sleep-1", "1h");
        return { completed: true };
      },
    );
    const worker = client.newWorker();

    const handle = await workflow.run();
    await worker.tick();

    // cancel while parked
    await handle.cancel();

    const canceled = await backend.getWorkflowRun({
      workflowRunId: handle.workflowRun.id,
    });

    expect(canceled?.status).toBe("canceled");
    expect(canceled?.finishedAt).not.toBeNull();
    expect(canceled?.availableAt).toBeNull();
    expect(canceled?.workerId).toBeNull();
  });

  test("cannot cancel a completed workflow", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "cancel-completed" },
      () => ({ completed: true }),
    );
    const worker = client.newWorker();

    const handle = await workflow.run();
    await worker.tick();

    const result = await handle.result();

    expect(result.completed).toBe(true);

    // try to cancel after success
    await expect(handle.cancel()).rejects.toThrow(
      /Cannot cancel workflow run .* with status completed/,
    );
  });

  test("cannot cancel a failed workflow", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow({ name: "cancel-failed" }, () => {
      throw new Error("intentional failure");
    });
    const worker = client.newWorker();

    const handle = await workflow.run({ value: 1 }, { deadlineAt: new Date() });
    await worker.tick();

    const failed = await waitForWorkflowRun(
      backend,
      handle.workflowRun.id,
      (run) => run.status === "failed",
      "workflow to fail before cancellation",
    );

    expect(failed.status).toBe("failed");

    // try to cancel after failure
    await expect(handle.cancel()).rejects.toThrow(
      /Cannot cancel workflow run .* with status failed/,
    );
  });

  test("cannot cancel non-existent workflow", async () => {
    const backend = await createTestBackend();

    await expect(
      backend.cancelWorkflowRun({
        workflowRunId: "non-existent-id",
      }),
    ).rejects.toThrow(/Workflow run non-existent-id does not exist/);
  });

  test("worker handles when canceled workflow during execution", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });
    const consoleErrorSpy = vi.spyOn(console, "error").mockReturnValue();
    const stepStarted = Promise.withResolvers<boolean>();
    const releaseStep = Promise.withResolvers<boolean>();

    let stepExecuted = false;
    const workflow = client.defineWorkflow(
      { name: "cancel-during-execution" },
      async ({ step }) => {
        await step.run({ name: "step-1" }, async () => {
          stepExecuted = true;
          stepStarted.resolve(true);
          await releaseStep.promise;
          return "result";
        });
        return { completed: true };
      },
    );
    const worker = client.newWorker();

    try {
      const handle = await workflow.run();

      // start processing in the background
      const tickPromise = worker.tick();
      await stepStarted.promise;

      // cancel while step is executing
      await handle.cancel();
      releaseStep.resolve(true);

      // wait for tick to complete
      await tickPromise;
      await worker.stop();

      // step should have been executed but workflow should be canceled
      expect(stepExecuted).toBe(true);

      const canceled = await backend.getWorkflowRun({
        workflowRunId: handle.workflowRun.id,
      });

      expect(canceled?.status).toBe("canceled");
      expect(consoleErrorSpy).not.toHaveBeenCalledWith(
        expect.stringContaining("Critical error during workflow execution"),
        expect.anything(),
      );
    } finally {
      releaseStep.resolve(true);
      await worker.stop();
      consoleErrorSpy.mockRestore();
    }
  });

  test("result() rejects for canceled workflows", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "cancel-result" },
      async ({ step }) => {
        await step.sleep("sleep-1", "1h");
        return { completed: true };
      },
    );

    const handle = await workflow.run();
    await handle.cancel();

    await expect(handle.result()).rejects.toThrow(
      /Workflow cancel-result was canceled/,
    );
  });

  describe("version matching", () => {
    test("worker matches workflow runs by version", async () => {
      const backend = await createTestBackend();
      const client = new OpenWorkflow({ backend });

      client.defineWorkflow(
        { name: "versioned-workflow", version: "v1" },
        async ({ step }) => {
          return await step.run({ name: "compute" }, () => "v1-result");
        },
      );
      client.defineWorkflow(
        { name: "versioned-workflow", version: "v2" },
        async ({ step }) => {
          return await step.run({ name: "compute" }, () => "v2-result");
        },
      );

      const worker = client.newWorker({ concurrency: 2 });

      const v1Spec = defineWorkflowSpec({
        name: "versioned-workflow",
        version: "v1",
      });
      const v2Spec = defineWorkflowSpec({
        name: "versioned-workflow",
        version: "v2",
      });

      const handleV1 = await client.runWorkflow(v1Spec);
      const handleV2 = await client.runWorkflow(v2Spec);

      await worker.tick();

      const [resultV1, resultV2] = await Promise.all([
        handleV1.result(),
        handleV2.result(),
      ]);

      expect(resultV1).toBe("v1-result");
      expect(resultV2).toBe("v2-result");
    });

    test("worker reschedules workflow run when version is not registered", async () => {
      const backend = await createTestBackend();
      const client = new OpenWorkflow({ backend });

      client.defineWorkflow(
        { name: "version-check", version: "v1" },
        () => "v1-result",
      );

      const worker = client.newWorker();

      const workflowRun = await backend.createWorkflowRun({
        workflowName: "version-check",
        version: "v2",
        idempotencyKey: null,
        config: {},
        context: null,
        input: null,
        parentStepAttemptNamespaceId: null,
        parentStepAttemptId: null,
        availableAt: null,
        deadlineAt: null,
      });

      await worker.tick();

      const updated = await backend.getWorkflowRun({
        workflowRunId: workflowRun.id,
      });

      expect(updated?.status).toBe("pending");
      expect(updated?.error).toEqual({
        message: 'Workflow "version-check" (version: v2) is not registered',
      });
      expect(updated?.availableAt).not.toBeNull();
    });

    test("worker logs a warning when a run's version is not registered", async () => {
      const backend = await createTestBackend();
      const logger = createTestLogger();
      const client = new OpenWorkflow({ backend, logger });

      client.defineWorkflow(
        { name: "version-warn", version: "v1" },
        () => "v1-result",
      );

      const worker = client.newWorker();

      const workflowRun = await backend.createWorkflowRun({
        workflowName: "version-warn",
        version: "v2",
        idempotencyKey: null,
        config: {},
        context: null,
        input: null,
        parentStepAttemptNamespaceId: null,
        parentStepAttemptId: null,
        availableAt: null,
        deadlineAt: null,
      });

      await worker.tick();

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        `Workflow "version-warn" (version: v2) is not registered on this worker; workflow run ${workflowRun.id} will be retried`,
      );
    });

    test("worker still reschedules an unregistered run when the logger throws", async () => {
      const backend = await createTestBackend();
      const logger = createTestLogger();
      logger.warn.mockImplementation(() => {
        throw new Error("logger boom");
      });
      const client = new OpenWorkflow({ backend, logger });

      const worker = client.newWorker();

      const workflowRun = await backend.createWorkflowRun({
        workflowName: "unregistered-logger-throws",
        version: null,
        idempotencyKey: null,
        config: {},
        context: null,
        input: null,
        parentStepAttemptNamespaceId: null,
        parentStepAttemptId: null,
        availableAt: null,
        deadlineAt: null,
      });

      await worker.tick();

      const updated = await backend.getWorkflowRun({
        workflowRunId: workflowRun.id,
      });

      expect(updated?.status).toBe("pending");
      expect(updated?.error).toEqual({
        message: 'Workflow "unregistered-logger-throws" is not registered',
      });
    });

    test("unversioned workflow does not match versioned run", async () => {
      const backend = await createTestBackend();
      const client = new OpenWorkflow({ backend });

      client.defineWorkflow(
        { name: "version-mismatch" },
        () => "unversioned-result",
      );

      const worker = client.newWorker();

      const workflowRun = await backend.createWorkflowRun({
        workflowName: "version-mismatch",
        version: "v1",
        idempotencyKey: null,
        config: {},
        context: null,
        input: null,
        parentStepAttemptNamespaceId: null,
        parentStepAttemptId: null,
        availableAt: null,
        deadlineAt: null,
      });

      await worker.tick();

      const updated = await backend.getWorkflowRun({
        workflowRunId: workflowRun.id,
      });

      expect(updated?.status).toBe("pending");
      expect(updated?.error).toEqual({
        message: 'Workflow "version-mismatch" (version: v1) is not registered',
      });
      expect(updated?.availableAt).not.toBeNull();
    });

    test("versioned workflow does not match unversioned run", async () => {
      const backend = await createTestBackend();
      const client = new OpenWorkflow({ backend });

      client.defineWorkflow(
        { name: "version-required", version: "v1" },
        () => "v1-result",
      );

      const worker = client.newWorker();

      const workflowRun = await backend.createWorkflowRun({
        workflowName: "version-required",
        version: null,
        idempotencyKey: null,
        config: {},
        context: null,
        input: null,
        parentStepAttemptNamespaceId: null,
        parentStepAttemptId: null,
        availableAt: null,
        deadlineAt: null,
      });

      await worker.tick();

      const updated = await backend.getWorkflowRun({
        workflowRunId: workflowRun.id,
      });

      expect(updated?.status).toBe("pending");
      expect(updated?.error).toEqual({
        message: 'Workflow "version-required" is not registered',
      });
      expect(updated?.availableAt).not.toBeNull();
    });

    test("workflow receives run's version, not registered version", async () => {
      // this test verifies that the version passed to the workflow function
      // is the one from the workflow run, not the registered workflow
      const backend = await createTestBackend();
      const client = new OpenWorkflow({ backend });

      const workflow = client.defineWorkflow(
        { name: "version-in-handler", version: "v1" },
        async ({ version, step }) => {
          return await step.run({ name: "get-version" }, () => version);
        },
      );

      const worker = client.newWorker();
      const handle = await workflow.run();
      await worker.tick();

      const result = await handle.result();

      expect(result).toBe("v1");
    });
  });

  test("backs off idle polling exponentially with jitter", async () => {
    vi.useFakeTimers();

    const claimWorkflowRun = vi.fn().mockResolvedValue(null);

    const worker = new Worker({
      backend: createStubBackend({
        claimWorkflowRun,
        enqueueScheduledRuns: () => Promise.resolve(0),
      }),
      workflows: [],
    });

    try {
      await worker.start();

      expect(claimWorkflowRun).toHaveBeenCalledTimes(1); // immediate tick

      await vi.advanceTimersByTimeAsync(49);

      expect(claimWorkflowRun).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(51);

      expect(claimWorkflowRun).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(49);

      expect(claimWorkflowRun).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(151);

      expect(claimWorkflowRun).toHaveBeenCalledTimes(3);
    } finally {
      const stopPromise = worker.stop();
      await vi.runOnlyPendingTimersAsync();
      await stopPromise;

      vi.useRealTimers();
    }
  });

  test("backs off polling exponentially when tick fails", async () => {
    vi.useFakeTimers();

    const claimWorkflowRun = vi.fn().mockRejectedValue(new Error("boom"));
    const consoleErrorSpy = vi.spyOn(console, "error").mockReturnValue();

    const worker = new Worker({
      backend: createStubBackend({
        claimWorkflowRun,
        enqueueScheduledRuns: () => Promise.resolve(0),
      }),
      workflows: [],
    });

    try {
      await worker.start();

      expect(claimWorkflowRun).toHaveBeenCalledTimes(1); // immediate tick

      await vi.advanceTimersByTimeAsync(49);

      expect(claimWorkflowRun).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(51);

      expect(claimWorkflowRun).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(49);

      expect(claimWorkflowRun).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(151);

      expect(claimWorkflowRun).toHaveBeenCalledTimes(3);
    } finally {
      const stopPromise = worker.stop();
      await vi.runOnlyPendingTimersAsync();
      await stopPromise;

      consoleErrorSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  describe("logger", () => {
    test("logs tick failures to console by default", async () => {
      const error = new Error("boom");
      const consoleErrorSpy = vi.spyOn(console, "error").mockReturnValue();
      const worker = new Worker({
        backend: createStubBackend({
          claimWorkflowRun: vi.fn().mockRejectedValue(error),
          enqueueScheduledRuns: () => Promise.resolve(0),
        }),
        workflows: [],
      });

      try {
        await worker.start();
        await worker.stop();

        expect(consoleErrorSpy).toHaveBeenCalledWith(
          "Worker tick failed:",
          error,
        );
      } finally {
        consoleErrorSpy.mockRestore();
      }
    });

    test("logs tick failures to a custom logger", async () => {
      const error = new Error("boom");
      const consoleErrorSpy = vi.spyOn(console, "error").mockReturnValue();
      const logger = createTestLogger();
      const worker = new Worker({
        backend: createStubBackend({
          claimWorkflowRun: vi.fn().mockRejectedValue(error),
          enqueueScheduledRuns: () => Promise.resolve(0),
        }),
        workflows: [],
        logger,
      });

      try {
        await worker.start();
        await worker.stop();

        expect(logger.error).toHaveBeenCalledWith("Worker tick failed:", error);
        expect(consoleErrorSpy).not.toHaveBeenCalled();
      } finally {
        consoleErrorSpy.mockRestore();
      }
    });

    test("logs heartbeat failures to a custom logger", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

      const backend = await createTestBackend();
      const error = new Error("heartbeat boom");
      vi.spyOn(backend, "extendWorkflowRunLease").mockRejectedValue(error);
      const logger = createTestLogger();
      const client = new OpenWorkflow({ backend });
      const stepStarted = Promise.withResolvers<null>();
      const releaseStep = Promise.withResolvers<null>();

      const workflow = client.defineWorkflow(
        { name: "heartbeat-logger" },
        async ({ step }) => {
          await step.run({ name: "wait" }, async () => {
            stepStarted.resolve(null);
            await releaseStep.promise;
          });
          return "done";
        },
      );
      const worker = client.newWorker({ logger });

      try {
        const handle = await workflow.run();
        await worker.tick();
        await stepStarted.promise;

        await vi.advanceTimersByTimeAsync(15_000);

        expect(logger.error).toHaveBeenCalledWith("Heartbeat failed:", error);

        releaseStep.resolve(null);

        await expect(handle.result()).resolves.toBe("done");
      } finally {
        releaseStep.resolve(null);
        await worker.stop();
        vi.useRealTimers();
      }
    });

    test("logs critical execution failures to a custom logger", async () => {
      const backend = await createTestBackend();
      const error = new Error("backend boom");
      vi.spyOn(backend, "failWorkflowRun").mockRejectedValue(error);
      const logger = createTestLogger();
      const client = new OpenWorkflow({ backend });
      const workflow = client.defineWorkflow(
        { name: "critical-execution-logger" },
        () => {
          throw new Error("workflow boom");
        },
      );
      const worker = client.newWorker({ logger });
      const handle = await workflow.run();

      await worker.tick();

      await expect(worker.stop()).resolves.toBeUndefined();

      expect(logger.error).toHaveBeenCalledWith(
        `Critical error during workflow execution for run ${handle.workflowRun.id}:`,
        error,
      );
      expect(logger.error.mock.calls[0]?.[1]).toBe(error);
    });

    test("keeps polling when the logger throws", async () => {
      vi.useFakeTimers();

      const claimWorkflowRun = vi.fn().mockRejectedValue(new Error("boom"));
      const logger = createTestLogger();
      logger.error.mockImplementation(() => {
        throw new Error("logger boom");
      });
      const worker = new Worker({
        backend: createStubBackend({
          claimWorkflowRun,
          enqueueScheduledRuns: () => Promise.resolve(0),
        }),
        workflows: [],
        logger,
      });

      try {
        await worker.start();
        await vi.advanceTimersByTimeAsync(100);

        expect(claimWorkflowRun).toHaveBeenCalledTimes(2);
        expect(logger.error).toHaveBeenCalledTimes(2);
      } finally {
        const stopPromise = worker.stop();
        await vi.runOnlyPendingTimersAsync();
        await stopPromise;
        vi.useRealTimers();
      }
    });

    test("uses the client logger unless the worker overrides it", async () => {
      const error = new Error("boom");
      const backend = createStubBackend({
        claimWorkflowRun: vi.fn().mockRejectedValue(error),
        enqueueScheduledRuns: () => Promise.resolve(0),
      });
      const clientLogger = createTestLogger();
      const workerLogger = createTestLogger();
      const client = new OpenWorkflow({ backend, logger: clientLogger });

      const defaultWorker = client.newWorker();
      await defaultWorker.start();
      await defaultWorker.stop();

      expect(clientLogger.error).toHaveBeenCalledWith(
        "Worker tick failed:",
        error,
      );

      clientLogger.error.mockClear();
      const overriddenWorker = client.newWorker({ logger: workerLogger });
      await overriddenWorker.start();
      await overriddenWorker.stop();

      expect(workerLogger.error).toHaveBeenCalledWith(
        "Worker tick failed:",
        error,
      );
      expect(clientLogger.error).not.toHaveBeenCalled();
    });
  });

  test("respects custom retry policy from spec", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    let attemptCount = 0;

    const workflow = client.defineWorkflow(
      {
        name: "custom-retry-spec",
        retryPolicy: { maximumAttempts: 2 },
      },
      () => {
        attemptCount++;
        throw new Error(`Attempt ${String(attemptCount)} failed`);
      },
    );

    const worker = client.newWorker();
    const handle = await workflow.run();

    // first attempt - will fail and reschedule (attempt 1 < maximumAttempts 2)
    await worker.tick();
    const afterFirst = await waitForWorkflowRun(
      backend,
      handle.workflowRun.id,
      (run) => run.status === "pending",
      "first workflow retry attempt to be rescheduled",
    );

    expect(attemptCount).toBe(1);
    expect(afterFirst.status).toBe("pending"); // rescheduled

    await sleepUntilAfter(afterFirst.availableAt);

    // second attempt - will fail permanently (attempt 2 >= maximumAttempts 2)
    await worker.tick();
    const afterSecond = await waitForWorkflowRun(
      backend,
      handle.workflowRun.id,
      (run) => run.status === "failed",
      "second workflow retry attempt to fail permanently",
    );

    expect(attemptCount).toBe(2);
    expect(afterSecond.status).toBe("failed"); // permanently failed
  });

  test("falls back to step retry defaults, independent from workflow retry policy", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    let stepAttempts = 0;
    const workflow = client.defineWorkflow(
      {
        name: "step-default-retry-policy",
        retryPolicy: {
          initialInterval: "10s",
          backoffCoefficient: 2,
          maximumInterval: "10s",
          maximumAttempts: 10,
        },
      },
      async ({ step }) => {
        return await step.run({ name: "flaky-default" }, () => {
          stepAttempts++;
          if (stepAttempts === 1) {
            throw new Error("first failure");
          }
          return "ok";
        });
      },
    );

    const worker = client.newWorker();
    const handle = await workflow.run();

    const beforeFail = Date.now();
    await worker.tick();

    const afterFirst = await waitForWorkflowRun(
      backend,
      handle.workflowRun.id,
      (run) => run.status === "pending" && run.availableAt !== null,
      "failed step to use the default retry schedule",
    );

    expect(afterFirst.status).toBe("pending");
    expect(afterFirst.availableAt).not.toBeNull();

    if (!afterFirst.availableAt) throw new Error("Expected availableAt");
    const retryDelayMs = afterFirst.availableAt.getTime() - beforeFail;

    expect(retryDelayMs).toBeGreaterThanOrEqual(900);
    expect(retryDelayMs).toBeLessThan(1500);

    await sleepUntilAfter(afterFirst.availableAt);
    await worker.tick();

    const result = await handle.result();

    expect(stepAttempts).toBe(2);
    expect(result).toBe("ok");
  });

  test("fails a step after the default maximum attempts (10)", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const workflow = client.defineWorkflow(
      { name: "default-step-max-attempts" },
      async ({ step }) => {
        await step.run({ name: "always-fails" }, () => {
          throw new Error("boom");
        });
        return "unreachable";
      },
    );

    const handle = await workflow.run();

    const seedWorkerId = randomUUID();
    const seededRun = await backend.claimWorkflowRun({
      workerId: seedWorkerId,
      leaseDurationMs: 1000,
    });

    expect(seededRun?.id).toBe(handle.workflowRun.id);

    if (!seededRun) throw new Error("Expected workflow run to be claimed");

    for (let index = 0; index < 9; index++) {
      const seededAttempt = await backend.createStepAttempt({
        workflowRunId: seededRun.id,
        workerId: seedWorkerId,
        stepName: "always-fails",
        kind: "function",
        config: {},
        context: null,
      });

      await backend.failStepAttempt({
        workflowRunId: seededRun.id,
        stepAttemptId: seededAttempt.id,
        workerId: seedWorkerId,
        error: { message: `seeded failure ${String(index + 1)}` },
      });
    }

    await backend.rescheduleWorkflowRunAfterFailedStepAttempt({
      workflowRunId: seededRun.id,
      workerId: seedWorkerId,
      error: { message: "seeded step failures" },
      availableAt: new Date(Date.now() - 1000),
    });

    const worker = client.newWorker();
    await worker.tick();

    const failedRun = await waitForWorkflowRun(
      backend,
      handle.workflowRun.id,
      (run) => run.status === "failed",
      "workflow to fail after reaching the default step attempt limit",
    );

    expect(failedRun.status).toBe("failed");
    expect(failedRun.availableAt).toBeNull();

    const attempts = await backend.listStepAttempts({
      workflowRunId: handle.workflowRun.id,
    });
    const failedAttempts = attempts.data.filter(
      (attempt) =>
        attempt.stepName === "always-fails" && attempt.status === "failed",
    );

    expect(failedAttempts).toHaveLength(10);
  });

  test("uses step-level retry overrides and terminal step limits", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    let stepAttempts = 0;
    const workflow = client.defineWorkflow(
      {
        name: "step-override-retry-policy",
        retryPolicy: {
          initialInterval: "10s",
          backoffCoefficient: 2,
          maximumInterval: "10s",
          maximumAttempts: 10,
        },
      },
      async ({ step }) => {
        await step.run(
          {
            name: "always-fails",
            retryPolicy: {
              initialInterval: "50ms",
              backoffCoefficient: 2,
              maximumInterval: "50ms",
              maximumAttempts: 2,
            },
          },
          () => {
            stepAttempts++;
            throw new Error("boom");
          },
        );
        return "unreachable";
      },
    );

    const worker = client.newWorker();
    const handle = await workflow.run();

    const beforeFirstFail = Date.now();
    await worker.tick();

    const afterFirst = await waitForWorkflowRun(
      backend,
      handle.workflowRun.id,
      (run) => run.status === "pending" && run.availableAt !== null,
      "first overridden step retry attempt to be rescheduled",
    );

    expect(afterFirst.status).toBe("pending");
    expect(afterFirst.availableAt).not.toBeNull();

    if (!afterFirst.availableAt) throw new Error("Expected availableAt");
    const firstDelayMs = afterFirst.availableAt.getTime() - beforeFirstFail;

    expect(firstDelayMs).toBeGreaterThanOrEqual(30);
    expect(firstDelayMs).toBeLessThan(180);

    await sleepUntilAfter(afterFirst.availableAt);
    await worker.tick();

    const afterSecond = await waitForWorkflowRun(
      backend,
      handle.workflowRun.id,
      (run) => run.status === "failed",
      "second overridden step retry attempt to fail permanently",
    );

    expect(afterSecond.status).toBe("failed");
    expect(stepAttempts).toBe(2);
  });

  test("keeps retry budgets isolated per step name", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    const executionCounts = {
      stepA: 0,
      stepB: 0,
    };

    const stepPolicy = {
      initialInterval: "100ms",
      backoffCoefficient: 2,
      maximumInterval: "1s",
      maximumAttempts: 5,
    } as const;

    const workflow = client.defineWorkflow(
      {
        name: "step-budget-isolation",
        retryPolicy: { initialInterval: "10s" },
      },
      async ({ step }) => {
        const a = await step.run(
          { name: "step-a", retryPolicy: stepPolicy },
          () => {
            executionCounts.stepA++;
            if (executionCounts.stepA < 3) {
              throw new Error("step-a failed");
            }
            return "a";
          },
        );

        const b = await step.run(
          { name: "step-b", retryPolicy: stepPolicy },
          () => {
            executionCounts.stepB++;
            if (executionCounts.stepB < 2) {
              throw new Error("step-b failed");
            }
            return "b";
          },
        );

        return { a, b };
      },
    );

    const worker = client.newWorker();
    const handle = await workflow.run();

    const beforeFirst = Date.now();
    await worker.tick();
    let run = await waitForWorkflowRun(
      backend,
      handle.workflowRun.id,
      (workflowRun) => workflowRun.status === "pending",
      "first step failure to reschedule",
    );

    expect(run.status).toBe("pending");

    if (!run.availableAt) throw new Error("Expected availableAt");
    const firstDelayMs = retryDelayMs(run, beforeFirst);

    expect(firstDelayMs).toBeGreaterThanOrEqual(80);
    expect(firstDelayMs).toBeLessThan(350);

    await sleepUntilAfter(run.availableAt);
    let previousAvailableAtMs = run.availableAt.getTime();
    const beforeSecond = Date.now();
    await worker.tick();
    run = await waitForWorkflowRun(
      backend,
      handle.workflowRun.id,
      (workflowRun) =>
        workflowRun.status === "pending" &&
        workflowRun.availableAt?.getTime() !== previousAvailableAtMs,
      "second step-a failure to reschedule",
    );

    expect(run.status).toBe("pending");

    if (!run.availableAt) throw new Error("Expected availableAt");
    const secondDelayMs = retryDelayMs(run, beforeSecond);

    expect(secondDelayMs).toBeGreaterThanOrEqual(180);
    expect(secondDelayMs).toBeLessThan(350);

    await sleepUntilAfter(run.availableAt);
    previousAvailableAtMs = run.availableAt.getTime();
    const beforeThird = Date.now();
    await worker.tick();
    run = await waitForWorkflowRun(
      backend,
      handle.workflowRun.id,
      (workflowRun) =>
        workflowRun.status === "pending" &&
        workflowRun.availableAt?.getTime() !== previousAvailableAtMs,
      "first step-b failure to reschedule",
    );

    expect(run.status).toBe("pending");

    if (!run.availableAt) throw new Error("Expected availableAt");
    const thirdDelayMs = retryDelayMs(run, beforeThird);

    expect(thirdDelayMs).toBeGreaterThanOrEqual(80);
    expect(thirdDelayMs).toBeLessThan(350);

    await sleepUntilAfter(run.availableAt);
    await worker.tick();

    const result = await handle.result();

    expect(result).toEqual({ a: "a", b: "b" });
    expect(executionCounts).toEqual({
      stepA: 3,
      stepB: 2,
    });
  });

  test("sleep and lease churn do not consume step retry budget", async () => {
    const backend = await createTestBackend();
    const client = new OpenWorkflow({ backend });

    let stepAttempts = 0;
    const stepPolicy = {
      initialInterval: "100ms",
      backoffCoefficient: 2,
      maximumInterval: "1s",
      maximumAttempts: 4,
    } as const;

    const workflow = client.defineWorkflow(
      { name: "step-budget-sleep-and-lease" },
      async ({ step }) => {
        await step.sleep("pause", "50ms");

        return await step.run(
          { name: "flaky", retryPolicy: stepPolicy },
          () => {
            stepAttempts++;
            if (stepAttempts < 3) {
              throw new Error("failed");
            }
            return "ok";
          },
        );
      },
    );

    const handle = await workflow.run();

    // consume one workflow claim without executing any step
    const staleClaim = await backend.claimWorkflowRun({
      workerId: randomUUID(),
      leaseDurationMs: 30,
    });

    expect(staleClaim?.id).toBe(handle.workflowRun.id);

    await sleepUntilAfter(staleClaim?.availableAt);

    const worker = client.newWorker();

    // first worker tick: enter sleep
    await worker.tick();
    let run = await waitForWorkflowRun(
      backend,
      handle.workflowRun.id,
      (workflowRun) =>
        workflowRun.status === "running" &&
        workflowRun.workerId === null &&
        workflowRun.availableAt !== null,
      "workflow to park before retry budget test",
    );

    expect(run.status).toBe("running");
    expect(run.workerId).toBeNull();

    await sleepUntilAfter(run.availableAt);

    // first failed step attempt should still use attempt 1 backoff (100ms)
    const beforeFirstFail = Date.now();
    await worker.tick();
    run = await waitForWorkflowRun(
      backend,
      handle.workflowRun.id,
      (workflowRun) => workflowRun.status === "pending",
      "first flaky step failure to reschedule",
    );

    expect(run.status).toBe("pending");

    if (!run.availableAt) throw new Error("Expected availableAt");
    const firstDelayMs = retryDelayMs(run, beforeFirstFail);

    expect(firstDelayMs).toBeGreaterThanOrEqual(80);
    expect(firstDelayMs).toBeLessThan(350);

    await sleepUntilAfter(run.availableAt);
    const previousAvailableAtMs = run.availableAt.getTime();

    // second failed step attempt should use attempt 2 backoff (200ms)
    const beforeSecondFail = Date.now();
    await worker.tick();
    run = await waitForWorkflowRun(
      backend,
      handle.workflowRun.id,
      (workflowRun) =>
        workflowRun.status === "pending" &&
        workflowRun.availableAt?.getTime() !== previousAvailableAtMs,
      "second flaky step failure to reschedule",
    );

    expect(run.status).toBe("pending");

    if (!run.availableAt) throw new Error("Expected availableAt");
    const secondDelayMs = retryDelayMs(run, beforeSecondFail);

    expect(secondDelayMs).toBeGreaterThanOrEqual(180);
    expect(secondDelayMs).toBeLessThan(350);

    await sleepUntilAfter(run.availableAt);
    await worker.tick();

    const result = await handle.result();

    expect(result).toBe("ok");
    expect(stepAttempts).toBe(3);
  });
});

describe("resolveRetryPolicy", () => {
  test("returns default policy when no partial is provided", () => {
    const result = resolveRetryPolicy();

    expect(result).toEqual(DEFAULT_WORKFLOW_RETRY_POLICY);
  });

  test("returns default policy when partial is undefined", () => {
    const result = resolveRetryPolicy();

    expect(result).toEqual(DEFAULT_WORKFLOW_RETRY_POLICY);
  });

  test("overrides individual fields", () => {
    const result = resolveRetryPolicy({ maximumAttempts: 5 });

    expect(result).toEqual({
      ...DEFAULT_WORKFLOW_RETRY_POLICY,
      maximumAttempts: 5,
    });
  });

  test("overrides multiple fields", () => {
    const result = resolveRetryPolicy({
      maximumAttempts: 3,
      initialInterval: "5s",
    });

    expect(result).toEqual({
      ...DEFAULT_WORKFLOW_RETRY_POLICY,
      initialInterval: "5s",
      maximumAttempts: 3,
    });
  });

  test("falls back to defaults for invalid runtime values", () => {
    const result = resolveRetryPolicy({
      maximumAttempts: Number.NaN,
      backoffCoefficient: -1,
      initialInterval: "-1s",
      // @ts-expect-error deliberately invalid duration tests runtime validation
      maximumInterval: "invalid",
    });

    expect(result).toEqual(DEFAULT_WORKFLOW_RETRY_POLICY);
  });
});

async function waitForWorkflowRun(
  backend: Backend,
  workflowRunId: string,
  predicate: (run: WorkflowRun) => boolean,
  description: string,
): Promise<WorkflowRun> {
  return await waitFor(
    async () => await backend.getWorkflowRun({ workflowRunId }),
    (run): run is WorkflowRun => run !== null && predicate(run),
    description,
  );
}

async function waitForStepAttempt(
  backend: Backend,
  workflowRunId: string,
  predicate: (attempt: StepAttempt) => boolean,
  description: string,
): Promise<StepAttempt> {
  return await waitFor(
    async () => {
      const attempts = await backend.listStepAttempts({
        workflowRunId,
        limit: 100,
      });
      return attempts.data.find((attempt) => predicate(attempt)) ?? null;
    },
    (attempt): attempt is StepAttempt => attempt !== null,
    description,
  );
}

async function waitForCompletedWorkflowRunCount(
  backend: Backend,
  workflowRunIds: ReadonlyArray<string>,
  expectedCompleted: number,
): Promise<void> {
  await waitFor(
    async () => {
      let completed = 0;
      for (const workflowRunId of workflowRunIds) {
        const run = await backend.getWorkflowRun({ workflowRunId });
        if (run?.status === "completed") completed++;
      }
      return completed;
    },
    (completed) => completed === expectedCompleted,
    `${String(expectedCompleted)} completed workflow runs`,
  );
}

async function waitFor<Value, Narrowed extends Value>(
  read: () => Promise<Value>,
  predicate: (value: Value) => value is Narrowed,
  description: string,
): Promise<Narrowed>;
async function waitFor<Value>(
  read: () => Promise<Value>,
  predicate: (value: Value) => boolean,
  description: string,
): Promise<Value>;
async function waitFor<Value>(
  read: () => Promise<Value>,
  predicate: (value: Value) => boolean,
  description: string,
): Promise<Value> {
  const startedAt = Date.now();
  let latest: Value;

  do {
    latest = await read();
    if (predicate(latest)) return latest;
    await sleep(10);
  } while (Date.now() - startedAt < 3000);

  throw new Error(`Timed out waiting for ${description}`);
}

async function sleepUntilAfter(date: Date | null | undefined): Promise<void> {
  if (!date) throw new Error("Expected availableAt timestamp");

  const delayMs = date.getTime() - Date.now() + 25;
  if (delayMs > 0) {
    await sleep(delayMs);
  }
}

function retryDelayMs(run: WorkflowRun, fallbackStartMs: number): number {
  if (!run.availableAt) throw new Error("Expected availableAt timestamp");

  return run.availableAt.getTime() - fallbackStartMs;
}

function createTestLogger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
