import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { client } from "./client.mjs";

const native = process.argv[2] === "--native";
const args = process.argv.slice(native ? 3 : 2);
const [command, arg, extra, options] = args;
const api = native
  ? (await import("./service-config.mjs")).nativeClient(
      command === "ask" ? "LOOM_READ_TOKEN" : "LOOM_TOKEN",
    )
  : client("LOOM_TOKEN");

async function run() {
  if (native) {
    const questions = [
      "ask",
      "chat",
      "threads",
      "history",
      "evidence",
      "forget-thread",
    ];
    if (questions.includes(command)) {
      const { questionCommand } = await import("./native-ask.mjs");
      return questionCommand(api, args);
    }
    const reminders = [
      "remind",
      "remind-event",
      "reminder",
      "reminders",
      "reminder-changes",
      "reminder-change",
      "review-reminder",
      "replace-reminder",
      "inbox",
      "ack",
      "cancel-reminder",
      "watch-reminders",
    ];
    if (reminders.includes(command)) {
      const { reminderCommand } = await import("./native-reminders.mjs");
      return reminderCommand(api, args);
    }
    const files = new Map([
      ["provider-page", "/sync/page"],
      ["provider-retry", "/sync/retry"],
      ["sync-page", "/sync/page"],
      ["sync-state", "/sync/state"],
      ["sync-deferred", "/sync/deferred"],
      ["sync-retry", "/sync/retry"],
      ["embedding", "/embeddings"],
      ["relationship-propose", "/relationships"],
      ["relationship-review", "/relationships/review"],
      ["relationship-history", "/relationships/history"],
      ["relationships", "/relationships/search"],
    ]);
    const commands = [
      ...questions,
      ...reminders,
      ...files.keys(),
      "provider-export",
      "index",
      "hybrid",
      "briefing",
      "briefing-due",
      "watch-briefing",
      "import",
      "remember",
      "search",
      "source",
      "versions",
      "forget",
      "identity",
    ];
    if (!commands.includes(command))
      throw new Error("Native commands are " + commands.join(", "));
    if (command === "versions") {
      if (!arg || !extra || args.length > 4)
        throw new Error("Expected versions KIND KEY [BEFORE]");
      return api("/sources/versions", {
        kind: arg,
        key: extra,
        before: options,
      });
    }
    if (command === "provider-export") {
      if (!/^[a-f0-9]{64}$/.test(arg ?? "") || !extra || options !== undefined)
        throw new Error("Expected a source ID and a new destination file");
      const source = await api("/sources/" + arg);
      if (!source.original.provider_raw)
        throw new Error("No provider bytes stored for this source");
      const bytes = Buffer.from(source.original.provider_raw, "base64url");
      try {
        writeFileSync(extra, bytes, { flag: "wx", mode: 0o600, flush: true });
      } catch {
        throw new Error(
          "Could not write provider original. Choose a new file.",
        );
      }
      return { id: source.id, bytes: bytes.length };
    }
    if (files.has(command)) {
      if (!arg || extra !== undefined)
        throw new Error("Expected one JSON file");
      let data;
      try {
        data = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(arg)),
        );
      } catch {
        throw new Error("Could not read UTF-8 JSON file");
      }
      if (!data || Array.isArray(data) || typeof data !== "object")
        throw new Error("Expected a JSON object");
      if (command === "provider-page" || command === "provider-retry") {
        const { normalizePage } = await import("./native-provider.mjs");
        try {
          data = await normalizePage(data);
        } catch {
          throw new Error(
            "Invalid provider page. Check the binding, item IDs and encoding.",
          );
        }
        if (command === "provider-retry" && data.deferred?.length)
          throw new Error(
            "Item is still unreadable or oversized. The retry queue is unchanged.",
          );
      }
      return api(files.get(command), data);
    }
    if (command === "index" || command === "hybrid") {
      const { indexBatch, hybrid } = await import("./native-embeddings.mjs");
      return command === "index"
        ? indexBatch(api, arg)
        : hybrid(api, arg, extra, JSON.parse(options ?? "{}"));
    }
  }
  switch (command) {
    case "briefing":
    case "briefing-due":
    case "watch-briefing": {
      if (!native || options !== undefined)
        throw new Error(
          "Use npm run loom:native -- briefing [DATE] [TIMEZONE] or watch-briefing HH:MM [TIMEZONE]",
        );
      const { dailyWindow, watchBriefing } =
        await import("./native-briefing.mjs");
      if (command === "briefing")
        return api("/briefing", dailyWindow(arg, extra));
      if (!arg) throw new Error("Expected a daily time in HH:MM format");
      if (command === "briefing-due")
        return api("/briefing/due", dailyWindow(undefined, extra, arg));
      return watchBriefing(api, arg, extra);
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
    case "ack-reply":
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
    case "indexing":
      return api("/ops/indexing");
    case "index-batches": {
      const limit = Number(arg);
      if (
        args.length !== 2 ||
        !/^[1-9]\d*$/.test(arg) ||
        !Number.isSafeInteger(limit)
      )
        throw new Error("Use index-batches COUNT with a positive integer");
      let indexed = 0;
      for (let batches = 1; ; batches++) {
        const batch = await api("/index", {});
        indexed += batch.indexed;
        if (!batch.more || batches === limit)
          return { indexed, batches, more: batch.more };
      }
    }
    case "tick":
      return api("/tick", {});
    default:
      throw new Error(
        "Use import, remember, ask, search, source, forget, deferred, forget-deferred, propose, review, claims, identity, remind, inbox, ack, ack-reply, approve, watch, indexing, index-batches or tick",
      );
  }
}
try {
  console.log(JSON.stringify(await run(), null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
