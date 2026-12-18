import { afterEach, expect, it, vi } from "vitest";
import { checkLaunch, launchButton } from "./launchState";

afterEach(() => {
  vi.useRealTimers();
});

it.each([null, 12345])("keeps the probe's reset time %s for the blocked prompt", async (resetAt) => {
  vi.useFakeTimers();
  const result = await checkLaunch(Promise.resolve({ decision: { blocked: { reset_at_ms: resetAt } } }));
  expect(result).toEqual({ phase: "blocked", resetAt });
  expect(vi.getTimerCount()).toBe(0);
});

it("allows launch when usage is available or the probe fails or times out", async () => {
  vi.useFakeTimers();
  expect(await checkLaunch(Promise.resolve({ decision: "proceed" }))).toEqual({ phase: "launching" });
  expect(await checkLaunch(Promise.reject(new Error("offline")))).toEqual({ phase: "launching" });
  expect(vi.getTimerCount()).toBe(0);
  const pending = checkLaunch(new Promise(() => {}));
  await vi.advanceTimersByTimeAsync(25_000);
  expect(await pending).toEqual({ phase: "launching" });
});

it("locks both controls during work and shows the result on the closed button", () => {
  for (const phase of ["checking", "launching", "scheduling"] as const) {
    expect(launchButton({ phase }, false).disabled).toBe(true);
  }
  expect(launchButton({ phase: "scheduled" }, false)).toEqual({ disabled: false, label: "Scheduled" });
  expect(launchButton({ phase: "launched" }, true).label).toBe("Launched");
  expect(launchButton({ phase: "idle" }, true).label).toBe("Resume with Agent");
});
