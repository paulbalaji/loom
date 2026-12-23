import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { client } from "./client.mjs";

const [command, arg, extra, options] = process.argv.slice(2);
const api = client("LOOM_TOKEN");

async function run() {
  switch (command) {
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
      return api("/identity", { entity: arg, aliases: process.argv.slice(4) });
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
