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

    // Dismissal clears the text. A retry must still match the original
    // request, and must never restore the text or change the state.
    const digest = records.digest(request.body);
    return try db.query(alloc,
        \\INSERT INTO reminders(id,due,body,body_digest) VALUES(?,?,?,?)
        \\ON CONFLICT(id) DO UPDATE SET id=excluded.id
        \\ WHERE due=excluded.due AND body_digest=excluded.body_digest
        \\RETURNING json_object('id',id,'due',due)
    , &.{ request.id, due, request.body, &digest }) orelse error.Conflict;
}

const View = enum { all, due };
const now = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

fn target(alloc: Allocator, body: Text) !Text {
    const request = try records.parse(struct { id: Text }, alloc, body);
    try records.identifier(request.id);
    return request.id;
}

pub fn status(db: *Archive, alloc: Allocator, body: Text) !Text {
    const id = try target(alloc, body);
    return try db.query(alloc,
        \\SELECT json_object('id',id,'due',due,'state',state,
        \\ 'ready',json(CASE WHEN state='pending' AND due<=
    ++ now ++
        \\ THEN 'true' ELSE 'false' END)) FROM reminders WHERE id=?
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
    const filter = if (view == .due) " AND due<=" ++ now else "";
    return try db.query(alloc,
        \\WITH page AS (
        \\ SELECT id,due,body FROM reminders
        \\ WHERE state='pending' AND (due,id)>(?1,?2)
    ++ filter ++
        \\ ORDER BY due,id LIMIT 11
        \\)
        \\SELECT json_object(
        \\ 'next',CASE WHEN (SELECT count(*) FROM page)>10 THEN (SELECT id FROM page ORDER BY due,id LIMIT 1 OFFSET 9) END,
        \\ 'items',json_group_array(json_object('id',id,'due',due,'body',body,
        \\ 'ready',json(CASE WHEN due<=
    ++ now ++
        \\ THEN 'true' ELSE 'false' END))))
        \\FROM (SELECT * FROM page ORDER BY due,id LIMIT 10)
    , &.{ due, after }) orelse error.Sqlite;
}

const State = enum { acknowledged, cancelled };

pub fn finish(db: *Archive, alloc: Allocator, body: Text, comptime state: State) !Text {
    const id = try target(alloc, body);
    const condition = if (state == .acknowledged) " AND due<=" ++ now else "";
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
