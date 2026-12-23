import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { calendarPage } from "./calendar.mjs";
import { client } from "./client.mjs";
import { gmailMessage, gmailPage } from "./gmail.mjs";

const roots = {
  gmail: "https://gmail.googleapis.com/gmail/v1/users/me/",
  calendar: "https://www.googleapis.com/calendar/v3/",
};
const instant = z.iso
  .datetime({ offset: true })
  .transform((v) => new Date(v).toISOString());

export function options(args) {
  const [service, ...flags] = args;
  if (service === "gmail") {
    const base = {
      service,
      bounds: null,
      restart: flags.includes("--restart"),
    };
    if (
      flags.every((f) => f === "--restart" || f === "--defer") &&
      new Set(flags).size === flags.length
    )
      return flags.includes("--defer") ? { ...base, defer: true } : base;
    const [action, slot] = flags;
    if (
      flags.length === 2 &&
      (action === "--retry" || action === "--import") &&
      /^[1-9]\d*$/.test(slot) &&
      Number.isSafeInteger(Number(slot))
    )
      return {
        ...base,
        defer: true,
        retry: Number(slot),
        ...(action === "--import" && { large: true }),
      };
  }
  const restart = flags.at(-1) === "--restart";
  const dates = restart ? flags.slice(0, -1) : flags;
  if (service === "calendar" && dates.length === 2) {
    const [from, until] = dates.map((v) => instant.parse(v));
    if (from < until) return { service, bounds: { from, until }, restart };
  }
  throw new Error("Invalid arguments");
}

export function googleGet(service, path, request = fetch) {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  let token;
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid() ||
      stat.mode & 0o077 ||
      stat.size > 16384
    )
      throw new Error("Expected private access token file");
    token = readFileSync(fd, "utf8").trim();
    if (!token || /\s/.test(token)) throw new Error("Invalid access token");
  } finally {
    closeSync(fd);
  }
  return async (resource, params = {}) => {
    const url = new URL(resource, roots[service]);
    if (!url.href.startsWith(roots[service]) || url.search || url.hash)
      throw new Error("Unexpected Google endpoint");
    url.search = new URLSearchParams(params).toString();
    const response = await request(url, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(30000),
      headers: { authorization: "Bearer " + token },
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(new Error("Google request failed"), {
        status: response.status,
      });
    }
    return response.json();
  };
}

export async function sync(config, get, api) {
  const { defer, large, ...selection } = config;
  const { service, bounds, retry } = selection;
  const mail = service === "gmail";
  const profile = await get(mail ? "profile" : "calendars/primary");
  const id = z
    .string()
    .trim()
    .min(1)
    .parse(mail ? profile.emailAddress : profile.id);
  const account = createHash("sha256").update(id).digest("hex");
  const binding = { ...selection, account };
  const { cursor, ticket, key } = await api("/sync/status", binding);
  let skipped = 0;
  async function filter(keys) {
    if (!keys.length) return [];
    const { excluded } = await api("/sync/check", { ...binding, ticket, keys });
    skipped = excluded.length;
    return keys.filter((_, i) => !excluded.includes(i));
  }
  let result;
  if (retry) {
    const change = await gmailMessage(get, key, { defer, large });
    result = { cursor: {}, more: false, changes: [change] };
  } else if (mail) {
    result = await gmailPage(
      (path, params) => (path === "profile" ? profile : get(path, params)),
      cursor,
      filter,
      defer,
    );
  } else result = await calendarPage(get, cursor, bounds, filter);
  const saved = await api("/sync/page", {
    ...config,
    account,
    ticket,
    ...result,
  });
  return {
    ...saved,
    processed: saved.processed + skipped,
    excluded: saved.excluded + skipped,
  };
}

export function failure(error) {
  if (["CALENDAR_SYNC_EXPIRED", "GMAIL_HISTORY_EXPIRED"].includes(error.code))
    return "Cursor expired. Repeat once with --restart to begin a full scan.";
  if (error.status === 401 || error.status === 403)
    return "Access denied. Check the provider and local owner credentials.";
  if (error.status === 409)
    return "Check the bound account and window, or retry after another sync.";
  if (error.status === 507)
    return "Deferred queue full. Resolve queued mail and retry this page.";
  if (error.status === 429) return "Rate limited. Retry later.";
  return "Page failed. Check the local Worker, private token file, connectivity and import limits. Retry from the last checkpoint.";
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let config;
  try {
    config = options(process.argv.slice(2));
    const get = googleGet(
      config.service,
      process.env["LOOM_" + config.service.toUpperCase() + "_TOKEN_FILE"],
    );
    const { processed, inserted, excluded, deferred, more } = await sync(
      config,
      get,
      client("LOOM_TOKEN"),
    );
    console.log(
      JSON.stringify({ processed, inserted, excluded, deferred, more }),
    );
  } catch (error) {
    console.error(
      config
        ? failure(error)
        : "Usage: npm run sync -- gmail [--restart] [--defer] | gmail --retry SLOT | gmail --import SLOT | calendar FROM UNTIL [--restart]",
    );
    process.exitCode = 1;
  }
}
