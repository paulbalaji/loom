import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { client } from "./client.mjs";

const native = process.argv[2] === "--native";
const args = process.argv.slice(native ? 3 : 2);
const [command, arg, extra, options] = args;
const api = native
  ? (await import("./service-config.mjs")).nativeClient("LOOM_TOKEN")
  : client("LOOM_TOKEN");

async function run() {
  if (native) {
    const commands = [
      "briefing",
      "import",
      "remember",
      "search",
      "source",
      "forget",
      "identity",
    ];
    if (!commands.includes(command))
      throw new Error("Native commands are " + commands.join(", "));
  }
  switch (command) {
    case "briefing": {
      if (!native)
        throw new Error(
          "Use npm run loom:native -- briefing [DATE] [TIMEZONE]",
        );
      const { Temporal } = await import("@js-temporal/polyfill");
      const zone = extra ?? Temporal.Now.timeZoneId();
      const day = arg
        ? Temporal.PlainDate.from(arg, { overflow: "reject" })
        : Temporal.Now.plainDateISO(zone);
      const start = (date) =>
        date
          .toZonedDateTime(zone)
          .toInstant()
          .toString({ smallestUnit: "millisecond" });
      return api("/briefing", {
        from: start(day),
        until: start(day.add({ days: 1 })),
      });
    }
    case "propose":
      return api("/claims", JSON.parse(arg));
    case "review":
      return api("/claims/review", JSON.parse(arg));
    case "claims":
      return api("/claims/search", JSON.parse(arg ?? "{}"));
    case "import": {
      const raw = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(readFileSync(extra));
      return api("/sources", {
        key: basename(extra),
        ...JSON.parse(options ?? "{}"),
        kind: arg,
        raw,
      });
    }
    case "remember":
      return api("/sources", {
        kind: "note",
        key: arg,
        raw: extra,
        ...JSON.parse(options ?? "{}"),
      });
    case "ask":
      return api("/chat", { message: arg, ...JSON.parse(extra ?? "{}") });
    case "search":
      return api("/search", { q: arg, ...JSON.parse(extra ?? "{}") });
    case "source":
      return api("/sources/" + arg);
    case "deferred":
      return api("/sync/deferred", {});
    case "forget-deferred":
      return api("/forget", { slot: Number(arg), confirm: extra });
    case "forget":
      return api("/forget", { kind: arg, key: extra, confirm: options });
    case "identity":
      return api("/identity", { entity: arg, aliases: args.slice(2) });
    case "remind":
      return api("/reminders", { due: arg, body: extra });
    case "inbox":
      return api("/inbox");
    case "ack":
    case "approve":
      return api("/" + command, { id: arg });
    case "watch": {
      const seen = new Set();
      for (;;) {
        try {
          const { reminders, replies } = await api("/inbox");
          for (const item of [...reminders, ...replies]) {
            if (seen.has(item.id)) continue;
            console.log(JSON.stringify(item));
            seen.add(item.id);
          }
          await api("/tick", {});
        } catch (error) {
          console.error(error.message);
        }
        await new Promise((resolve) => setTimeout(resolve, 60_000));
      }
    }
    case "tick":
      return api("/tick", {});
    default:
      throw new Error(
        "Use import, remember, ask, search, source, forget, deferred, forget-deferred, propose, review, claims, identity, remind, inbox, ack, approve, watch or tick",
      );
  }
}
try {
  console.log(JSON.stringify(await run(), null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
