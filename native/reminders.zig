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

const Event = struct { id: Text, source_id: Text, minutes: u16 };

pub fn event(db: *Archive, alloc: Allocator, body: Text) !Text {
    const request = try records.parse(Event, alloc, body);
    try records.identifier(request.id);
    if (request.minutes > 7 * 24 * 60 or !records.lowerHex(request.source_id, 64)) return error.InvalidInput;

    // Bind the appointment and its reminder in one write transaction. A sync
    // can only supersede the revision before this check or after the insert.
    try db.exec("BEGIN IMMEDIATE");
    errdefer db.exec("ROLLBACK") catch {};
    const receipt = try schedule(db, alloc, request);
    try db.exec("COMMIT");
    return receipt;
}

fn schedule(db: *Archive, alloc: Allocator, request: Event) !Text {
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
    return save(db, alloc, request.id, due, try alloc.print("Calendar: {s}", .{title}), request.source_id);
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

// A notice points at the latest known revision of the same calendar entry.
// During a deferral that revision is not a confirmed replacement.
const notices =
    \\ SELECT r.id,json_object('id',r.id,'due',r.due,'state',r.state,
    \\ 'source_id',r.source_id,'current_source_id',c.id,'token',r.review_token,
    \\ 'reason',CASE WHEN d.source_key IS NOT NULL THEN 'deferred'
    \\ WHEN c.id IS NULL THEN 'removed' ELSE 'changed' END) AS notice
    \\ FROM reminders r JOIN sources s ON s.id=r.source_id
    \\ LEFT JOIN sources c ON c.kind=s.kind AND c.source_key=s.source_key AND c.superseded_at IS NULL
    \\ LEFT JOIN sync_deferred d ON d.source_key=s.source_key
    \\ WHERE r.review_token IS NOT NULL
;

pub fn changes(db: *Archive, alloc: Allocator, body: Text) !Text {
    const request = try records.parse(struct { after: ?Text = null }, alloc, body);
    if (request.after) |id| try records.identifier(id);
    // IDs stay useful as cursors after a review or erasure.
    return try db.query(alloc, "WITH page AS (" ++ notices ++
        \\ AND r.id>? ORDER BY r.id LIMIT 11)
        \\SELECT json_object(
        \\ 'next',CASE WHEN (SELECT count(*) FROM page)>10 THEN (SELECT id FROM page ORDER BY id LIMIT 1 OFFSET 9) END,
        \\ 'items',json_group_array(json(notice))) FROM (SELECT notice FROM page ORDER BY id LIMIT 10)
    , &.{request.after orelse ""}) orelse error.Sqlite;
}

fn invitation(db: *Archive, alloc: Allocator, id: Text) !Text {
    const blob = try records.verifiedOriginal(db, alloc, id);
    defer alloc.free(blob);
    return try db.query(alloc,
        \\SELECT json_object('title',json_extract(?1,'$.title'),
        \\ 'at',json_extract(?1,'$.at'),'until',json_extract(?1,'$.until'))
    , &.{blob}) orelse error.DamagedOriginal;
}

pub fn change(db: *Archive, alloc: Allocator, body: Text) !Text {
    const id = try target(alloc, body);
    // Read the token and both verified originals from a single snapshot.
    try db.exec("BEGIN");
    errdefer db.exec("ROLLBACK") catch {};
    const notice = try db.query(alloc, "SELECT notice FROM (" ++ notices ++ " AND r.id=?)", &.{id}) orelse return error.NotFound;
    const previous_id = try db.query(alloc, "SELECT json_extract(?,'$.source_id')", &.{notice}) orelse return error.Sqlite;
    const current_id = try db.query(alloc, "SELECT json_extract(?1,'$.current_source_id') WHERE json_extract(?1,'$.reason')='changed'", &.{notice});
    const previous = try invitation(db, alloc, previous_id);
    const current = if (current_id) |source| try invitation(db, alloc, source) else "null";
    var result = try db.query(alloc, "SELECT json_set(?,'$.previous',json(?),'$.current',json(?))", &.{ notice, previous, current }) orelse return error.Sqlite;
    // Distinguish a change outside the summary from an invitation that
    // returned to its original content. Never include the private fields.
    if (std.mem.eql(u8, previous, current)) {
        result = try db.query(alloc,
            \\SELECT json_set(?1,'$.details_changed',json(CASE
            \\ WHEN json_remove(a.blob,'$.revision')=json_remove(b.blob,'$.revision') THEN 'false' ELSE 'true' END))
            \\FROM originals a,originals b WHERE a.id=?2 AND b.id=?3
        , &.{ result, previous_id, current_id.? }) orelse return error.DamagedOriginal;
    }
    try db.exec("COMMIT");
    return result;
}

pub fn review(db: *Archive, alloc: Allocator, body: Text) !Text {
    const request = try records.parse(struct { id: Text, token: Text }, alloc, body);
    _ = try clearNotice(db, alloc, request.id, request.token);
    return records.json(alloc, .{ .id = request.id, .reviewed = true });
}

fn clearNotice(db: *Archive, alloc: Allocator, id: Text, token: Text) !Text {
    try records.identifier(id);
    if (!records.lowerHex(token, 32)) return error.InvalidInput;
    if (try db.query(alloc, "UPDATE reminders SET review_token=NULL WHERE id=? AND review_token=? RETURNING source_id", &.{ id, token })) |source| return source;
    _ = try db.query(alloc, "SELECT 1 FROM reminders WHERE id=?", &.{id}) orelse return error.NotFound;
    return error.Conflict;
}

pub fn replace(db: *Archive, alloc: Allocator, body: Text) !Text {
    const request = try records.parse(struct { id: Text, token: Text, new_id: Text, minutes: u16 }, alloc, body);
    try records.identifier(request.new_id);
    if (request.minutes > 7 * 24 * 60) return error.InvalidInput;

    // Consume the exact notice under the sync write lock. A conflict or
    // invalid replacement rolls back this clear along with the new reminder.
    try db.exec("BEGIN IMMEDIATE");
    errdefer db.exec("ROLLBACK") catch {};
    const old = try clearNotice(db, alloc, request.id, request.token);
    const current = try db.query(alloc,
        \\SELECT c.id FROM sources s JOIN sources c ON c.kind=s.kind AND c.source_key=s.source_key
        \\WHERE s.id=? AND s.superseded_at IS NOT NULL AND c.superseded_at IS NULL
        \\ AND NOT EXISTS(SELECT 1 FROM reminders WHERE id=?)
    , &.{ old, request.new_id }) orelse return error.Conflict;
    const receipt = schedule(db, alloc, .{ .id = request.new_id, .source_id = current, .minutes = request.minutes }) catch |err| switch (err) {
        error.NotFound => return error.Conflict,
        else => return err,
    };
    try db.exec("COMMIT");
    return receipt;
}

const State = enum { acknowledged, cancelled };

pub fn finish(db: *Archive, alloc: Allocator, body: Text, comptime state: State) !Text {
    const id = try target(alloc, body);
    const condition = if (state == .acknowledged) " AND" ++ ready else "";
    // The first transition wins. Retrying the same transition is harmless.
    const changed = try db.query(alloc,
        \\UPDATE reminders SET state=?2,body=NULL,review_token=NULL
        \\ WHERE id=?1 AND state='pending'
    ++ condition ++ " RETURNING id", &.{ id, @tagName(state) });
    if (changed == null) {
        const current = try db.query(alloc, "SELECT state FROM reminders WHERE id=?", &.{id}) orelse return error.NotFound;
        if (!std.mem.eql(u8, current, @tagName(state))) return error.Conflict;
    }
    return records.json(alloc, .{ .id = id, .state = @tagName(state) });
}
