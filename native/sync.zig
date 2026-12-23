const std = @import("std");
const Archive = @import("archive.zig").Archive;
const records = @import("records.zig");
const Allocator = std.mem.Allocator;
const Text = []const u8;

const Binding = struct {
    provider: Text,
    account: Text,

    fn validate(self: Binding) !void {
        if (!std.mem.eql(u8, self.provider, "gmail") and !std.mem.eql(u8, self.provider, "calendar")) return error.InvalidInput;
        if ((try records.label(self.account)).len != self.account.len) return error.InvalidInput;
    }
};

const Item = struct {
    key: Text,
    raw: Text,
    title: ?Text = null,
    at: ?Text = null,
    until: ?Text = null,
    entities: []const Text = &.{},
    original: ?Text = null,
};

const Page = struct {
    provider: Text,
    account: Text,
    expected: ?Text = null,
    items: []const Item,
    deferred: ?[]const struct { key: Text, reason: Text } = null,
    removed: ?[]const Text = null,
};

fn current(db: *Archive, alloc: Allocator, binding: Binding) !?Text {
    try binding.validate();
    return db.query(alloc, "SELECT checkpoint FROM sync_state WHERE provider=? AND account=?", &.{ binding.provider, &records.digest(binding.account) });
}

pub fn state(db: *Archive, alloc: Allocator, body: Text) !Text {
    const binding = try records.parse(Binding, alloc, body);
    const value = try current(db, alloc, binding) orelse return "{\"checkpoint\":null}";
    return records.json(alloc, .{ .checkpoint = value });
}

pub fn deferred(db: *Archive, alloc: Allocator, body: Text) !Text {
    const binding = try records.parse(Binding, alloc, body);
    try binding.validate();
    return try db.query(alloc,
        \\SELECT json_object('items',json_group_array(json_object('key',remote_id,'source_key',source_key,
        \\ 'reason',reason,'attempts',attempts))) FROM (SELECT * FROM sync_deferred
        \\ WHERE provider=? AND account=? ORDER BY remote_id)
    , &.{ binding.provider, &records.digest(binding.account) }) orelse error.Sqlite;
}

fn sourceFor(alloc: Allocator, key: Text, item: Item) !records.Source {
    var source = try records.Source.validated(.{
        .kind = "document",
        .key = item.key,
        .raw = item.raw,
        .title = item.title,
        .at = item.at,
        .until = item.until,
        .entities = item.entities,
    }, alloc);
    source.key = key;
    return source;
}

fn validateOriginal(alloc: Allocator, encoded: Text) !void {
    const decoder = &std.base64.url_safe_no_pad.Decoder;
    const size = decoder.calcSizeForSlice(encoded) catch return error.InvalidInput;
    if (size == 0) return error.InvalidInput;
    if (size > 500_000) return error.TooLarge;
    const bytes = try alloc.alloc(u8, size);
    defer alloc.free(bytes);
    decoder.decode(bytes, encoded) catch return error.InvalidInput;
}

fn envelope(alloc: Allocator, source: records.Source, original: ?Text, revision: ?Text) !Text {
    // Keep the provider bytes in the hashed envelope, never in the passage index.
    return records.json(alloc, .{
        .kind = source.kind,
        .key = source.key,
        .raw = source.raw,
        .title = source.title,
        .at = source.at,
        .until = source.until,
        .entities = source.entities,
        .provider_raw = original,
        .revision = revision,
    });
}

fn store(db: *Archive, alloc: Allocator, key: Text, item: Item, revision: Text) !bool {
    const source = try sourceFor(alloc, key, item);
    // Compare the current normalized document only. A later return to an
    // older value needs its own revision and historical visibility interval.
    // Legacy redelivery of the same text must not drop an existing original.
    if (try db.query(alloc,
        \\SELECT CASE
        \\ WHEN json_remove(blob,'$.revision')=?3 THEN 'same'
        \\ WHEN ?4='legacy' AND json_type(blob,'$.provider_raw')='text'
        \\ THEN CASE WHEN json_remove(blob,'$.revision','$.provider_raw')=?3 THEN 'same' ELSE 'conflict' END
        \\END FROM sources JOIN originals USING(id)
        \\WHERE kind=?1 AND source_key=?2 AND superseded_at IS NULL
    , &.{ source.kind, source.key, try envelope(alloc, source, item.original, null), if (item.original == null) "legacy" else "complete" })) |status| {
        if (std.mem.eql(u8, status, "conflict")) return error.Conflict;
        return false;
    }
    const blob = try envelope(alloc, source, item.original, revision);
    const chunks = try source.passages(alloc);
    return db.putInTransaction(alloc, &records.digest(blob), blob, source.kind, source.key, chunks.bytes);
}

pub fn apply(db: *Archive, alloc: Allocator, body: Text) !Text {
    return processPage(db, alloc, body, false);
}

pub fn retry(db: *Archive, alloc: Allocator, body: Text) !Text {
    return processPage(db, alloc, body, true);
}

fn processPage(db: *Archive, alloc: Allocator, body: Text, retrying: bool) !Text {
    const page = try records.parse(Page, alloc, body);
    const pending = page.deferred orelse &.{};
    const removed = page.removed orelse &.{};
    const pending_start = page.items.len + removed.len;
    const count = pending_start + pending.len;
    if (count > 10) return error.InvalidInput;
    if (retrying and (page.expected == null or count != 1 or page.deferred != null or
        (page.removed != null and removed.len != 1))) return error.InvalidInput;
    for (page.items) |item| if (item.original) |encoded| try validateOriginal(alloc, encoded);
    if (page.expected) |expected| {
        if (!records.lowerHex(expected, 64)) return error.InvalidInput;
    }
    // Chaining the prior checkpoint into the page digest makes only the last
    // committed request replayable, including after a lost HTTP response.
    const hash = records.digest(try records.json(alloc, page));
    const checkpoint: Text = if (retrying) page.expected.? else &hash;
    const account = records.digest(page.account);
    try db.exec("BEGIN IMMEDIATE");
    errdefer db.exec("ROLLBACK") catch {};
    const previous = try current(db, alloc, .{ .provider = page.provider, .account = page.account }) orelse "";
    const replayed = !retrying and std.mem.eql(u8, previous, checkpoint);
    var inserted: usize = 0;
    var excluded: usize = 0;
    if (!replayed) {
        if (!std.mem.eql(u8, previous, page.expected orelse "")) return error.Conflict;
        var seen: [10]Text = undefined;
        for (0..count) |i| {
            const delayed = if (i < pending_start) null else pending[i - pending_start];
            const remote = if (delayed) |d| d.key else if (i < page.items.len) page.items[i].key else removed[i - page.items.len];
            if (remote.len == 0 or remote.len > 256) return error.InvalidInput;
            for (remote) |c| if (!std.ascii.isAlphanumeric(c) and c != '-' and c != '_') return error.InvalidInput;
            for (seen[0..i]) |other| if (std.mem.eql(u8, remote, other)) return error.InvalidInput;
            seen[i] = remote;
            const key = try alloc.print("loom-sync:{s}:{s}:{s}", .{ page.provider, account, records.digest(remote) });
            if (delayed) |d| {
                if (!std.mem.eql(u8, d.reason, "oversize") and !std.mem.eql(u8, d.reason, "unreadable")) return error.InvalidInput;
            }
            const calendar = std.mem.eql(u8, page.provider, "calendar");
            const was_deferred = (calendar or retrying) and try db.query(alloc, "SELECT 1 FROM sync_deferred WHERE source_key=?", &.{key}) != null;
            if (retrying and !was_deferred) return error.Conflict;
            if (try db.query(alloc, "SELECT 1 FROM sync_exclusions WHERE source_key=?", &.{key}) != null) {
                excluded += 1;
            } else if (delayed) |d| {
                try db.run(
                    \\INSERT INTO sync_deferred(source_key,provider,account,remote_id,reason,attempts) VALUES(?,?,?,?,?,1)
                    \\ON CONFLICT(source_key) DO UPDATE SET reason=excluded.reason,attempts=attempts+1
                , &.{ key, page.provider, &account, remote, d.reason });
                if (calendar and !was_deferred) try refreshNotices(db, key, true);
            } else {
                const importing = i < page.items.len;
                const changed = if (importing) try store(db, alloc, key, page.items[i], checkpoint) else try db.retire(alloc, "document", key);
                if (importing and changed) inserted += 1;
                try db.run("DELETE FROM sync_deferred WHERE source_key=?", &.{key});
                if (calendar and (changed or was_deferred)) try refreshNotices(db, key, false);
            }
        }
        if (pending.len != 0 and try db.query(alloc, "SELECT 1 FROM sync_deferred WHERE provider=? AND account=? LIMIT 1 OFFSET 1000", &.{ page.provider, &account }) != null) return error.Conflict;
        if (!retrying) try db.run(
            \\INSERT INTO sync_state(provider,account,checkpoint) VALUES(?,?,?)
            \\ON CONFLICT(provider,account) DO UPDATE SET checkpoint=excluded.checkpoint
        , &.{ page.provider, &account, checkpoint });
    }
    const result = try records.json(alloc, .{ .checkpoint = checkpoint, .inserted = inserted, .excluded = excluded, .replayed = replayed });
    try db.exec("COMMIT");
    return result;
}

// Keep one notice per reminder. A new version can change the proposed
// replacement even if the reminder was cancelled several revisions ago.
// A resolved deferral with no edit leaves the original reminder pending.
fn refreshNotices(db: *Archive, key: Text, paused: bool) !void {
    try db.run(
        \\UPDATE reminders SET review_token=CASE
        \\ WHEN state='cancelled' OR ?2='deferred' THEN lower(hex(randomblob(16))) END
        \\WHERE (review_token IS NOT NULL OR state='pending')
        \\ AND source_id IN (SELECT id FROM sources WHERE kind='document' AND source_key=?1)
    , &.{ key, if (paused) "deferred" else "resolved" });
}
