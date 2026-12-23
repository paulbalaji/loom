import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const zig = process.env.ZIG || "zig";
const run = (...args) => execFileSync(zig, args, { stdio: "inherit" });
const version = execFileSync(zig, ["version"], { encoding: "utf8" }).trim();
const expected = readFileSync(
  new URL("../.zig-version", import.meta.url),
  "utf8",
).trim();
if (version !== expected)
  throw new Error(`Expected Zig ${expected}, found ${version}`);
// Apple SDK headers disable the loadable-extension API. Use Homebrew SQLite headers on macOS.
const sqlite =
  process.platform === "darwin"
    ? execFileSync("brew", ["--prefix", "sqlite"], { encoding: "utf8" }).trim()
    : null;
const headers = sqlite ? ["-I" + sqlite + "/include"] : [];
const file = join(
  "dist",
  process.platform === "darwin" ? "loom_cosine.dylib" : "loom_cosine.so",
);
mkdirSync("dist", { recursive: true });
if (process.argv[2] === "service") {
  const args = [
    "native/main.zig",
    "native/private.c",
    ...headers,
    "-DSQLITE_CORE",
    "native/sqlite.c",
    "-lc",
    ...(sqlite ? ["-L" + sqlite + "/lib"] : []),
    "-lsqlite3",
  ];
  run("fmt", "--check", "native");
  run("test", ...args);
  run("build-exe", ...args, "-O", "ReleaseSafe", "-femit-bin=dist/loomd");
  console.log("Built dist/loomd");
  process.exit(0);
}
run("fmt", "--check", "native/cosine.zig", "native/fusion.zig");
run("test", "native/cosine.zig");
run(
  "build-lib",
  "-dynamic",
  "-O",
  "ReleaseFast",
  "-lc",
  ...headers,
  "native/cosine.zig",
  "native/sqlite.c",
  "-femit-bin=" + file,
);
console.log("Built", file);
