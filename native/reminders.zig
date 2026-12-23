const std = @import("std");
const Archive = @import("archive.zig").Archive;
const records = @import("records.zig");
const Allocator = std.mem.Allocator;
const Text = []const u8;

pub fn create(db: *Archive, alloc: Allocator, body: Text) !Text {
    const request = try records.parse(struct { id: Text, due: Text, body: Text }, alloc, body);
    try records.identifier(request.id);
    const due = try records.instant(alloc, request.due);
    if (request.body.len > 4000 or std.mem.trim(u8, request.body, " \t\r\n").len == 0 or
        std.mem.findScalar(u8, request.body, 0) != null) return error.InvalidInput;
    return save(db, alloc, request.id, due, request.body, "");
}

pub fn event(db: *Archive, alloc: Allocator, body: Text) !Text {
    const request = try records.parse(struct { id: Text, source_id: Text, minutes: u16 }, alloc, body);
    try records.identifier(request.id);
    if (request.minutes > 7 * 24 * 60 or request.source_id.len != 64) return error.InvalidInput;
    for (request.source_id) |c| if (!std.ascii.isHex(c) or std.ascii.isUpper(c)) return error.InvalidInput;

    // Bind the appointment and its reminder in one write transaction. A sync
    // can only supersede the revision before this check or after the insert.
    try db.exec("BEGIN IMMEDIATE");
    errdefer db.exec("ROLLBACK") catch {};
    // A retained revision can still prove a retry after cancellation.
    // save checks the original due time, content digest and source ID.
    const blob = try db.query(alloc,
        \\SELECT CASE WHEN (s.superseded_at IS NULL AND
        \\ NOT EXISTS(SELECT 1 FROM sync_deferred d WHERE d.source_key=s.source_key))
        \\ OR EXISTS(SELECT 1 FROM reminders WHERE id=?2 AND source_id=s.id)
        \\ THEN o.blob ELSE 'stale' END
        \\FROM sources s JOIN originals o USING(id)
        \\WHERE s.id=?1 AND s.kind='document' AND s.source_key GLOB 'loom-sync:calendar:*'
    , &.{ request.source_id, request.id }) orelse return error.NotFound;
    if (std.mem.eql(u8, blob, "stale")) return error.Conflict;
    if (!std.mem.eql(u8, &records.digest(blob), request.source_id)) return error.DamagedOriginal;
    const start = try db.query(alloc, "SELECT json_extract(?,'$.at')", &.{blob}) orelse return error.NotFound;
    const title = try db.query(alloc, "SELECT json_extract(?,'$.title')", &.{blob}) orelse "Untitled event";
    const due = try db.query(alloc, "SELECT strftime('%Y-%m-%dT%H:%M:%fZ',?,?)", &.{
        start, try alloc.print("-{d} minutes", .{request.minutes}),
    }) orelse return error.InvalidInput;
    if (due.len != 24) return error.InvalidInput;
    const receipt = try save(db, alloc, request.id, due, try alloc.print("Calendar: {s}", .{title}), request.source_id);
    try db.exec("COMMIT");
    return receipt;
}

fn save(db: *Archive, alloc: Allocator, id: Text, due: Text, body: Text, source_id: Text) !Text {
    // Dismissal clears the text. A retry must still match the original
    // request, and must never restore the text or change the state.
    const digest = records.digest(body);
    return try db.query(alloc,
        \\INSERT INTO reminders(id,due,body,body_digest,source_id) VALUES(?,?,?,?,NULLIF(?,''))
        \\ON CONFLICT(id) DO UPDATE SET id=excluded.id
        \\ WHERE due=excluded.due AND body_digest=excluded.body_digest AND source_id IS excluded.source_id
        \\RETURNING json_object('id',id,'due',due)
    , &.{ id, due, body, &digest, source_id }) orelse error.Conflict;
}

const View = enum { all, due };
// A deferred update may contain a different time or a cancellation.
// Wait for its resolution before surfacing the older revision.
const ready =
    \\ due<=strftime('%Y-%m-%dT%H:%M:%fZ','now') AND (source_id IS NULL OR EXISTS(
    \\ SELECT 1 FROM sources s WHERE s.id=source_id AND s.superseded_at IS NULL
    \\ AND NOT EXISTS(SELECT 1 FROM sync_deferred d WHERE d.source_key=s.source_key)))
;

fn target(alloc: Allocator, body: Text) !Text {
    const request = try records.parse(struct { id: Text }, alloc, body);
    try records.identifier(request.id);
    return request.id;
}

pub fn status(db: *Archive, alloc: Allocator, body: Text) !Text {
    const id = try target(alloc, body);
    return try db.query(alloc,
        \\SELECT json_patch(json_object('id',id,'due',due,'state',state,
        \\ 'ready',json(CASE WHEN state='pending' AND
    ++ ready ++
        \\ THEN 'true' ELSE 'false' END)),json_object('source_id',source_id)) FROM reminders WHERE id=?
    , &.{id}) orelse error.NotFound;
}

pub fn list(db: *Archive, alloc: Allocator, body: Text, comptime view: View) !Text {
    const request = try records.parse(struct { after: ?Text = null }, alloc, body);
    // The cursor's due time is immutable, even after acknowledgement.
    const after = request.after orelse "";
    const due = if (request.after) |id| blk: {
        try records.identifier(id);
        break :blk try db.query(alloc, "SELECT due FROM reminders WHERE id=?", &.{id}) orelse return error.NotFound;
    } else "";
    const filter = if (view == .due) " AND" ++ ready else "";
    return try db.query(alloc,
        \\WITH page AS (
        \\ SELECT id,due,body,source_id FROM reminders
        \\ WHERE state='pending' AND (due,id)>(?1,?2)
    ++ filter ++
        \\ ORDER BY due,id LIMIT 11
        \\)
        \\SELECT json_object(
        \\ 'next',CASE WHEN (SELECT count(*) FROM page)>10 THEN (SELECT id FROM page ORDER BY due,id LIMIT 1 OFFSET 9) END,
        \\ 'items',json_group_array(json_patch(json_object('id',id,'due',due,'body',body,
        \\ 'ready',json(CASE WHEN
    ++ ready ++
        \\ THEN 'true' ELSE 'false' END)),json_object('source_id',source_id))))
        \\FROM (SELECT * FROM page ORDER BY due,id LIMIT 10)
    , &.{ due, after }) orelse error.Sqlite;
}

const State = enum { acknowledged, cancelled };

pub fn finish(db: *Archive, alloc: Allocator, body: Text, comptime state: State) !Text {
    const id = try target(alloc, body);
    const condition = if (state == .acknowledged) " AND" ++ ready else "";
    // The first transition wins. Retrying the same transition is harmless.
    const changed = try db.query(alloc,
        \\UPDATE reminders SET state=?2,body=NULL
        \\ WHERE id=?1 AND state='pending'
    ++ condition ++ " RETURNING id", &.{ id, @tagName(state) });
    if (changed == null) {
        const current = try db.query(alloc, "SELECT state FROM reminders WHERE id=?", &.{id}) orelse return error.NotFound;
        if (!std.mem.eql(u8, current, @tagName(state))) return error.Conflict;
    }
    return records.json(alloc, .{ .id = id, .state = @tagName(state) });
}
