import timers from "node:timers/promises";

async function readBody() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 4000) throw new Error("Reminder exceeds 4000 bytes");
    chunks.push(chunk);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(
    Buffer.concat(chunks),
  );
}

export async function reminderCommand(api, [command, ...args]) {
  if (command === "remind") {
    if (args.length !== 3) throw new Error("Expected remind ID DUE BODY");
    const [id, due, text] = args;
    const body = text === "-" ? await readBody() : text;
    return api("/reminders", { id, due, body });
  }
  if (command === "reminders" || command === "inbox") {
    if (args.length > 1) throw new Error("Expected " + command + " [AFTER]");
    return api(command === "inbox" ? "/inbox" : "/reminders/list", {
      after: args[0],
    });
  }
  const actions = new Map([
    ["reminder", "/reminders/status"],
    ["ack", "/ack"],
    ["cancel-reminder", "/reminders/cancel"],
  ]);
  if (actions.has(command)) {
    if (args.length !== 1) throw new Error("Expected " + command + " ID");
    return api(actions.get(command), { id: args[0] });
  }
  if (command !== "watch-reminders" || args.length)
    throw new Error("Expected watch-reminders without arguments");
  // Printing a reminder never acknowledges it. Start at the first page
  // each minute so a newly added overdue reminder isn't skipped.
  const seen = new Set();
  for (;;) {
    try {
      let after;
      do {
        const { items, next } = await api("/inbox", { after });
        for (const item of items) {
          if (seen.has(item.id)) continue;
          console.log(JSON.stringify(item));
          seen.add(item.id);
        }
        after = next;
      } while (after);
    } catch (error) {
      if (error.status && error.status < 500) throw error;
      console.error("Reminder check failed. Retrying in one minute.");
    }
    await timers.setTimeout(60_000);
  }
}
