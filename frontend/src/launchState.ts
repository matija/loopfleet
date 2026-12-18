import type { AgentUsageCheck } from "./types";

export type LaunchState =
  | { phase: "idle" | "options" | "checking" | "launching" | "scheduling" | "launched" | "scheduled" }
  | { phase: "blocked"; resetAt: number | null }
  | { phase: "error"; message: string };

export function launchButton(state: LaunchState, repair: boolean) {
  switch (state.phase) {
    case "checking": return { disabled: true, label: "Checking…" };
    case "launching": return { disabled: true, label: "Launching…" };
    case "scheduling": return { disabled: true, label: "Scheduling…" };
    case "launched": return { disabled: false, label: "Launched" };
    case "scheduled": return { disabled: false, label: "Scheduled" };
    default: return { disabled: false, label: repair ? "Resume with Agent" : "Run" };
  }
}

export async function checkLaunch(probe: Promise<Pick<AgentUsageCheck, "decision">>): Promise<LaunchState> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const check = await Promise.race([
      probe.catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 25_000);
      }),
    ]);
    if (check && check.decision !== "proceed") {
      return { phase: "blocked", resetAt: check.decision.blocked.reset_at_ms };
    }
    return { phase: "launching" };
  } finally {
    clearTimeout(timer);
  }
}
