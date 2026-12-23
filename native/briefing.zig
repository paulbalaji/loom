const std = @import("std");
const Archive = @import("archive.zig").Archive;
const records = @import("records.zig");

pub fn briefing(db: *Archive, alloc: std.mem.Allocator, body: []const u8) ![]const u8 {
    const window = try records.parse(struct { from: []const u8, until: []const u8 }, alloc, body);
    const from = try records.instant(alloc, window.from);
    const until = try records.instant(alloc, window.until);
    if (std.mem.order(u8, from, until) != .lt) return error.InvalidInput;

    // Native chunks share their source's time span. Fetch one extra source to
    // report overflow without counting the entire window or exposing its text.
    return try db.query(alloc,
        \\WITH upcoming AS (
        \\ SELECT p.id,p.source_id,p.ordinal,p.title,p.body,p.starts,p.ends,s.kind,s.source_key
        \\ FROM passages p JOIN sources s ON s.id=p.source_id
        \\ WHERE p.ordinal=0 AND s.superseded_at IS NULL
        \\ AND p.starts<?2 AND (p.starts>=?1 OR p.ends>?1)
        \\ ORDER BY p.starts,p.id LIMIT 21
        \\)
        \\SELECT json_object('items',json_group_array(json_object(
        \\ 'source_id',source_id,'ordinal',ordinal,'title',title,'body',body,
        \\ 'starts',starts,'ends',ends,'kind',kind,'source_key',source_key)),
        \\ 'more',json(CASE WHEN (SELECT count(*) FROM upcoming)>20 THEN 'true' ELSE 'false' END))
        \\FROM (SELECT * FROM upcoming ORDER BY starts,id LIMIT 20)
    , &.{ from, until }) orelse error.Sqlite;
}
