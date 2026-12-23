import { accessSync, constants } from "node:fs";
import { fileURLToPath } from "node:url";
import { initialize } from "./service-config.mjs";

const args = process.argv.slice(2);
if (args.length > 1 || (args.length && args[0] !== "--workspace"))
  throw new Error("Usage: npm run dev:native [-- --workspace]");
const path = fileURLToPath(new URL("../dist/loomd", import.meta.url));
try {
  accessSync(path, constants.X_OK);
} catch {
  throw new Error("Run npm run build:service before starting Loom");
}
const env = initialize();
try {
  process.execve(path, [path], {
    ...env,
    LOOM_WORKSPACE: args.length ? "1" : "0",
  });
} catch {
  throw new Error("Failed to start dist/loomd");
}
