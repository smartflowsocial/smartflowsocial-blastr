import { describe, expect, it } from "vitest";

import { evaluateInvocationStatuses } from "../../src/observability/invocation-alerts";

describe("evaluateInvocationStatuses", () => {
  it("ignores success and socket closes", () => {
    const verdict = evaluateInvocationStatuses({
      success: 10_000,
      clientDisconnected: 200,
      responseStreamDisconnected: 80,
      canceled: 3,
    });
    expect(verdict).toEqual({ alert: false, reasons: [] });
  });

  it("pages on the first uncaught exception, resource limit, or internal error", () => {
    expect(
      evaluateInvocationStatuses({ success: 5000, scriptThrewException: 1 })
        .alert,
    ).toBe(true);
    expect(
      evaluateInvocationStatuses({ success: 5000, exceededCpu: 1 }).reasons,
    ).toEqual(["exceededCpu: 1"]);
    expect(
      evaluateInvocationStatuses({ success: 5000, exceededMemory: 2 }).reasons,
    ).toEqual(["exceededMemory: 2"]);
    expect(
      evaluateInvocationStatuses({ success: 5000, internalError: 1 }).alert,
    ).toBe(true);
  });

  it("pages on a status outside the socket-close and load-shed sets", () => {
    expect(
      evaluateInvocationStatuses({ success: 100, workerRestarted: 1 }).reasons,
    ).toEqual(["workerRestarted: 1"]);
  });

  it("does not page when load sheds are at or under 0.1%", () => {
    expect(evaluateInvocationStatuses({ success: 999, loadShed: 1 })).toEqual({
      alert: false,
      reasons: [],
    });
    expect(
      evaluateInvocationStatuses({ success: 9999, loadShed: 1 }).alert,
    ).toBe(false);
  });

  it("pages when load sheds exceed 0.1% of requests", () => {
    const verdict = evaluateInvocationStatuses({ success: 998, loadShed: 2 });
    expect(verdict.alert).toBe(true);
    expect(verdict.reasons).toEqual([
      "loadShed: 2 of 1000 requests (0.200%, limit 0.100%)",
    ]);
  });

  it("does not page when the window has no requests", () => {
    expect(evaluateInvocationStatuses({})).toEqual({
      alert: false,
      reasons: [],
    });
    expect(
      evaluateInvocationStatuses({ success: 0, loadShed: 0, exceededCpu: 0 }),
    ).toEqual({ alert: false, reasons: [] });
  });

  it("still pages on a hard failure when load sheds are under the ratio", () => {
    const verdict = evaluateInvocationStatuses({
      success: 10_000,
      loadShed: 1,
      exceededResources: 1,
    });
    expect(verdict.alert).toBe(true);
    expect(verdict.reasons).toEqual(["exceededResources: 1"]);
  });
});
