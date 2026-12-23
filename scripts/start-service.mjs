import { accessSync, constants } from "node:fs";
import { fileURLToPath } from "node:url";
import { initialize } from "./service-config.mjs";

const args = process.argv.slice(2);
if (
  args.length > 1 ||
  (args.length && !["--workspace", "--manage"].includes(args[0]))
)
  throw new Error("Usage: npm run dev:native [-- --workspace|--manage]");
const path = fileURLToPath(new URL("../dist/loomd", import.meta.url));
try {
  accessSync(path, constants.X_OK);
} catch {
  throw new Error("Run npm run build:service before starting Loom");
}
const env = initialize(args[0] === "--manage");
try {
  process.execve(path, [path], {
    ...env,
    LOOM_WORKSPACE: args.length ? "1" : "0",
  });
} catch {
  throw new Error("Failed to start dist/loomd");
}
