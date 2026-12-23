export const model = "fixture-v1";

// Paired components keep background vectors orthogonal to a cycling query.
// Every parcel is a weaker match, tied across many semantic search pages.
export function embedder(dimensions) {
  const axis = Array.from(
    { length: dimensions },
    (_, i) => 1 + ((i >> 1) % 17) / 32,
  );
  return (text) => {
    if (!text.includes("\n"))
      return /cycling|helmet/i.test(text) ? axis.slice() : axis.map((x) => -x);
    if (/bicycle helmet|headgear/.test(text)) return axis.slice();
    const parcel = text.includes("Lee: Parcel ");
    return axis.map((x, i) => x * ((parcel ? 1 : 0) + (i % 2 ? 1.25 : -1.25)));
  };
}

export function outbound(dimensions) {
  const embed = embedder(dimensions);
  return async (req) => {
    if (req.url !== "http://127.0.0.1:11434/api/embed")
      throw new Error("Unexpected provider request");
    const body = await req.json();
    if (body.model !== model) throw new Error("Unexpected fixture model");
    return Response.json({ embeddings: body.input.map(embed) });
  };
}

export async function snapshotRows(db) {
  const rows = {};
  for (const table of ["sources", "passages", "identities"]) {
    const page = db.prepare(
      `SELECT * FROM ${table} ORDER BY rowid LIMIT 64 OFFSET ?`,
    );
    const records = [];
    for (;;) {
      const { results } = await page.bind(records.length).all();
      records.push(...results);
      if (results.length < 64) break;
    }
    rows[table] = records;
  }
  return rows;
}

export async function fixture({ count = 640, dimensions = 768, persist } = {}) {
  const { createTestWorker } = await import("./worker.mjs");
  const { mf, db, api } = await createTestWorker({
    ...(persist && { resourcePersistencePath: persist }),
    bindings: { OLLAMA_EMBED_MODEL: model },
    outboundService: outbound(dimensions),
  });
  try {
    const date = (time) => `2025-03-10T${time}:00.000Z`;
    const add = (key, raw, extra = {}) =>
      api("/sources", { kind: "note", key, raw, at: date("08:00"), ...extra });
    await api("/identity", {
      entity: "ada@example.test",
      aliases: ["Ada", "A. Green"],
    });
    await add("gear", "The bicycle helmet is in the shed.", {
      entities: ["Ada"],
    });
    const legacy = await add("legacy", "Spare headgear", { entities: ["Ray"] });
    const stale = await add("venue", "Recital at Saffron Hall.");
    await add("erased", "Periwinkle");
    await api("/tick", {});
    const asOf = (await api("/sources/" + stale.id)).recorded_at;
    const target = { kind: "note", key: "erased" };
    const { confirm } = await api("/forget", target);
    await api("/forget", { ...target, confirm });
    await add("venue", "Recital at Copper Hall.");
    await add("question", "Where is the helmet?", {
      kind: "chat",
      entities: ["Pat"],
    });
    await add("shop", "Helmet shop hours.");
    await add("notebook", "orbit ".repeat(210) + "quartz prism", {
      kind: "document",
    });
    const meetings = [
      ["0845", "0915"],
      ["0900", "0930"],
      ["0930", "1000"],
    ];
    const events = meetings.map(([start, end], i) =>
      [
        "BEGIN:VEVENT",
        "UID:event" + i,
        "SUMMARY:Briefing " + i,
        "LOCATION:Room " + i,
        "DTSTART:20250310T" + start + "00Z",
        "DTEND:20250310T" + end + "00Z",
        "ATTENDEE:mailto:ada@example.test",
        "END:VEVENT",
      ].join("\r\n"),
    );
    await add(
      "meetings",
      ["BEGIN:VCALENDAR", "VERSION:2.0", ...events, "END:VCALENDAR"].join(
        "\r\n",
      ),
      { kind: "calendar" },
    );
    const used = await db
      .prepare("SELECT count(*) AS n FROM passages")
      .first("n");
    if (count < used + 5)
      throw new Error("Fixture needs at least five parcels");
    for (let offset = used; offset < count; offset += 2000) {
      const messages = Array.from(
        { length: Math.min(count - offset, 2000) },
        (_, i) => `14/02/2025, 14:00 - Lee: Parcel ${offset + i}`,
      );
      await add("parcels-" + offset, messages.join("\n"), {
        kind: "whatsapp",
        dateOrder: "DMY",
        offset: "+00:00",
      });
    }
    while ((await api("/tick", {})).indexed) {
      /* drain real index batches */
    }
    await db
      .prepare("UPDATE passages SET model='fixture-old' WHERE source_id=?")
      .bind(legacy.id)
      .run();
    const originals = new Map();
    const bucket = await mf.getR2Bucket("ORIGINALS");
    for (const { key } of (await bucket.list()).objects)
      originals.set(key, await (await bucket.get(key)).text());
    const queries = [
      { q: "cycling", limit: 5 },
      { q: "helmet", limit: 5 },
      { q: "cycling", entity: "A. Green", limit: 5 },
      { q: "cycling", entity: "Ray", limit: 5 },
      { q: "headgear", kind: "note", limit: 5 },
      { q: "recital", limit: 5 },
      { q: "recital", asOf, limit: 5 },
      { q: "Saffron", limit: 5 },
      { q: "prism", kind: "document", limit: 5 },
      {
        q: "briefing",
        entity: "Ada",
        from: date("09:15"),
        until: date("09:30"),
        limit: 5,
      },
      { q: "", kind: "calendar", limit: 5 },
      { q: "Where is the helmet?", entity: "Pat", limit: 5 },
      { q: "Where is the helmet?", kind: "chat", limit: 5 },
      { q: "parcel", kind: "whatsapp", limit: 5 },
      { q: "Periwinkle", limit: 5 },
      { q: "absent", limit: 5 },
    ];
    return {
      mf,
      db,
      api,
      queries,
      model,
      embed: embedder(dimensions),
      originals,
    };
  } catch (error) {
    await mf.dispose();
    throw error;
  }
}
