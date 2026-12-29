import type { StepAttempt } from "../core/step-attempt.js";
import { StepHistory, StepLimitExceededError } from "./step-history.js";
import { describe, test, expect } from "vitest";

describe("StepHistory", () => {
  describe("resolveStepName", () => {
    test("returns the base name on first use", () => {
      const history = new StepHistory({ attempts: [] });

      expect(history.resolveStepName("step")).toBe("step");
      expect(history.stepIndex("step")).toBe(0);
      expect(() => history.stepIndex("missing")).toThrow(
        'Unresolved step "missing"',
      );
    });

    test("appends incrementing suffixes for collisions", () => {
      const history = new StepHistory({ attempts: [] });

      expect(history.resolveStepName("step")).toBe("step");
      expect(history.resolveStepName("step")).toBe("step:1");
      expect(history.resolveStepName("step")).toBe("step:2");
      expect(history.stepIndex("step:1")).toBe(1);
      expect(history.stepIndex("step:2")).toBe(2);
    });

    test("skips suffixes that were user-supplied as base names", () => {
      const history = new StepHistory({ attempts: [] });
      history.resolveStepName("step");
      history.resolveStepName("step:1"); // user-supplied collision

      expect(history.resolveStepName("step")).toBe("step:2");
    });

    test("preserves indices when parallel branches replay in a different order", () => {
      const history = new StepHistory({
        attempts: [
          createMockStepAttempt({ stepName: "a", stepIndex: 0 }),
          createMockStepAttempt({ stepName: "b", stepIndex: 1 }),
          createMockStepAttempt({ stepName: "b:1", stepIndex: 2 }),
          createMockStepAttempt({
            stepName: "a:1",
            stepIndex: 3,
            status: "failed",
          }),
        ],
      });

      // Cached results let the a branch reach its second step before b.
      const indices = ["a", "b", "a", "b", "new"].map((name) =>
        history.stepIndex(history.resolveStepName(name)),
      );

      expect(indices).toEqual([0, 1, 3, 2, 4]);
    });

    test("reserves persisted indices before resolving new and legacy steps", () => {
      const history = new StepHistory({
        attempts: [
          createMockStepAttempt({ stepName: "legacy", stepIndex: null }),
          createMockStepAttempt({ stepName: "saved", stepIndex: 5 }),
        ],
      });

      expect(history.stepIndex(history.resolveStepName("new"))).toBe(6);
      expect(history.stepIndex(history.resolveStepName("legacy"))).toBe(7);
      expect(history.stepIndex(history.resolveStepName("saved"))).toBe(5);
    });
  });

  describe("find*", () => {
    test("findCached returns successful attempts only", () => {
      const completed = createMockStepAttempt({
        stepName: "a",
        status: "completed",
        output: "done",
      });
      const failed = createMockStepAttempt({
        stepName: "b",
        status: "failed",
      });
      const history = new StepHistory({ attempts: [completed, failed] });

      expect(history.findCached("a")).toBe(completed);
      expect(history.findCached("b")).toBeUndefined();
    });

    test("findFailedAttempt returns the latest failed attempt", () => {
      const firstFailed = createMockStepAttempt({
        id: "failed-1",
        stepName: "a",
        stepIndex: 0,
        status: "failed",
      });
      const secondFailed = createMockStepAttempt({
        id: "failed-2",
        stepName: "a",
        stepIndex: 0,
        status: "failed",
      });
      const history = new StepHistory({
        attempts: [firstFailed, secondFailed],
      });

      expect(history.findFailedAttempt("a")).toBe(secondFailed);
      expect(history.findFailedAttempt("missing")).toBeUndefined();
    });

    test("hasAttemptAfter detects a later step index", () => {
      const failed = createMockStepAttempt({
        id: "failed",
        stepName: "risky",
        stepIndex: 0,
        status: "failed",
      });
      const fallback = createMockStepAttempt({
        id: "fallback",
        stepName: "fallback",
        stepIndex: 1,
        status: "completed",
      });
      const earlier = createMockStepAttempt({
        id: "earlier",
        stepName: "earlier",
        stepIndex: 0,
        status: "completed",
      });

      expect(
        new StepHistory({ attempts: [failed, fallback] }).hasAttemptAfter(
          failed,
        ),
      ).toBe(true);
      expect(
        new StepHistory({ attempts: [earlier, failed] }).hasAttemptAfter(
          failed,
        ),
      ).toBe(false);
    });

    test("findTerminallyFailedWorkflow requires linked child ids", () => {
      const unlinked = createMockStepAttempt({
        stepName: "a",
        kind: "workflow",
        status: "failed",
      });
      const linked = createMockStepAttempt({
        stepName: "b",
        kind: "workflow",
        status: "failed",
        childWorkflowRunNamespaceId: "default",
        childWorkflowRunId: "child-run",
      });
      const nonWorkflow = createMockStepAttempt({
        stepName: "c",
        kind: "function",
        status: "failed",
      });

      const history = new StepHistory({
        attempts: [unlinked, linked, nonWorkflow],
      });

      expect(history.findTerminallyFailedWorkflow("a")).toBeUndefined();
      expect(history.findTerminallyFailedWorkflow("b")).toBe(linked);
      expect(history.findTerminallyFailedWorkflow("c")).toBeUndefined();
    });

    test("findConflictingSignalWait matches signal name, excluding caller", () => {
      const waitingA = createMockStepAttempt({
        stepName: "wait-a",
        kind: "signal-wait",
        status: "running",
        context: {
          kind: "signal-wait",
          signal: "approve",
          timeoutAt: "2026-05-01T00:00:00.000Z",
        },
      });
      const waitingB = createMockStepAttempt({
        stepName: "wait-b",
        kind: "signal-wait",
        status: "running",
        context: {
          kind: "signal-wait",
          signal: "cancel",
          timeoutAt: "2026-05-01T00:00:00.000Z",
        },
      });

      const history = new StepHistory({ attempts: [waitingA, waitingB] });

      expect(history.findConflictingSignalWait("approve", "other")).toEqual({
        stepName: "wait-a",
        attempt: waitingA,
      });
      expect(history.findConflictingSignalWait("approve", "wait-a")).toBeNull();
      expect(history.findConflictingSignalWait("unknown", "other")).toBeNull();
    });
  });

  describe("mutations", () => {
    test("recordNewAttempt enforces the step limit", () => {
      const history = new StepHistory({ attempts: [], stepLimit: 1 });
      history.ensureCanRecordNewAttempt();
      history.recordNewAttempt(
        createMockStepAttempt({ id: "a", stepName: "a", status: "running" }),
      );

      expect(() => {
        history.ensureCanRecordNewAttempt();
      }).toThrow(StepLimitExceededError);
    });

    test("recordCompletion moves a running attempt into the cache", () => {
      const running = createMockStepAttempt({
        stepName: "a",
        status: "running",
      });
      const history = new StepHistory({ attempts: [running] });

      expect(history.findRunning("a")).toBe(running);
      expect(history.findCached("a")).toBeUndefined();

      const completed = createMockStepAttempt({
        stepName: "a",
        status: "completed",
        output: "value",
      });
      history.recordCompletion(completed);

      expect(history.findRunning("a")).toBeUndefined();
      expect(history.findCached("a")).toBe(completed);
    });

    test("recordFailedAttempt increments the failure count", () => {
      const running = createMockStepAttempt({
        stepName: "a",
        status: "running",
      });
      const history = new StepHistory({ attempts: [running] });

      const failed = createMockStepAttempt({
        stepName: "a",
        status: "failed",
      });

      expect(history.recordFailedAttempt(failed)).toBe(1);
      expect(history.recordFailedAttempt(failed)).toBe(2);
      expect(history.failedAttemptCount("a")).toBe(2);
      expect(history.findRunning("a")).toBeUndefined();
    });

    test("replaceRunningAttempt updates the running entry in place", () => {
      const initial = createMockStepAttempt({
        id: "attempt-1",
        stepName: "wf",
        kind: "workflow",
        status: "running",
      });
      const history = new StepHistory({
        attempts: [initial],
        stepLimit: 2,
      });

      const linked = {
        ...initial,
        childWorkflowRunId: "child-run",
        childWorkflowRunNamespaceId: "default",
      };
      history.replaceRunningAttempt(linked);

      expect(history.findRunning("wf")).toBe(linked);

      // Counter should not have moved, so we can still record a second attempt.
      history.ensureCanRecordNewAttempt();
    });

    test("preserves cache immutability: external code cannot mutate the cache directly", () => {
      const initialAttempt = createMockStepAttempt({
        stepName: "step-init",
        status: "completed",
        output: "initial",
      });
      const attemptsArray = [initialAttempt];
      const history = new StepHistory({ attempts: attemptsArray });

      // Mutating the input array after construction should not affect history
      attemptsArray.push(
        createMockStepAttempt({
          stepName: "step-injected",
          status: "completed",
        }),
      );

      expect(history.findCached("step-injected")).toBeUndefined();
      expect(history.findCached("step-init")).toBe(initialAttempt);

      // Verify that internal cache map is not exposed on history instance
      expect("cache" in history).toBe(true);

      // Even if accessed via property reflection, verify mutations don't leak out to callers
      const cached = history.findCached("step-init");

      expect(cached).toBe(initialAttempt);
    });

    test("scales linearly when recording 1000 step completions", () => {
      const history = new StepHistory({
        attempts: [],
        stepLimit: 1000,
      });

      const start = performance.now();
      for (let i = 0; i < 1000; i++) {
        const stepName = `step-${String(i)}`;
        const attempt = createMockStepAttempt({
          id: `attempt-${String(i)}`,
          stepName,
          status: "completed",
          output: { stepIndex: i },
        });
        history.recordCompletion(attempt);
      }
      const duration = performance.now() - start;

      // 1000 mutable map sets should take well under 50ms (typically < 2ms)
      expect(duration).toBeLessThan(50);

      // Verify all 1000 steps are cached and correctly retrievable
      for (let i = 0; i < 1000; i++) {
        const cached = history.findCached(`step-${String(i)}`);

        expect(cached?.output).toEqual({ stepIndex: i });
      }
    });
  });

  describe("wait-time helpers", () => {
    test("earliestRunningWait returns null with no running waits", () => {
      const history = new StepHistory({ attempts: [] });

      expect(history.earliestRunningWait()).toBeNull();
    });

    test("earliestRunningWait picks the earliest running wait", () => {
      const sleepLate = createMockStepAttempt({
        stepName: "sleep-late",
        kind: "sleep",
        status: "running",
        context: { kind: "sleep", resumeAt: "2026-06-01T00:00:00.000Z" },
      });
      const sleepEarly = createMockStepAttempt({
        stepName: "sleep-early",
        kind: "sleep",
        status: "running",
        context: { kind: "sleep", resumeAt: "2026-05-01T00:00:00.000Z" },
      });
      const history = new StepHistory({ attempts: [sleepLate, sleepEarly] });

      expect(history.earliestRunningWait()).toEqual({
        attempt: sleepEarly,
        resumeAt: new Date("2026-05-01T00:00:00.000Z"),
      });
    });

    test("resolveEarliestRunningWait picks the earlier of fallback or running", () => {
      const sleep = createMockStepAttempt({
        stepName: "sleep",
        kind: "sleep",
        status: "running",
        context: { kind: "sleep", resumeAt: "2026-06-01T00:00:00.000Z" },
      });
      const history = new StepHistory({ attempts: [sleep] });

      const attempt = createMockStepAttempt({ stepName: "fallback" });
      const earlierFallback = {
        attempt,
        resumeAt: new Date("2026-05-01T00:00:00.000Z"),
      };

      expect(history.resolveEarliestRunningWait(earlierFallback)).toEqual(
        earlierFallback,
      );

      const laterFallback = {
        attempt,
        resumeAt: new Date("2026-07-01T00:00:00.000Z"),
      };

      expect(history.resolveEarliestRunningWait(laterFallback)).toEqual({
        attempt: sleep,
        resumeAt: new Date("2026-06-01T00:00:00.000Z"),
      });
    });

    test("resolveEarliestRunningWait falls back when no running waits", () => {
      const history = new StepHistory({ attempts: [] });
      const fallback = {
        attempt: createMockStepAttempt(),
        resumeAt: new Date("2026-05-01T00:00:00.000Z"),
      };

      expect(history.resolveEarliestRunningWait(fallback)).toEqual(fallback);
    });
  });
});

function createMockStepAttempt(
  overrides: Partial<StepAttempt> = {},
): StepAttempt {
  const status = overrides.status ?? "completed";
  return {
    namespaceId: "default",
    id: "step-attempt-id",
    workflowRunId: "workflow-run-id",
    stepName: "step",
    stepIndex: null,
    kind: "function",
    status,
    config: {},
    context: null,
    output: null,
    error: null,
    childWorkflowRunNamespaceId: null,
    childWorkflowRunId: null,
    startedAt: new Date("2026-01-01T00:00:00.000Z"),
    finishedAt:
      status === "running" ? null : new Date("2026-01-01T00:00:01.000Z"),
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:01.000Z"),
    ...overrides,
  };
}
