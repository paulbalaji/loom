const std = @import("std");
const semantic = @import("semantic.zig");
const sync = @import("sync.zig");
const relationships = @import("relationships.zig");
const records = @import("records.zig");
const reminders = @import("reminders.zig");
const threads = @import("threads.zig");
const Archive = @import("archive.zig").Archive;
const Allocator = std.mem.Allocator;
const Text = []const u8;

fn eq(a: Text, b: Text) bool {
    return std.mem.eql(u8, a, b);
}

const Search = struct {
    q: Text = "",
    kind: ?Text = null,
    entity: ?Text = null,
    from: ?Text = null,
    until: ?Text = null,
    asOf: ?Text = null,
    limit: u8 = 6,
    embedding: ?semantic.Embedding = null,
};

// Bind the complete expression as one parameter. User text is never FTS syntax.
fn keywords(alloc: Allocator, q: Text) !Text {
    if (q.len > 4000 or std.mem.findScalar(u8, q, 0) != null) return error.InvalidInput;
    var tokens = std.mem.tokenizeAny(u8, q, " \r\n\t!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~");
    var words: std.ArrayList(Text) = .empty;
    var fallback: std.ArrayList(Text) = .empty;
    while (tokens.next()) |raw| {
        const token = try std.ascii.allocLowerString(alloc, raw);
        const ignored = " who what where when why how a an the is are was were do did does have has had to for from at of in on and or with my me i can you tell about ";
        const stop = std.mem.find(u8, ignored, try alloc.print(" {s} ", .{token})) != null;
        const list = if (stop) &fallback else &words;
        if (list.items.len == 24) continue;
        for (list.items) |existing| {
            if (eq(existing, token)) break;
        } else try list.append(alloc, token);
        if (words.items.len == 24) break;
    }
    if (words.items.len == 0) words = fallback;
    if (words.items.len == 0) return error.InvalidInput;
    return alloc.print("\"{s}\"", .{try std.mem.join(alloc, "\" OR \"", words.items)});
}

const select = "SELECT json_object('semantic','off'," ++ hits;
pub const hits =
    \\'hits',json_group_array(json_object(
    \\ 'id',id,'source_id',source_id,'ordinal',ordinal,'kind',kind,'source_key',source_key,
    \\ 'recorded_at',recorded_at,'starts',starts,'ends',ends,'title',title,'body',body,'entities',json(entities))))
    \\FROM (SELECT p.id,p.source_id,p.ordinal,s.kind,s.source_key,s.recorded_at,p.starts,p.ends,p.title,p.body,p.entities
    \\ FROM passages p JOIN sources s ON s.id=p.source_id
;
const scope =
    \\ WHERE ((?1='' AND s.superseded_at IS NULL AND NOT EXISTS(
    \\ SELECT 1 FROM sync_deferred d WHERE d.source_key=s.source_key AND d.provider='calendar'))
    \\ OR (?1<>'' AND s.recorded_at<=?1 AND (s.superseded_at IS NULL OR s.superseded_at>?1)))
    \\ AND (?2='' OR s.kind=?2)
    \\ AND (?3='' OR p.starts>=?3 OR p.ends>?3)
    \\ AND (?4='' OR p.starts<?4)
    \\ AND (?5='' OR EXISTS(SELECT 1 FROM json_each(p.entities) e LEFT JOIN identities i ON i.alias=e.value
    \\ WHERE coalesce(i.entity,e.value)=coalesce((SELECT entity FROM identities WHERE alias=?5),?5)))
;
const tail = " p.starts DESC,p.id DESC LIMIT ?6)";
const browse = select ++ scope ++ " ORDER BY" ++ tail;
const matched = select ++ " JOIN fulltext ON fulltext.rowid=p.id" ++ scope ++ " AND fulltext MATCH ?7 ORDER BY bm25(fulltext,3,1,2)," ++ tail;

pub fn search(db: *Archive, alloc: Allocator, s: Search) !Text {
    if (s.limit < 1 or s.limit > 20) return error.InvalidInput;
    if (s.kind) |k| try records.kind(k);
    const from = if (s.from) |v| try records.instant(alloc, v) else "";
    const until = if (s.until) |v| try records.instant(alloc, v) else "";
    if (until.len > 0 and std.mem.order(u8, from, until) != .lt) return error.InvalidInput;
    const q = std.mem.trim(u8, s.q, " \t\r\n");
    const params = [_]Text{
        if (s.asOf) |v| try records.instant(alloc, v) else "",
        s.kind orelse "",
        from,
        until,
        if (s.entity) |v| try std.ascii.allocLowerString(alloc, try records.label(v)) else "",
        try alloc.print("{d}", .{s.limit}),
        if (q.len > 0) try keywords(alloc, q) else "",
    };
    if (s.embedding) |embedding| return semantic.search(db, alloc, embedding, params, scope);
    const result = if (q.len > 0) try db.query(alloc, matched, &params) else try db.query(alloc, browse, params[0..6]);
    return result orelse error.Sqlite;
}

// Missing rows are the indexing queue. A failed client leaves the same
// immutable passages pending, and erasure removes pending work by definition.
fn pending(db: *Archive, alloc: Allocator, body: Text) !Text {
    const request = try records.parse(struct { model: Text }, alloc, body);
    const model = try records.label(request.model);
    return try db.query(alloc,
        \\WITH todo AS (
        \\ SELECT p.id,p.source_id,p.ordinal,p.title,p.body FROM passages p
        \\ WHERE NOT EXISTS(SELECT 1 FROM embeddings e WHERE e.passage_id=p.id AND e.model=?1)
        \\ ORDER BY p.id LIMIT 17
        \\)
        \\SELECT json_object('items',json_group_array(json_object(
        \\ 'source_id',source_id,'ordinal',ordinal,'title',title,'body',body)),
        \\ 'more',json(CASE WHEN (SELECT count(*) FROM todo)>16 THEN 'true' ELSE 'false' END))
        \\FROM (SELECT * FROM todo ORDER BY id LIMIT 16)
    , &.{model}) orelse error.Sqlite;
}

fn identity(db: *Archive, alloc: Allocator, body: Text) !Text {
    const request = try records.parse(struct { entity: Text, aliases: []const Text }, alloc, body);
    if (request.aliases.len == 0 or request.aliases.len > 32) return error.InvalidInput;
    const entity = try std.ascii.allocLowerString(alloc, try records.label(request.entity));
    try db.exec("BEGIN IMMEDIATE");
    errdefer db.exec("ROLLBACK") catch {};
    for (request.aliases) |alias| {
        const normalized = try std.ascii.allocLowerString(alloc, try records.label(alias));
        try db.run("INSERT INTO identities(alias,entity) VALUES(?,?) ON CONFLICT(alias) DO UPDATE SET entity=excluded.entity", &.{ normalized, entity });
    }
    try db.exec("COMMIT");
    return "{\"ok\":true}";
}

fn forget(db: *Archive, alloc: Allocator, body: Text) !Text {
    const request = try records.parse(struct { kind: Text, key: Text, confirm: ?Text = null }, alloc, body);
    try records.kind(request.kind);
    const key = try records.label(request.key);
    const args = [_]Text{ request.kind, key };
    try db.exec("BEGIN IMMEDIATE");
    errdefer db.exec("ROLLBACK") catch {};
    // AUTOINCREMENT passage IDs also distinguish a reimport after erasure.
    const snapshot = try db.query(alloc,
        \\SELECT json_group_array(json_array(id,recorded_at,first_passage)) FROM (
        \\ SELECT s.id,s.recorded_at,(SELECT min(p.id) FROM passages p WHERE p.source_id=s.id) AS first_passage
        \\ FROM sources s WHERE kind=? AND source_key=? ORDER BY s.id
        \\)
    , &args) orelse return error.Sqlite;
    const count = try db.query(alloc, "SELECT count(*) FROM sources WHERE kind=? AND source_key=?", &args) orelse return error.Sqlite;
    const versions = try std.fmt.parseInt(usize, count, 10);
    const synced = eq(request.kind, "document") and std.mem.startsWith(u8, key, "loom-sync:");
    const pending_item = if (synced) try db.query(alloc,
        \\SELECT json_array(source_key,reason,attempts) FROM sync_deferred WHERE source_key=?
    , &.{key}) else null;
    if (versions == 0 and pending_item == null) return error.NotFound;
    // A review can change what will be erased without changing the original.
    const links = try db.query(alloc,
        \\SELECT json_group_array(json_array(id,revision)) FROM (
        \\ SELECT r.id,max(r.revision) revision FROM sources s JOIN relationships r ON r.source_id=s.id
        \\ WHERE s.kind=? AND s.source_key=? GROUP BY r.id ORDER BY r.id
        \\)
    , &args) orelse return error.Sqlite;
    const turns = try db.query(alloc, comptime "SELECT json_group_array(id) FROM (" ++
        @import("archive.zig").affectedTurns("s.kind=? AND s.source_key=?") ++ " ORDER BY t.id)", &args) orelse return error.Sqlite;
    const linked = try db.query(alloc,
        \\SELECT json_group_array(json_array(id,state)) FROM (
        \\ SELECT r.id,r.state FROM sources s JOIN reminders r ON r.source_id=s.id
        \\ WHERE s.kind=? AND s.source_key=? ORDER BY r.id
        \\)
    , &args) orelse return error.Sqlite;
    const confirm = records.digest(try std.mem.concat(alloc, u8, &.{ snapshot, pending_item orelse "", links, turns, linked }));
    if (request.confirm) |value| {
        if (!eq(value, &confirm)) return error.Conflict;
        if (synced) {
            try db.run("DELETE FROM sync_deferred WHERE source_key=?", &.{key});
            try db.run("INSERT OR IGNORE INTO sync_exclusions(source_key) VALUES(?)", &.{key});
        }
        try db.run("DELETE FROM sources WHERE kind=? AND source_key=?", &args);
        try db.exec("COMMIT");
        return records.json(alloc, .{ .deleted = true, .versions = versions });
    }
    const total = try db.query(alloc, "SELECT json_array_length(?)", &.{links}) orelse return error.Sqlite;
    const turn_count = try db.query(alloc, "SELECT json_array_length(?)", &.{turns}) orelse return error.Sqlite;
    const linked_count = try db.query(alloc, "SELECT json_array_length(?)", &.{linked}) orelse return error.Sqlite;
    const preview = try records.json(alloc, .{
        .versions = versions,
        .relationships = try std.fmt.parseInt(usize, total, 10),
        .turns = try std.fmt.parseInt(usize, turn_count, 10),
        .reminders = try std.fmt.parseInt(usize, linked_count, 10),
        .deferred = pending_item != null,
        .confirm = @as(Text, &confirm),
    });
    try db.exec("COMMIT");
    return preview;
}

fn activity(db: *Archive, alloc: Allocator, body: Text) !Text {
    _ = try records.parse(struct {}, alloc, body);
    return try db.query(alloc,
        \\SELECT json_object('items',json_group_array(json_object(
        \\ 'source_id',s.id,'kind',s.kind,'source_key',s.source_key,
        \\ 'recorded_at',s.recorded_at,'superseded_at',s.superseded_at,
        \\ 'title',(SELECT title FROM passages WHERE source_id=s.id ORDER BY ordinal LIMIT 1),
        \\ 'passages',(SELECT count(*) FROM passages WHERE source_id=s.id))))
        \\FROM (SELECT * FROM sources ORDER BY recorded_at DESC,rowid DESC LIMIT 30) s
    , &.{}) orelse error.Sqlite;
}

fn sourceVersions(db: *Archive, alloc: Allocator, body: Text) !Text {
    const request = try records.parse(struct { kind: Text, key: Text, before: ?Text = null }, alloc, body);
    try records.kind(request.kind);
    const key = try records.label(request.key);
    const before = if (request.before) |v| try records.instant(alloc, v) else "";
    // Archive.nextTime strictly increases within a kind and key, so the
    // last returned timestamp is an exclusive cursor even across edits.
    return try db.query(alloc,
        \\WITH page AS (
        \\ SELECT id,recorded_at,superseded_at FROM sources
        \\ WHERE kind=?1 AND source_key=?2 AND (?3='' OR recorded_at<?3)
        \\ ORDER BY recorded_at DESC LIMIT 11
        \\)
        \\SELECT json_object('next',CASE WHEN (SELECT count(*) FROM page)>10 THEN min(recorded_at) END,
        \\ 'versions',json_group_array(json_object('source_id',id,'recorded_at',recorded_at,'superseded_at',superseded_at)))
        \\FROM (SELECT * FROM page ORDER BY recorded_at DESC LIMIT 10)
    , &.{ request.kind, key, before }) orelse error.Sqlite;
}

fn original(db: *Archive, alloc: Allocator, id: Text) !Text {
    if (id.len != 64) return error.NotFound;
    try db.exec("BEGIN");
    errdefer db.exec("ROLLBACK") catch {};
    const blob = try records.verifiedOriginal(db, alloc, id);
    const result = try db.query(alloc,
        \\SELECT json_object('id',id,'kind',kind,'source_key',source_key,'recorded_at',recorded_at,
        \\ 'superseded_at',superseded_at,'original',json(?)) FROM sources WHERE id=?
    , &.{ blob, id }) orelse return error.DamagedOriginal;
    try db.exec("COMMIT");
    return result;
}

pub const Api = struct {
    db: *Archive,
    pub fn handle(self: *const Api, alloc: Allocator, method: std.http.Method, path: Text, body: Text) !Text {
        if (method == .GET and std.mem.startsWith(u8, path, "/sources/")) return original(self.db, alloc, path["/sources/".len..]);
        if (method != .POST) return error.NotFound;
        if (eq(path, "/activity")) return activity(self.db, alloc, body);
        if (eq(path, "/sources/versions")) return sourceVersions(self.db, alloc, body);
        if (eq(path, "/original")) {
            const request = try records.parse(struct { id: Text }, alloc, body);
            return original(self.db, alloc, request.id);
        }
        if (eq(path, "/sources")) {
            const source = try records.Source.fromJson(alloc, body);
            const blob = try records.json(alloc, source);
            const id = records.digest(blob);
            const chunks = try source.passages(alloc);
            const inserted = try self.db.put(alloc, &id, blob, source.kind, source.key, chunks.bytes);
            return records.json(alloc, .{ .id = @as(Text, &id), .inserted = inserted, .passages = chunks.count });
        }
        if (eq(path, "/embeddings/pending")) return pending(self.db, alloc, body);
        if (eq(path, "/embeddings")) return semantic.put(self.db, alloc, body);
        if (eq(path, "/sync/deferred")) return sync.deferred(self.db, alloc, body);
        if (eq(path, "/sync/retry")) return sync.retry(self.db, alloc, body);
        if (eq(path, "/sync/page")) return sync.apply(self.db, alloc, body);
        if (eq(path, "/sync/state")) return sync.state(self.db, alloc, body);
        if (eq(path, "/reminders")) return reminders.create(self.db, alloc, body);
        if (eq(path, "/reminders/event")) return reminders.event(self.db, alloc, body);
        if (eq(path, "/reminders/status")) return reminders.status(self.db, alloc, body);
        if (eq(path, "/reminders/changes")) return reminders.changes(self.db, alloc, body);
        if (eq(path, "/reminders/change")) return reminders.change(self.db, alloc, body);
        if (eq(path, "/reminders/review")) return reminders.review(self.db, alloc, body);
        if (eq(path, "/reminders/replace")) return reminders.replace(self.db, alloc, body);
        if (eq(path, "/reminders/list")) return reminders.list(self.db, alloc, body, .all);
        if (eq(path, "/inbox")) return reminders.list(self.db, alloc, body, .due);
        if (eq(path, "/ack")) return reminders.finish(self.db, alloc, body, .acknowledged);
        if (eq(path, "/reminders/cancel")) return reminders.finish(self.db, alloc, body, .cancelled);
        if (eq(path, "/briefing/due")) return @import("briefing.zig").due(self.db, alloc, body);
        if (eq(path, "/briefing")) return @import("briefing.zig").briefing(self.db, alloc, body);
        if (eq(path, "/search")) return search(self.db, alloc, try records.parse(Search, alloc, body));
        if (eq(path, "/threads/list")) return threads.list(self.db, alloc, body);
        if (eq(path, "/threads/history")) return threads.history(self.db, alloc, body);
        if (eq(path, "/threads/evidence")) return threads.evidence(self.db, alloc, body);
        if (eq(path, "/threads/append")) return threads.append(self.db, alloc, body);
        if (eq(path, "/threads/forget")) return threads.forget(self.db, alloc, body);
        if (eq(path, "/identity")) return identity(self.db, alloc, body);
        if (eq(path, "/relationships")) return relationships.propose(self.db, alloc, body);
        if (eq(path, "/relationships/review")) return relationships.review(self.db, alloc, body);
        if (eq(path, "/relationships/history")) return relationships.history(self.db, alloc, body);
        if (eq(path, "/relationships/search")) return relationships.search(self.db, alloc, body);
        if (eq(path, "/forget")) return forget(self.db, alloc, body);
        return error.NotFound;
    }
};
