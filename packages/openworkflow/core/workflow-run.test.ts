import type { StandardSchemaV1 } from "./standard-schema.js";
import {
  isTerminalStatus,
  resolveCancelWorkflowRunConflict,
  validateInput,
} from "./workflow-run.js";
import type { WorkflowRun, WorkflowRunStatus } from "./workflow-run.js";
import { describe, expect, test } from "vitest";

describe("isTerminalStatus", () => {
  test.each<[WorkflowRunStatus, boolean]>([
    ["pending", false],
    ["running", false],
    ["sleeping", false],
    ["completed", true],
    ["succeeded", true],
    ["failed", true],
    ["canceled", true],
  ])("returns %s for status '%s'", (status, expected) => {
    expect(isTerminalStatus(status)).toBe(expected);
  });
});

describe("validateInput", () => {
  test("returns success with input when no schema provided (null)", async () => {
    const input = { name: "test", value: 42 };
    const result = await validateInput(null, input);

    expect(result.success).toBe(true);

    if (result.success) {
      expect(result.value).toBe(input);
    }
  });

  test("returns success with input when no schema provided (undefined)", async () => {
    const input = "string input";
    const result = await validateInput(undefined, input);

    expect(result.success).toBe(true);

    if (result.success) {
      expect(result.value).toBe(input);
    }
  });

  test("validates input successfully against schema", async () => {
    const schema = createMockSchema<{ name: string }>({
      validate: (input) => ({
        // safety: this mock validator receives the matching literal fixture supplied by this test.
        value: input as { name: string },
      }),
    });
    const input = { name: "test" };

    const result = await validateInput(schema, input);

    expect(result.success).toBe(true);

    if (result.success) {
      expect(result.value).toEqual({ name: "test" });
    }
  });

  test("transforms input using schema", async () => {
    const schema = createMockSchema<string, number>({
      validate: (input) => ({
        // safety: this mock validator receives the matching literal fixture supplied by this test.
        value: Number.parseInt(input as string, 10),
      }),
    });

    const result = await validateInput(schema, "42");

    expect(result.success).toBe(true);

    if (result.success) {
      expect(result.value).toBe(42);
    }
  });

  test("returns failure with error message when validation fails", async () => {
    const schema = createMockSchema<string>({
      validate: () => ({
        issues: [{ message: "Invalid input" }],
      }),
    });

    const result = await validateInput(schema, "bad input");

    expect(result.success).toBe(false);

    if (!result.success) {
      expect(result.error).toBe("Invalid input");
    }
  });

  test("combines multiple validation error messages", async () => {
    const schema = createMockSchema<{ email: string; age: number }>({
      validate: () => ({
        issues: [
          { message: "Invalid email format" },
          { message: "Age must be positive" },
        ],
      }),
    });

    const result = await validateInput(schema, {
      email: "invalid",
      age: -5,
    });

    expect(result.success).toBe(false);

    if (!result.success) {
      expect(result.error).toBe("Invalid email format; Age must be positive");
    }
  });

  test("returns generic message when issues array is empty", async () => {
    const schema = createMockSchema<string>({
      validate: () => ({
        issues: [],
      }),
    });

    const result = await validateInput(schema, "test");

    expect(result.success).toBe(false);

    if (!result.success) {
      expect(result.error).toBe("Validation failed");
    }
  });

  test("handles async schema validation", async () => {
    const schema = createMockSchema<string>({
      validate: async (input) => {
        await new Promise((resolve) => {
          setTimeout(resolve, 1);
        });
        return {
          // safety: this mock validator receives the matching literal fixture supplied by this test.
          value: (input as string).toUpperCase(),
        };
      },
    });

    const result = await validateInput(schema, "hello");

    expect(result.success).toBe(true);

    if (result.success) {
      expect(result.value).toBe("HELLO");
    }
  });

  test("handles undefined input when no schema", async () => {
    // oxlint-disable-next-line unicorn/no-useless-undefined
    const result = await validateInput(null, undefined);

    expect(result.success).toBe(true);

    if (result.success) {
      expect(result.value).toBeUndefined();
    }
  });
});

describe("resolveCancelWorkflowRunConflict", () => {
  function makeWorkflowRun(status: WorkflowRunStatus): WorkflowRun {
    return {
      workflowScheduleId: null,
      namespaceId: "ns",
      id: "wr-1",
      workflowName: "wf",
      version: null,
      status,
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
      availableAt: null,
      deadlineAt: null,
      startedAt: null,
      finishedAt: null,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
  }

  test("throws when existing run is null", () => {
    expect(() => resolveCancelWorkflowRunConflict("wr-1", null)).toThrow(
      "Workflow run wr-1 does not exist",
    );
  });

  test("returns the existing run when already canceled", () => {
    const run = makeWorkflowRun("canceled");

    expect(resolveCancelWorkflowRunConflict("wr-1", run)).toBe(run);
  });

  test.each<WorkflowRunStatus>(["succeeded", "completed", "failed"])(
    "throws when existing status is terminal non-canceled (%s)",
    (status) => {
      expect(() =>
        resolveCancelWorkflowRunConflict("wr-1", makeWorkflowRun(status)),
      ).toThrow(`Cannot cancel workflow run wr-1 with status ${status}`);
    },
  );

  test.each<WorkflowRunStatus>(["pending", "running", "sleeping"])(
    "throws generic failure when existing status is non-terminal (%s)",
    (status) => {
      expect(() =>
        resolveCancelWorkflowRunConflict("wr-1", makeWorkflowRun(status)),
      ).toThrow("Failed to cancel workflow run");
    },
  );
});

function createMockSchema<I, O = I>(options: {
  validate: StandardSchemaV1.Props<I, O>["validate"];
}): StandardSchemaV1<I, O> {
  return {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: options.validate,
    },
  };
}
