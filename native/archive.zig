const std = @import("std");
const Allocator = std.mem.Allocator;

const Db = opaque {};
const Statement = opaque {};
extern fn sqlite3_open_v2([*:0]const u8, *?*Db, c_int, ?[*:0]const u8) c_int;
extern fn sqlite3_close_v2(*Db) c_int;
extern fn sqlite3_db_readonly(*Db, [*:0]const u8) c_int;
extern fn sqlite3_busy_timeout(*Db, c_int) c_int;
extern fn sqlite3_exec(*Db, [*:0]const u8, ?*const anyopaque, ?*anyopaque, ?*[*:0]u8) c_int;
extern fn sqlite3_prepare_v2(*Db, [*:0]const u8, c_int, *?*Statement, *[*:0]const u8) c_int;
extern fn sqlite3_bind_parameter_count(*Statement) c_int;
extern fn sqlite3_bind_text(*Statement, c_int, [*]const u8, c_int, ?*const fn (?*anyopaque) callconv(.c) void) c_int;
extern fn sqlite3_step(*Statement) c_int;
extern fn sqlite3_finalize(*Statement) c_int;
extern fn sqlite3_column_type(*Statement, c_int) c_int;
extern fn sqlite3_column_text(*Statement, c_int) ?[*]const u8;
extern fn sqlite3_column_bytes(*Statement, c_int) c_int;
extern fn sqlite3_changes(*Db) c_int;

const sqlite_busy = 5;

fn check(rc: c_int) !void {
    if (rc == sqlite_busy) return error.Busy;
    if (rc != 0) return error.Sqlite;
}

const schema =
    \\PRAGMA application_id=0x4C4F4F4D;
    \\PRAGMA user_version=1;
    \\CREATE TABLE sources(
    \\  id TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL, source_key TEXT NOT NULL,
    \\  recorded_at TEXT NOT NULL, superseded_at TEXT
    \\);
    \\CREATE UNIQUE INDEX one_current_version ON sources(kind, source_key) WHERE superseded_at IS NULL;
    \\CREATE INDEX versions_by_key ON sources(kind, source_key, recorded_at);
    \\CREATE TABLE originals(
    \\  id TEXT PRIMARY KEY NOT NULL REFERENCES sources(id) ON DELETE CASCADE, blob TEXT NOT NULL
    \\);
    \\CREATE TABLE passages(
    \\  id INTEGER PRIMARY KEY AUTOINCREMENT,
    \\  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    \\  ordinal INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
    \\  entities TEXT NOT NULL CHECK(json_type(entities)='array'),
    \\  starts TEXT NOT NULL, ends TEXT, UNIQUE(source_id, ordinal)
    \\);
    \\CREATE INDEX passage_time ON passages(starts);
    \\CREATE TABLE identities(alias TEXT PRIMARY KEY NOT NULL, entity TEXT NOT NULL);
    \\CREATE VIRTUAL TABLE fulltext USING fts5(title,body,entities,tokenize='unicode61');
    \\CREATE TRIGGER index_passage AFTER INSERT ON passages BEGIN
    \\  INSERT INTO fulltext(rowid,title,body,entities) VALUES(new.id,new.title,new.body,new.entities);
    \\END;
    \\CREATE TRIGGER forget_passage AFTER DELETE ON passages BEGIN
    \\  DELETE FROM fulltext WHERE rowid=old.id;
    \\END;
;

const schema_v2 =
    \\CREATE TABLE sync_state(provider TEXT NOT NULL,account TEXT NOT NULL,checkpoint TEXT NOT NULL,PRIMARY KEY(provider,account));
    \\CREATE TABLE sync_exclusions(source_key TEXT PRIMARY KEY NOT NULL);
    \\CREATE TABLE sync_deferred(
    \\  source_key TEXT PRIMARY KEY NOT NULL, provider TEXT NOT NULL, account TEXT NOT NULL,
    \\  remote_id TEXT NOT NULL, reason TEXT NOT NULL, attempts INTEGER NOT NULL
    \\);
    \\CREATE INDEX deferred_by_account ON sync_deferred(provider,account,remote_id);
    \\CREATE TABLE embeddings(
    \\  passage_id INTEGER NOT NULL REFERENCES passages(id) ON DELETE CASCADE,
    \\  model TEXT NOT NULL, embedding BLOB NOT NULL, PRIMARY KEY(passage_id,model)
    \\);
    \\CREATE INDEX embeddings_by_model ON embeddings(model,passage_id);
    \\PRAGMA user_version=2;
;

const schema_v3 =
    \\CREATE TABLE briefing_delivery(
    \\  id INTEGER PRIMARY KEY CHECK(id=1), last_start TEXT NOT NULL
    \\);
    \\PRAGMA user_version=3;
;

const schema_v4 =
    \\CREATE INDEX recent_sources ON sources(recorded_at);
    \\CREATE TABLE relationships(
    \\  id TEXT NOT NULL, revision INTEGER NOT NULL, recorded_at TEXT NOT NULL,
    \\  status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected','revoked')),
    \\  source_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
    \\  subject_id TEXT NOT NULL, subject TEXT NOT NULL, relation TEXT NOT NULL,
    \\  object_id TEXT NOT NULL, object TEXT NOT NULL, valid_from TEXT NOT NULL, valid_until TEXT,
    \\  PRIMARY KEY(id, revision),
    \\  FOREIGN KEY(source_id,ordinal) REFERENCES passages(source_id,ordinal) ON DELETE CASCADE
    \\);
    \\CREATE INDEX relationships_by_source ON relationships(source_id,ordinal);
    \\PRAGMA user_version=4;
;

// Later turns may have consumed any earlier answer through a chain of
// follow-ups. Use the same suffixes for the forget preview and both triggers.
pub fn affectedTurns(comptime condition: []const u8) [:0]const u8 {
    return
    \\SELECT t.id FROM turns t JOIN (
    \\ SELECT u.thread,min(u.id) first_id FROM sources s
    \\ JOIN passages p ON p.source_id=s.id JOIN turn_inputs i ON i.passage_id=p.id
    \\ JOIN turns u ON u.id=i.turn_id WHERE
    ++ " " ++ condition ++ " GROUP BY u.thread) a ON a.thread=t.thread AND t.id>=a.first_id";
}

const invalidate = " BEGIN DELETE FROM turns WHERE id IN (" ++ affectedTurns("s.id=OLD.id") ++ "); END;";
const schema_v5 =
    \\CREATE TABLE turns(
    \\ id INTEGER PRIMARY KEY AUTOINCREMENT, thread TEXT NOT NULL,
    \\ question TEXT NOT NULL, answer TEXT NOT NULL,
    \\ status TEXT NOT NULL CHECK(status IN ('excerpts','answered','insufficient')),
    \\ model TEXT, citations TEXT NOT NULL CHECK(json_type(citations)='array'),
    \\ created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    \\);
    \\CREATE INDEX turns_by_thread ON turns(thread,id);
    \\CREATE TABLE turn_inputs(
    \\ turn_id INTEGER NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
    \\ passage_id INTEGER NOT NULL REFERENCES passages(id), position INTEGER NOT NULL,
    \\ PRIMARY KEY(turn_id,position)
    \\);
    \\CREATE INDEX turns_by_passage ON turn_inputs(passage_id);
    \\CREATE TRIGGER invalidate_turns_on_edit BEFORE UPDATE OF superseded_at ON sources
    \\ WHEN NEW.superseded_at IS NOT NULL
++ invalidate ++ "CREATE TRIGGER invalidate_turns_on_delete BEFORE DELETE ON sources" ++ invalidate ++ "PRAGMA user_version=5;";

const schema_v6 =
    \\ALTER TABLE turns ADD COLUMN subject TEXT;
    \\PRAGMA user_version=6;
;

// Older turns did not distinguish owner choices from model suggestions.
const schema_v7 =
    \\ALTER TABLE turns ADD COLUMN subject_confirmed INTEGER NOT NULL DEFAULT 0
    \\ CHECK(subject_confirmed IN (0,1) AND (subject_confirmed=0 OR subject IS NOT NULL));
    \\PRAGMA user_version=7;
;

const schema_v8 =
    \\CREATE TABLE reminders(
    \\ id TEXT PRIMARY KEY NOT NULL, due TEXT NOT NULL, body TEXT,
    \\ body_digest TEXT NOT NULL CHECK(length(body_digest)=64),
    \\ state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','acknowledged','cancelled')),
    \\ CHECK((state='pending')=(body IS NOT NULL))
    \\);
    \\CREATE INDEX pending_reminders ON reminders(due,id) WHERE state='pending';
    \\PRAGMA user_version=8;
;

const schema_v9 =
    \\ALTER TABLE reminders ADD COLUMN source_id TEXT REFERENCES sources(id) ON DELETE CASCADE;
    \\CREATE INDEX reminders_by_source ON reminders(source_id) WHERE source_id IS NOT NULL;
    \\CREATE TRIGGER cancel_event_reminders AFTER UPDATE OF superseded_at ON sources
    \\ WHEN NEW.superseded_at IS NOT NULL BEGIN
    \\ UPDATE reminders SET state='cancelled',body=NULL WHERE source_id=OLD.id AND state='pending';
    \\END;
    \\PRAGMA user_version=9;
;

// Only a live cancellation can be attributed to sync. Old cancellations
// could be manual, but existing deferred updates are unambiguous.
const schema_v10 =
    \\ALTER TABLE reminders ADD COLUMN review_token TEXT CHECK(review_token IS NULL OR
    \\ (source_id IS NOT NULL AND state!='acknowledged' AND length(review_token)=32 AND review_token NOT GLOB '*[^0-9a-f]*'));
    \\CREATE INDEX reminder_changes ON reminders(id) WHERE review_token IS NOT NULL;
    \\UPDATE reminders SET review_token=lower(hex(randomblob(16)))
    \\ WHERE state='pending' AND source_id IN (
    \\ SELECT s.id FROM sources s JOIN sync_deferred d USING(source_key)
    \\ WHERE s.kind='document' AND s.superseded_at IS NULL AND d.provider='calendar');
    \\CREATE TRIGGER mark_event_review BEFORE UPDATE OF superseded_at ON sources
    \\ WHEN OLD.superseded_at IS NULL AND NEW.superseded_at IS NOT NULL BEGIN
    \\ UPDATE reminders SET review_token=lower(hex(randomblob(16))) WHERE source_id=OLD.id AND state='pending';
    \\END;
    \\PRAGMA user_version=10;
;

pub const Archive = struct {
    db: *Db,

    pub fn open(path: [:0]const u8) !Archive {
        if (path.len == 0 or std.mem.findScalar(u8, path, 0) != null or
            std.mem.eql(u8, path, ":memory:") or std.mem.startsWith(u8, path, "file:"))
            return error.InvalidPath;
        var handle: ?*Db = null;
        // SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_NOFOLLOW
        const rc = sqlite3_open_v2(path.ptr, &handle, 0x2 | 0x4 | 0x01000000, null);
        var self: Archive = .{ .db = handle orelse return error.Sqlite };
        errdefer self.close();
        if (rc != 0 or sqlite3_db_readonly(self.db, "main") != 0 or
            sqlite3_busy_timeout(self.db, 5000) != 0) return error.Sqlite;
        try self.exec("PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY;");

        try @import("semantic.zig").register(self.db);

        // Serialize initialization and never change a foreign file's journal mode.
        try self.exec("BEGIN IMMEDIATE");
        const alloc = std.heap.page_allocator;
        const state = try self.query(alloc,
            \\SELECT CASE
            \\ WHEN application_id=0 AND user_version=0 AND page_count<=1
            \\   AND NOT EXISTS(SELECT 1 FROM sqlite_schema) THEN 'empty'
            \\ WHEN application_id=0x4C4F4F4D AND user_version BETWEEN 1 AND 10
            \\   AND (SELECT count(*) FROM sqlite_schema WHERE name IN
            \\   ('sources','originals','passages','identities','fulltext','index_passage','forget_passage'))=7
            \\   AND (user_version=1 OR (SELECT count(*) FROM sqlite_schema WHERE type='table'
            \\      AND name IN ('sync_state','sync_exclusions','sync_deferred','embeddings'))=4)
            \\   AND (user_version<3 OR EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='briefing_delivery'))
            \\   AND (user_version<4 OR EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='relationships'))
            \\   AND (user_version<5 OR ((SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN ('turns','turn_inputs'))=2
            \\   AND (SELECT count(*) FROM sqlite_schema WHERE type='trigger' AND tbl_name='sources'
            \\     AND name IN ('invalidate_turns_on_edit','invalidate_turns_on_delete'))=2))
            \\   AND (user_version<6 OR EXISTS(SELECT 1 FROM pragma_table_info('turns') WHERE name='subject' AND type='TEXT'))
            \\   AND (user_version<7 OR EXISTS(SELECT 1 FROM pragma_table_info('turns') WHERE name='subject_confirmed' AND type='INTEGER'))
            \\   AND (user_version<8 OR (SELECT count(*) FROM pragma_table_info('reminders')
            \\     WHERE name IN ('id','due','body','body_digest','state') AND type='TEXT')=5)
            \\   AND (user_version<9 OR (
            \\     EXISTS(SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='cancel_event_reminders' AND tbl_name='sources')
            \\     AND EXISTS(SELECT 1 FROM pragma_foreign_key_list('reminders') WHERE "from"='source_id' AND "table"='sources' AND "to"='id' AND on_delete='CASCADE')))
            \\   AND (user_version<10 OR (
            \\     EXISTS(SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='mark_event_review' AND tbl_name='sources')
            \\     AND EXISTS(SELECT 1 FROM pragma_table_info('reminders') WHERE name='review_token' AND type='TEXT')))
            \\ THEN CAST(user_version AS TEXT) END
            \\FROM pragma_application_id, pragma_user_version, pragma_page_count, pragma_foreign_keys
            \\WHERE foreign_keys=1
        , &.{}) orelse return error.ForeignDatabase;
        defer alloc.free(state);
        const version = if (std.mem.eql(u8, state, "empty")) 0 else try std.fmt.parseInt(usize, state, 10);
        const migrations = [_][:0]const u8{ schema, schema_v2, schema_v3, schema_v4, schema_v5, schema_v6, schema_v7, schema_v8, schema_v9, schema_v10 };
        for (migrations[version..]) |migration| try self.exec(migration);
        try self.exec("COMMIT");
        const journal = try self.query(alloc, "PRAGMA journal_mode=WAL", &.{}) orelse return error.Sqlite;
        defer alloc.free(journal);
        if (!std.mem.eql(u8, journal, "wal")) return error.Sqlite;
        try self.exec("PRAGMA synchronous=FULL");
        return self;
    }

    pub fn close(self: *Archive) void {
        _ = sqlite3_close_v2(self.db);
    }

    pub fn exec(self: *Archive, sql: [:0]const u8) !void {
        try check(sqlite3_exec(self.db, sql.ptr, null, null, null));
    }

    pub fn run(self: *Archive, sql: [:0]const u8, args: []const []const u8) !void {
        _ = try self.execute(null, sql, args);
    }

    /// Caller owns the first column of the first row. SQL NULL or no rows returns null.
    pub fn query(self: *Archive, alloc: Allocator, sql: [:0]const u8, args: []const []const u8) !?[]const u8 {
        return self.execute(alloc, sql, args);
    }

    fn execute(self: *Archive, alloc: ?Allocator, sql: [:0]const u8, args: []const []const u8) !?[]const u8 {
        var prepared: ?*Statement = null;
        var tail: [*:0]const u8 = undefined;
        try check(sqlite3_prepare_v2(self.db, sql.ptr, -1, &prepared, &tail));
        const stmt = prepared orelse return error.Sqlite;
        defer _ = sqlite3_finalize(stmt);
        if (std.mem.trim(u8, std.mem.span(tail), " \n\r\t").len != 0 or
            sqlite3_bind_parameter_count(stmt) != args.len) return error.Sqlite;
        for (args, 1..) |arg, i| {
            // SQLITE_STATIC is safe because all statements finish before returning.
            if (arg.len > std.math.maxInt(c_int) or
                sqlite3_bind_text(stmt, @intCast(i), arg.ptr, @intCast(arg.len), null) != 0)
                return error.Sqlite;
        }
        var result: ?[]const u8 = null;
        errdefer if (result) |value| alloc.?.free(value);
        var first = true;
        while (true) switch (sqlite3_step(stmt)) {
            100 => { // SQLITE_ROW
                if (first and alloc != null and sqlite3_column_type(stmt, 0) != 5) {
                    const text = sqlite3_column_text(stmt, 0) orelse return error.Sqlite;
                    const n: usize = @intCast(sqlite3_column_bytes(stmt, 0));
                    result = try alloc.?.dupe(u8, text[0..n]);
                }
                first = false;
            },
            101 => return result, // SQLITE_DONE
            sqlite_busy => return error.Busy,
            else => return error.Sqlite,
        };
    }

    pub fn put(self: *Archive, alloc: Allocator, id: []const u8, blob: []const u8, kind: []const u8, key: []const u8, passages: []const u8) !bool {
        try self.exec("BEGIN IMMEDIATE");
        errdefer self.exec("ROLLBACK") catch {};
        const inserted = try self.putInTransaction(alloc, id, blob, kind, key, passages);
        try self.exec("COMMIT");
        return inserted;
    }

    // Order updates after edits, reviews and removals, even within one millisecond.
    fn nextTime(self: *Archive, alloc: Allocator, kind: []const u8, key: []const u8) ![]const u8 {
        return try self.query(alloc,
            \\SELECT CASE WHEN latest>=stamp THEN strftime('%Y-%m-%dT%H:%M:%fZ',latest,'+0.001 seconds')
            \\ ELSE stamp END FROM (
            \\   SELECT max(coalesce(s.superseded_at,r.recorded_at,s.recorded_at)) AS latest, strftime('%Y-%m-%dT%H:%M:%fZ','now') AS stamp
            \\   FROM sources s LEFT JOIN relationships r ON r.source_id=s.id WHERE kind=? AND source_key=?
            \\ )
        , &.{ kind, key }) orelse return error.Sqlite;
    }

    /// End current visibility in the caller's transaction. Keep the citation.
    pub fn retire(self: *Archive, alloc: Allocator, kind: []const u8, key: []const u8) !bool {
        const at = try self.nextTime(alloc, kind, key);
        defer alloc.free(at);
        try self.run("UPDATE sources SET superseded_at=? WHERE kind=? AND source_key=? AND superseded_at IS NULL", &.{ at, kind, key });
        return sqlite3_changes(self.db) != 0;
    }

    /// The caller commits the complete page together with its checkpoint.
    pub fn putInTransaction(self: *Archive, alloc: Allocator, id: []const u8, blob: []const u8, kind: []const u8, key: []const u8, passages: []const u8) !bool {
        if (try self.query(alloc,
            \\SELECT CASE WHEN kind=?2 AND source_key=?3 AND blob=?4 THEN 'same' ELSE 'conflict' END
            \\FROM sources LEFT JOIN originals USING(id) WHERE id=?1
        , &.{ id, kind, key, blob })) |prior| {
            defer alloc.free(prior);
            if (!std.mem.eql(u8, prior, "same")) return error.SourceConflict;
            return false;
        }
        const at = try self.nextTime(alloc, kind, key);
        defer alloc.free(at);
        try self.run("UPDATE sources SET superseded_at=? WHERE kind=? AND source_key=? AND superseded_at IS NULL", &.{ at, kind, key });
        try self.run("INSERT INTO sources(id,kind,source_key,recorded_at) VALUES(?,?,?,?)", &.{ id, kind, key, at });
        try self.run("INSERT INTO originals(id,blob) VALUES(?,?)", &.{ id, blob });
        try self.run(
            \\INSERT INTO passages(source_id,ordinal,title,body,entities,starts,ends)
            \\SELECT ?1,key,json_extract(value,'$.title'),json_extract(value,'$.body'),
            \\ json_extract(value,'$.entities'),coalesce(json_extract(value,'$.starts'),?2),
            \\ json_extract(value,'$.ends') FROM json_each(?3) WHERE json_type(?3)='array'
        , &.{ id, at, passages });
        if (sqlite3_changes(self.db) == 0) return error.InvalidPassages;
        return true;
    }
};

const testing = std.testing;
const fixture =
    \\[{"title":"O'Hara","body":"Café","entities":["alex"]},
    \\ {"title":"Agenda","body":"Friday","entities":[],"starts":"2025-05-02T09:00:00.000Z","ends":"2025-05-02T09:30:00.000Z"}]
;

fn testPath(tmp: *testing.TmpDir) ![:0]u8 {
    const alloc = testing.allocator;
    const dir = try tmp.dir.realPathFileAlloc(testing.io, ".", alloc);
    defer alloc.free(dir);
    return alloc.printSentinel("{s}/archive.sqlite", .{dir}, 0);
}

fn expectValue(db: *Archive, sql: [:0]const u8, expected: []const u8) !void {
    const value = (try db.query(testing.allocator, sql, &.{})) orelse return error.NoResult;
    defer testing.allocator.free(value);
    try testing.expectEqualStrings(expected, value);
}

test "versions survive restart, exact replay cannot revert an edit, and erasure cascades" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const alloc = testing.allocator;
    const path = try testPath(&tmp);
    defer alloc.free(path);
    {
        var db = try Archive.open(path);
        defer db.close();
        try expectValue(&db, "PRAGMA journal_mode", "wal");
        try expectValue(&db, "PRAGMA foreign_keys", "1");
        try testing.expect(try db.put(alloc, "a", "first", "note", "O'Hara", fixture));
        try expectValue(&db, "SELECT starts=recorded_at FROM passages JOIN sources ON sources.id=source_id WHERE ordinal=0", "1");
        try expectValue(&db, "SELECT ends FROM passages WHERE ordinal=1", "2025-05-02T09:30:00.000Z");
        try db.exec("UPDATE sources SET recorded_at='2999-12-31T23:59:59.999Z'");
        try testing.expect(try db.put(alloc, "b", "second", "note", "O'Hara", fixture));
    }
    var db = try Archive.open(path);
    defer db.close();
    try testing.expect(!try db.put(alloc, "a", "first", "note", "O'Hara", fixture));
    try testing.expectError(error.SourceConflict, db.put(alloc, "b", "other", "note", "O'Hara", fixture));
    try expectValue(&db, "SELECT id FROM sources WHERE superseded_at IS NULL", "b");
    try expectValue(&db, "SELECT recorded_at FROM sources WHERE id='b'", "3000-01-01T00:00:00.000Z");
    try expectValue(&db, "SELECT superseded_at FROM sources WHERE id='a'", "3000-01-01T00:00:00.000Z");
    try expectValue(&db, "SELECT count(*) FROM fulltext WHERE fulltext MATCH 'cafe AND alex'", "2");
    try db.exec("BEGIN IMMEDIATE");
    try testing.expect(try db.retire(alloc, "note", "O'Hara"));
    try db.exec("COMMIT");
    try expectValue(&db, "SELECT superseded_at FROM sources WHERE id='b'", "3000-01-01T00:00:00.001Z");
    try testing.expect(try db.put(alloc, "c", "third", "note", "O'Hara", fixture));
    try expectValue(&db, "SELECT recorded_at FROM sources WHERE id='c'", "3000-01-01T00:00:00.002Z");
    try db.run("DELETE FROM sources WHERE source_key=?", &.{"O'Hara"});
    try expectValue(&db, "SELECT (SELECT count(*) FROM originals)+(SELECT count(*) FROM passages)+(SELECT count(*) FROM fulltext)", "0");
}

test "failed indexing rolls back supersession, originals and FTS" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const alloc = testing.allocator;
    const path = try testPath(&tmp);
    defer alloc.free(path);
    var db = try Archive.open(path);
    defer db.close();
    try testing.expect(try db.put(alloc, "a", "first", "note", "key", fixture));
    try testing.expectError(error.OutOfMemory, db.put(testing.failing_allocator, "b", "second", "note", "key", fixture));
    try testing.expectError(error.InvalidPassages, db.put(alloc, "b", "second", "note", "key", "[]"));
    try db.exec("CREATE TEMP TRIGGER reject BEFORE INSERT ON passages WHEN new.ordinal=1 BEGIN SELECT raise(FAIL,'injected'); END");
    try testing.expectError(error.Sqlite, db.put(alloc, "b", "second", "note", "key", fixture));
    try expectValue(&db, "SELECT id FROM sources WHERE superseded_at IS NULL", "a");
    try expectValue(&db, "SELECT count(*) FROM originals", "1");
    try expectValue(&db, "SELECT count(*) FROM fulltext", "2");
}

test "binding checks, owned results, NULL and errors after the first row" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const alloc = testing.allocator;
    const path = try testPath(&tmp);
    defer alloc.free(path);
    var db = try Archive.open(path);
    defer db.close();
    try testing.expectError(error.Sqlite, db.run("SELECT ?", &.{}));
    try testing.expectError(error.Sqlite, db.query(alloc, "SELECT 'copied' UNION ALL SELECT json('invalid')", &.{}));
    try testing.expect(try db.query(alloc, "SELECT NULL UNION ALL SELECT 1", &.{}) == null);
    const value = (try db.query(alloc, "SELECT ? UNION ALL SELECT 'other'", &.{"a\x00b"})).?;
    defer alloc.free(value);
    try testing.expectEqualStrings("a\x00b", value);
}

test "reject unsafe filenames, foreign databases and unknown versions" {
    for ([_][:0]const u8{ "", "file:demo", ":memory:", "bad\x00name" }) |p|
        try testing.expectError(error.InvalidPath, Archive.open(p));
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const path = try testPath(&tmp);
    defer testing.allocator.free(path);
    var db = try Archive.open(path);
    defer db.close();
    try db.exec("PRAGMA user_version=11");
    try testing.expectError(error.ForeignDatabase, Archive.open(path));
    try db.exec("PRAGMA application_id=0; PRAGMA user_version=0");
    try testing.expectError(error.ForeignDatabase, Archive.open(path));
    try expectValue(&db, "PRAGMA application_id", "0");
}
