import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const zig = process.env.ZIG || "zig";
const run = (...args) => execFileSync(zig, args, { stdio: "inherit" });
const version = execFileSync(zig, ["version"], { encoding: "utf8" }).trim();
if (version !== "0.17.1")
  throw new Error("Expected Zig 0.17.1, found " + version);
// Apple SDK headers disable the loadable-extension API. Use Homebrew SQLite headers on macOS.
const headers =
  process.platform === "darwin"
    ? [
        "-I" +
          execFileSync("brew", ["--prefix", "sqlite"], {
            encoding: "utf8",
          }).trim() +
          "/include",
      ]
    : [];
const file = join(
  "dist",
  process.platform === "darwin" ? "loom_cosine.dylib" : "loom_cosine.so",
);
mkdirSync("dist", { recursive: true });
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
