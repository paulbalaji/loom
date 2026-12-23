const std = @import("std");
const Archive = @import("archive.zig").Archive;
const records = @import("records.zig");

pub fn briefing(db: *Archive, alloc: std.mem.Allocator, body: []const u8) ![]const u8 {
    const window = try records.parse(struct { from: []const u8, until: []const u8 }, alloc, body);
    const from = try records.instant(alloc, window.from);
    const until = try records.instant(alloc, window.until);
    if (std.mem.order(u8, from, until) != .lt) return error.InvalidInput;

    return render(db, alloc, from, until);
}

/// One owner, one advancing schedule. Commit only the window start, never
/// another copy of the contents. Live on-demand reads remain independent.
pub fn due(db: *Archive, alloc: std.mem.Allocator, body: []const u8) ![]const u8 {
    const request = try records.parse(struct { from: []const u8, until: []const u8, at: []const u8 }, alloc, body);
    const from = try records.instant(alloc, request.from);
    const until = try records.instant(alloc, request.until);
    const at = try records.instant(alloc, request.at);
    if (std.mem.order(u8, from, at) == .gt or std.mem.order(u8, at, until) != .lt) return error.InvalidInput;

    try db.exec("BEGIN IMMEDIATE");
    errdefer db.exec("ROLLBACK") catch {};
    const claimed = try db.query(alloc,
        \\INSERT INTO briefing_delivery(id,last_start)
        \\SELECT 1,?1 WHERE ?2<=strftime('%Y-%m-%dT%H:%M:%fZ','now')
        \\ AND strftime('%Y-%m-%dT%H:%M:%fZ','now')<?3
        \\ON CONFLICT(id) DO UPDATE SET last_start=excluded.last_start
        \\ WHERE last_start<excluded.last_start RETURNING id
    , &.{ from, at, until });
    const response = if (claimed == null) "{\"ready\":false}" else try std.mem.concat(alloc, u8, &.{
        "{\"ready\":true,\"briefing\":", try render(db, alloc, from, until), "}",
    });
    try db.exec("COMMIT");
    return response;
}

fn render(db: *Archive, alloc: std.mem.Allocator, from: []const u8, until: []const u8) ![]const u8 {
    // An export can span days. Cite the first matching passage of each
    // source in this window, including messages after the first day.
    return try db.query(alloc,
        \\WITH matches AS (
        \\ SELECT p.id,p.starts,d.source_key IS NOT NULL AS paused,
        \\ row_number() OVER (PARTITION BY p.source_id ORDER BY p.starts,p.ordinal) AS position
        \\ FROM passages p JOIN sources s ON s.id=p.source_id
        \\ LEFT JOIN sync_deferred d ON d.source_key=s.source_key AND d.provider='calendar'
        \\ WHERE (p.ordinal=0 OR s.kind='whatsapp') AND s.superseded_at IS NULL
        \\ AND p.starts<?2 AND (p.starts>=?1 OR p.ends>?1)
        \\), upcoming AS (
        \\ SELECT p.id,p.source_id,p.ordinal,p.title,p.body,p.starts,p.ends,s.kind,s.source_key
        \\ FROM (SELECT id FROM matches WHERE position=1 AND NOT paused ORDER BY starts,id LIMIT 21) m
        \\ JOIN passages p ON p.id=m.id JOIN sources s ON s.id=p.source_id
        \\)
        \\SELECT json_patch(json_object('items',json_group_array(json_object(
        \\ 'source_id',source_id,'ordinal',ordinal,'title',title,'body',body,
        \\ 'starts',starts,'ends',ends,'kind',kind,'source_key',source_key)),
        \\ 'more',json(CASE WHEN (SELECT count(*) FROM upcoming)>20 THEN 'true' ELSE 'false' END)),
        \\ json_object('deferred',nullif((SELECT count(*) FROM matches WHERE position=1 AND paused),0)))
        \\FROM (SELECT * FROM upcoming ORDER BY starts,id LIMIT 20)
    , &.{ from, until }) orelse error.Sqlite;
}
