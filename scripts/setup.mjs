import { writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

const token = () => randomBytes(32).toString("hex");
try {
  writeFileSync(
    ".dev.vars",
    `LOOM_TOKEN=${token()}\nLOOM_READ_TOKEN=${token()}\n`,
    { mode: 0o600, flag: "wx" },
  );
  console.log("Created .dev.vars with separate owner and search credentials.");
} catch (error) {
  if (error.code !== "EEXIST") throw error;
}
