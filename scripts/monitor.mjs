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
    tickAgeSeconds: count.nullable(),
    cronAgeSeconds: count.nullable(),
    tickFailure: z.enum(["reminders", "whatsapp", "indexing"]).nullable(),
  })
  .refine((s) => s.exhausted <= s.queued);

function stale(seconds) {
  return seconds === null || seconds >= 300;
}

async function probe(cron) {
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
    if (stale(metrics.oldestDueSeconds)) errors.push("overdue");
    if (stale(metrics.oldestExpiredSeconds)) errors.push("cleanup");
    if (stale(metrics.tickAgeSeconds)) errors.push("tick");
    if (cron && stale(metrics.cronAgeSeconds)) errors.push("cron");
    if (metrics.tickFailure) errors.push(metrics.tickFailure);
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

export function monitor({ cron = false } = {}) {
  let previous;
  return async () => {
    const start = performance.now();
    const report = await probe(cron);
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
  const args = process.argv.slice(2);
  const flags = new Set(args);
  if (
    flags.size !== args.length ||
    args.some((arg) => arg !== "--once" && arg !== "--cron")
  ) {
    console.error("Usage: node scripts/monitor.mjs [--once] [--cron]");
    process.exitCode = 2;
  } else {
    const poll = monitor({ cron: flags.has("--cron") });
    for (;;) {
      const event = await poll();
      if (event) console.log(JSON.stringify(event));
      if (flags.has("--once")) {
        process.exitCode = event.state === "alert" ? 1 : 0;
        break;
      }
      await sleep(60_000);
    }
  }
}
