import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { client } from "./client.mjs";

const route = "/ops";
const count = z.int().nonnegative();
const sample = z
  .object({
    queued: count,
    exhausted: count,
    oldestDueSeconds: count,
    oldestExpiredSeconds: count,
    uncertain: count,
  })
  .refine((s) => s.exhausted <= s.queued);

async function probe() {
  let api;
  try {
    api = client("LOOM_TOKEN");
  } catch {
    return { errors: ["config"] };
  }
  try {
    const response = await api(route, undefined, AbortSignal.timeout(10_000));
    const result = sample.safeParse(response);
    if (!result.success) return { errors: ["invalid"] };
    const metrics = result.data;
    const errors = [];
    if (metrics.exhausted) errors.push("exhausted");
    if (metrics.uncertain) errors.push("uncertain");
    if (metrics.oldestDueSeconds >= 300) errors.push("overdue");
    if (metrics.oldestExpiredSeconds >= 300) errors.push("cleanup");
    return { errors, metrics };
  } catch (error) {
    // Response text and exception messages may contain private data.
    if (error?.name === "TimeoutError") return { errors: ["timeout"] };
    if (error?.status === 401 || error?.status === 403)
      return { errors: ["auth"] };
    if (error?.status) return { errors: ["http"] };
    if (error instanceof SyntaxError) return { errors: ["invalid"] };
    return { errors: ["unreachable"] };
  }
}

export function monitor() {
  let previous;
  return async () => {
    const start = performance.now();
    const report = await probe();
    const { errors, metrics } = report;
    const key = errors.length
      ? [errors.join(","), metrics?.uncertain, metrics?.exhausted].join("/")
      : "";
    if (key === previous) return;
    const state = key ? "alert" : previous ? "cleared" : "ok";
    previous = key;
    return {
      at: new Date().toISOString(),
      route,
      durationMs: Math.round(performance.now() - start),
      state,
      ...report,
    };
  };
}

if (import.meta.main) {
  const once = process.argv[2] === "--once";
  if (process.argv.length !== (once ? 3 : 2)) {
    console.error("Usage: node scripts/monitor.mjs [--once]");
    process.exitCode = 2;
  } else {
    const poll = monitor();
    for (;;) {
      const event = await poll();
      if (event) console.log(JSON.stringify(event));
      if (once) {
        process.exitCode = event.state === "alert" ? 1 : 0;
        break;
      }
      await sleep(60_000);
    }
  }
}
