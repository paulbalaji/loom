import { loopback } from "./client.mjs";
import { randomBytes } from "node:crypto";
import {
  constants,
  fstatSync,
  openSync,
  closeSync,
  readFileSync,
  realpathSync,
  lstatSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

export const dir = resolve(
  process.env.LOOM_NATIVE_DIR ||
    fileURLToPath(new URL("../private/native", import.meta.url)),
);
export const port = Number(process.env.LOOM_NATIVE_PORT ?? 8788);
if (!Number.isInteger(port) || port < 0 || port > 65535)
  throw new Error("Invalid native port");

function check(info) {
  if (info.uid !== process.getuid() || info.mode & 0o077)
    throw new Error("Expected private native service files");
}

const credentials = new Map([
  ["LOOM_TOKEN", "owner.token"],
  ["LOOM_READ_TOKEN", "search.token"],
  ["LOOM_MANAGE_TOKEN", "manage.token"],
]);

export function nativeToken(key) {
  const info = lstatSync(dir);
  check(info);
  if (!info.isDirectory()) throw new Error("Expected native directory");
  const file = join(dir, credentials.get(key));
  const fd = openSync(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    check(stat);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024)
      throw new Error("Invalid native credential file");
    const token = readFileSync(fd, "utf8").trim();
    if (!/^[!-~]{32,1024}$/.test(token))
      throw new Error("Invalid native credential");
    return token;
  } finally {
    closeSync(fd);
  }
}

export function initialize(manage = false) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  check(info);
  if (!info.isDirectory()) throw new Error("Expected private directory");
  const env = {
    LOOM_DB: join(realpathSync(dir), "archive.sqlite"),
    LOOM_PORT: String(port),
  };
  for (const [key, name] of credentials) {
    if (key === "LOOM_MANAGE_TOKEN" && !manage) continue;
    try {
      writeFileSync(join(dir, name), randomBytes(32).toString("hex") + "\n", {
        flag: "wx",
        mode: 0o600,
      });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    env[key] = nativeToken(key);
  }
  return env;
}

export function nativeClient(key) {
  return loopback(nativeToken(key), port);
}
