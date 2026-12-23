import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export class LocalBusy extends Error {}

// Keep the lock outside the data directory, including during restore. SQLite
// releases it when the owning process exits, even if shutdown was interrupted.
export async function exclusiveLocal(action) {
  mkdirSync(".wrangler", { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(".wrangler/local-lock.sqlite");
  try {
    try {
      lock.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      if (error.errcode !== 5) throw error;
      throw new LocalBusy(
        "Local store busy. Stop Loom and other local maintenance first.",
      );
    }
    return await action();
  } finally {
    lock.close();
  }
}

export async function local(path, action) {
  const { getPlatformProxy } = await import("wrangler");
  const proxy = await getPlatformProxy({
    configPath: "wrangler.jsonc",
    persist: { path: join(path, "v3") },
    remoteBindings: false,
    envFiles: [],
  });
  try {
    return await action(proxy.env);
  } finally {
    await proxy.dispose();
  }
}
