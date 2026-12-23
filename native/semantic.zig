const std = @import("std");
const Archive = @import("archive.zig").Archive;
const records = @import("records.zig");
const Allocator = std.mem.Allocator;
const Text = []const u8;

pub const Embedding = struct {
    model: Text,
    vector: []const f64,
};

// The service links the same SQLite shim as the loadable extension, compiled
// with SQLITE_CORE so registration uses the linked library directly.
extern fn sqlite3_extension_init(*anyopaque, ?*anyopaque, ?*const anyopaque) c_int;

pub fn register(db: *anyopaque) !void {
    if (sqlite3_extension_init(db, null, null) != 0) return error.Sqlite;
}

// Archive binds text parameters. Decode the hex once in SQLite and keep packed,
// little-endian f64 blobs on disk for the native cosine function.
fn encode(alloc: Allocator, vector: []const f64) !Text {
    if (vector.len == 0 or vector.len > 8192) return error.InvalidInput;
    const hex = try alloc.alloc(u8, vector.len * 16);
    var squared: f64 = 0;
    for (vector, 0..) |x, i| {
        if (!std.math.isFinite(x)) return error.InvalidInput;
        squared += x * x;
        var bytes: [8]u8 = undefined;
        std.mem.writeInt(u64, &bytes, @bitCast(x), .little);
        hex[i * 16 ..][0..16].* = std.fmt.bytesToHex(bytes, .lower);
    }
    // The kernel computes sqrt(left_squared * right_squared).
    if (squared * squared == 0 or !std.math.isFinite(squared * squared)) return error.InvalidInput;
    return hex;
}

pub fn put(db: *Archive, alloc: Allocator, body: Text) !Text {
    const request = try records.parse(struct {
        source_id: Text,
        ordinal: u32,
        model: Text,
        vector: []const f64,
    }, alloc, body);
    if (request.source_id.len != 64) return error.InvalidInput;
    for (request.source_id) |c| switch (c) {
        '0'...'9', 'a'...'f' => {},
        else => return error.InvalidInput,
    };
    const model = try records.label(request.model);
    const hex = try encode(alloc, request.vector);
    const ordinal = try alloc.print("{d}", .{request.ordinal});

    try db.exec("BEGIN IMMEDIATE");
    errdefer db.exec("ROLLBACK") catch {};
    if (try db.query(alloc, "SELECT length(embedding) FROM embeddings WHERE model=? LIMIT 1", &.{model})) |width| {
        if (try std.fmt.parseInt(usize, width, 10) != hex.len / 2) return error.Conflict;
    }
    _ = try db.query(alloc,
        \\INSERT INTO embeddings(passage_id,model,embedding)
        \\SELECT id,?3,unhex(?4) FROM passages WHERE source_id=?1 AND ordinal=?2
        \\ON CONFLICT(passage_id,model) DO UPDATE SET embedding=excluded.embedding
        \\RETURNING passage_id
    , &.{ request.source_id, ordinal, model, hex }) orelse return error.NotFound;
    try db.exec("COMMIT");
    return "{\"indexed\":true}";
}

// Both rankings use the same visibility predicate before either candidate cap.
// Materialize only IDs and scores, then fetch the requested passages in order.
fn statement(comptime scope: Text, comptime lexical: bool) [:0]const u8 {
    const words = if (lexical)
        "SELECT p.id,p.starts,bm25(fulltext,3,1,2) AS priority FROM passages p" ++
            " JOIN sources s ON s.id=p.source_id JOIN fulltext ON fulltext.rowid=p.id" ++ scope ++
            " AND fulltext MATCH ?7 ORDER BY priority,p.starts DESC,p.id DESC LIMIT 50"
    else
        "SELECT 0 AS id,'' AS starts,0 AS priority WHERE 0";
    return "WITH words AS MATERIALIZED (" ++ words ++ "), vectors AS MATERIALIZED (" ++
        "SELECT p.id,loom_cosine(e.embedding,unhex(?9)) AS score FROM embeddings e" ++
        " JOIN passages p ON p.id=e.passage_id JOIN sources s ON s.id=p.source_id" ++ scope ++
        " AND e.model=?8 AND length(e.embedding)=length(?9)/2 ORDER BY score DESC,p.id DESC LIMIT 50" ++
        \\), candidates AS (
        \\ SELECT id,0 AS channel,row_number() OVER (ORDER BY priority,starts DESC,id DESC)-1 AS position FROM words
        \\ UNION ALL
        \\ SELECT id,1,row_number() OVER (ORDER BY score DESC,id DESC)-1 FROM vectors WHERE score>=0.5
        \\), winners AS (SELECT loom_fuse(id,channel,position,0) AS ids FROM candidates)
        \\SELECT json_object('semantic',CASE WHEN EXISTS(SELECT 1 FROM vectors) THEN 'active' ELSE 'unindexed' END,
    ++ @import("api.zig").hits ++ " JOIN json_each((SELECT ids FROM winners)) pick ON p.id=pick.value ORDER BY pick.key LIMIT ?6)";
}

pub fn search(db: *Archive, alloc: Allocator, embedding: Embedding, params: [7]Text, comptime scope: Text) !Text {
    const args = params ++ [_]Text{ try records.label(embedding.model), try encode(alloc, embedding.vector) };
    const sql = if (params[6].len > 0) statement(scope, true) else statement(scope, false);
    return try db.query(alloc, sql, &args) orelse error.Sqlite;
}
