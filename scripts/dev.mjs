import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { exclusiveLocal, LocalBusy } from "./local.mjs";

try {
  await exclusiveLocal(async () => {
    const cli = fileURLToPath(
      new URL("bin/wrangler.js", import.meta.resolve("wrangler/package.json")),
    );
    const child = spawn(
      process.execPath,
      [cli, "dev", "--local", "--ip", "127.0.0.1", ...process.argv.slice(2)],
      { stdio: "inherit" },
    );
    for (const signal of ["SIGINT", "SIGTERM"])
      process.on(signal, () => child.kill(signal));
    const [code] = await once(child, "exit");
    process.exitCode = code ?? 1;
  });
} catch (error) {
  if (!(error instanceof LocalBusy)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
