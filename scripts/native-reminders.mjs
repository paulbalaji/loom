import timers from "node:timers/promises";

const reviewToken = /^[a-f0-9]{32}$/;

function leadMinutes(text) {
  const minutes = Number(text);
  if (!/^(0|[1-9]\d*)$/.test(text) || minutes > 10080)
    throw new Error("Expected MINUTES from 0 to 10080");
  return minutes;
}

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
  if (command === "remind-event") {
    const [id, source_id, text] = args;
    if (args.length !== 3)
      throw new Error("Expected remind-event ID SOURCE_ID MINUTES");
    return api("/reminders/event", {
      id,
      source_id,
      minutes: leadMinutes(text),
    });
  }
  if (command === "review-reminder") {
    const [id, token] = args;
    if (args.length !== 2 || !id || !reviewToken.test(token))
      throw new Error("Expected review-reminder ID TOKEN");
    return api("/reminders/review", { id, token });
  }
  if (command === "replace-reminder") {
    const [id, token, new_id, text] = args;
    if (args.length !== 4 || !id || !reviewToken.test(token) || !new_id)
      throw new Error("Expected replace-reminder ID TOKEN NEW_ID MINUTES");
    return api("/reminders/replace", {
      id,
      token,
      new_id,
      minutes: leadMinutes(text),
    });
  }
  const lists = new Map([
    ["reminders", "/reminders/list"],
    ["reminder-changes", "/reminders/changes"],
    ["inbox", "/inbox"],
  ]);
  if (lists.has(command)) {
    if (args.length > 1) throw new Error("Expected " + command + " [AFTER]");
    return api(lists.get(command), { after: args[0] });
  }
  const actions = new Map([
    ["reminder", "/reminders/status"],
    ["reminder-change", "/reminders/change"],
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
  let seen = new Set();
  for (;;) {
    let after;
    try {
      const current = new Set();
      do {
        const { items, next } = await api("/inbox", { after });
        for (const item of items) {
          // Erasure frees a linked ID for reuse, even between two polls.
          const key = item.source_id
            ? [item.id, item.source_id, item.due].join(":")
            : item.id;
          current.add(key);
          if (seen.has(key)) continue;
          console.log(JSON.stringify(item));
          seen.add(key);
        }
        after = next;
      } while (after);
      // Only drop absent keys after a complete scan, never on partial failure.
      seen = current;
    } catch (error) {
      const erasedCursor = after && error.status === 404;
      if (error.status && error.status < 500 && !erasedCursor) throw error;
      console.error("Reminder check failed. Retrying in one minute.");
    }
    await timers.setTimeout(60_000);
  }
}
