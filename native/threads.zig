const std = @import("std");
const Archive = @import("archive.zig").Archive;
const records = @import("records.zig");
const Allocator = std.mem.Allocator;
const Text = []const u8;

pub fn list(db: *Archive, alloc: Allocator, body: Text) !Text {
    const request = try records.parse(struct { after: ?Text = null }, alloc, body);
    if (request.after) |name| try records.identifier(name);
    return try db.query(alloc,
        \\WITH page AS (
        \\ SELECT thread,max(id) head,count(*) total FROM turns
        \\ WHERE thread>? GROUP BY thread ORDER BY thread LIMIT 11
        \\)
        \\SELECT json_object('next',CASE WHEN (SELECT count(*) FROM page)>10 THEN max(thread) END,
        \\ 'threads',json_group_array(json_object('thread',thread,'head',head,'total',total)))
        \\FROM (SELECT * FROM page ORDER BY thread LIMIT 10)
    , &.{request.after orelse ""}) orelse error.Sqlite;
}

// Later answers can build on any input of any earlier turn, even if that
// turn has scrolled off the current page. Keep the history for inspection.
// Probe the provider index first so Gmail retries alone don't scan every input.
const calendar_pending =
    \\SELECT 1 FROM sync_deferred d
    \\ JOIN sources s ON s.kind='document' AND s.source_key=d.source_key AND s.superseded_at IS NULL
    \\ JOIN passages p ON p.source_id=s.id
    \\ JOIN turn_inputs i ON i.passage_id=p.id JOIN turns u ON u.id=i.turn_id
    \\ WHERE EXISTS(SELECT 1 FROM sync_deferred WHERE provider='calendar')
    \\ AND d.provider='calendar' AND u.thread=?1 LIMIT 1
;

pub fn history(db: *Archive, alloc: Allocator, body: Text) !Text {
    const request = try records.parse(struct { thread: Text, beforeId: ?u64 = null }, alloc, body);
    try records.identifier(request.thread);
    if (request.beforeId) |before| if (before == 0 or before > 9007199254740991) return error.InvalidInput;
    return try db.query(alloc,
        \\WITH page AS (
        \\ SELECT * FROM turns WHERE thread=?1 AND id<?2 ORDER BY id DESC LIMIT 11
        \\)
        \\SELECT json_patch(json_object('head',(SELECT coalesce(max(id),0) FROM turns WHERE thread=?1),
        \\ 'total',(SELECT count(*) FROM turns WHERE thread=?1),
        \\ 'next',CASE WHEN (SELECT count(*) FROM page)>10 THEN min(id) END,
        \\ 'turns',json_group_array(json_object(
        \\ 'id',id,'created_at',created_at,'question',question,'subject',subject,'answer',answer,
        \\ 'subject_confirmed',json(CASE WHEN subject_confirmed=1 THEN 'true' ELSE 'false' END),
        \\ 'status',status,'model',model,'citations',json(citations),
        \\ 'inputs',json((SELECT json_group_array(passage_id) FROM
        \\   (SELECT passage_id FROM turn_inputs WHERE turn_id=t.id ORDER BY position))))))
        \\,CASE WHEN EXISTS(
    ++ calendar_pending ++
        \\) THEN '{"calendar_pending":true}' ELSE '{}' END)
        \\FROM (SELECT * FROM (SELECT * FROM page ORDER BY id DESC LIMIT 10) ORDER BY id) t
    , &.{ request.thread, try alloc.print("{d}", .{request.beforeId orelse std.math.maxInt(i64)}) }) orelse error.Sqlite;
}

// Read the original ranked inputs in one snapshot. Uncited passages may
// have influenced the answer, and a fresh search can rank them differently.
pub fn evidence(db: *Archive, alloc: Allocator, body: Text) !Text {
    const request = try records.parse(struct { thread: Text, turnId: u64 }, alloc, body);
    try records.identifier(request.thread);
    if (request.turnId == 0 or request.turnId > 9007199254740991) return error.InvalidInput;
    return try db.query(alloc,
        \\WITH inputs AS (
        \\ SELECT p.id,p.source_id,p.ordinal,p.title,p.body,s.kind,s.source_key,s.recorded_at
        \\ FROM turn_inputs i JOIN passages p ON p.id=i.passage_id JOIN sources s ON s.id=p.source_id
        \\ WHERE i.turn_id=?2 ORDER BY i.position
        \\)
        \\SELECT json_object('thread',t.thread,'id',t.id,'passages',json((
        \\ SELECT json_group_array(json_object(
        \\  'id',p.id,'source_id',p.source_id,'ordinal',p.ordinal,'title',p.title,'body',p.body,
        \\  'kind',p.kind,'source_key',p.source_key,'recorded_at',p.recorded_at,
        \\  'citations',json((SELECT json_group_array(json(c.value)) FROM json_each(t.citations) c
        \\    WHERE json_extract(c.value,'$.source_id')=p.source_id AND json_extract(c.value,'$.ordinal')=p.ordinal))))
        \\ FROM inputs p)))
        \\FROM turns t WHERE t.thread=?1 AND t.id=?2
    , &.{ request.thread, try alloc.print("{d}", .{request.turnId}) }) orelse error.NotFound;
}

// Called under BEGIN IMMEDIATE. AUTOINCREMENT keeps a replacement history
// distinguishable even if the thread was erased and recreated under the same name.
fn checkHead(db: *Archive, alloc: Allocator, thread: Text, head: u64) !void {
    const current = try db.query(alloc, "SELECT coalesce(max(id),0) FROM turns WHERE thread=?", &.{thread}) orelse return error.Sqlite;
    if (try std.fmt.parseInt(u64, current, 10) != head) return error.Conflict;
}

pub fn forget(db: *Archive, alloc: Allocator, body: Text) !Text {
    const request = try records.parse(struct { thread: Text, head: u64 }, alloc, body);
    try records.identifier(request.thread);
    try db.exec("BEGIN IMMEDIATE");
    errdefer db.exec("ROLLBACK") catch {};
    try checkHead(db, alloc, request.thread, request.head);
    try db.run("DELETE FROM turns WHERE thread=?", &.{request.thread});
    const result = try db.query(alloc, "SELECT json_object('deleted',changes())", &.{}) orelse return error.Sqlite;
    try db.exec("COMMIT");
    return result;
}

const Citation = struct { source_id: Text, ordinal: u32, quote: ?Text = null };
const Hit = struct { id: u64, source_id: Text, ordinal: u32, title: Text, body: Text };
const Turn = struct {
    thread: Text,
    head: u64,
    question: Text,
    subject: ?Text = null,
    subject_confirmed: bool = false,
    answer: Text,
    status: Text,
    model: ?Text,
    citations: []const Citation,
    inputs: []const u64,
    embedding: ?@import("semantic.zig").Embedding = null,
};

fn validText(value: Text, max: usize) bool {
    return value.len <= max and std.mem.trim(u8, value, " \t\n\r").len > 0 and std.mem.findScalar(u8, value, 0) == null;
}

// Only the checked head may supply a literal question span or an exact
// owner-confirmed subject. Neither older turns nor answers qualify.
fn searchQuestion(db: *Archive, alloc: Allocator, turn: Turn) !Text {
    const subject = turn.subject orelse {
        if (turn.subject_confirmed) return error.InvalidInput;
        return turn.question;
    };
    if (turn.model == null or subject.len == 0 or subject.len > 128) return error.InvalidInput;
    const view = std.unicode.Utf8View.init(subject) catch return error.InvalidInput;
    var it = view.iterator();
    var leading = true;
    while (it.nextCodepoint()) |cp| switch (cp) {
        0...31, 127...159 => return error.InvalidInput,
        // Reject whitespace at either edge, matching JavaScript trim().
        ' ', 0xa0, 0x1680, 0x2000...0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff => {
            if (leading or it.i == subject.len) return error.InvalidInput;
        },
        else => leading = false,
    };
    _ = try db.query(alloc,
        \\SELECT 1 FROM turns WHERE thread=?1 AND id=?2
        \\ AND (instr(question,?3)>0 OR (?4='1' AND subject_confirmed=1 AND subject=?3))
    , &.{ turn.thread, try alloc.print("{d}", .{turn.head}), subject, if (turn.subject_confirmed) "1" else "0" }) orelse return error.InvalidInput;
    // Keep the subject inside the keyword limit without adding search terms.
    const q = try alloc.print("{s}: {s}", .{ subject, turn.question });
    if (q.len > 4000) return error.InvalidInput;
    return q;
}

fn checkEvidence(turn: Turn, hits: []const Hit) !void {
    if (turn.inputs.len != hits.len) return error.Conflict;
    for (turn.inputs, hits) |id, hit| if (id != hit.id) return error.Conflict;

    if (std.mem.eql(u8, turn.status, "insufficient")) {
        if (turn.citations.len != 0) return error.InvalidInput;
        return;
    }
    if (turn.citations.len == 0) return error.InvalidInput;
    if (std.mem.eql(u8, turn.status, "excerpts")) {
        if (turn.model != null or turn.citations.len != hits.len) return error.InvalidInput;
        for (turn.citations, hits) |c, hit| {
            if (c.quote != null or !std.mem.eql(u8, hit.source_id, c.source_id) or hit.ordinal != c.ordinal) return error.InvalidInput;
        }
        return;
    }
    if (turn.model == null or !std.mem.eql(u8, turn.status, "answered")) return error.InvalidInput;
    for (turn.citations) |c| {
        const quote = c.quote orelse return error.InvalidInput;
        if (!validText(quote, 4800)) return error.InvalidInput;
        for (hits) |hit| {
            if (!std.mem.eql(u8, hit.source_id, c.source_id) or hit.ordinal != c.ordinal) continue;
            if (std.mem.find(u8, hit.body, quote) == null and std.mem.find(u8, hit.title, quote) == null) return error.InvalidInput;
            break;
        } else return error.InvalidInput;
    }
}

pub fn append(db: *Archive, alloc: Allocator, body: Text) !Text {
    const turn = try records.parse(Turn, alloc, body);
    try records.identifier(turn.thread);
    if (!validText(turn.question, 4000) or !validText(turn.answer, 16000) or turn.inputs.len > 5 or turn.citations.len > 5) return error.InvalidInput;
    if (turn.model) |model| _ = try records.label(model);
    try db.exec("BEGIN IMMEDIATE");
    errdefer db.exec("ROLLBACK") catch {};
    try checkHead(db, alloc, turn.thread, turn.head);
    if (try db.query(alloc, calendar_pending, &.{turn.thread}) != null) return error.Conflict;
    // Repeat the same ranked search under the write lock. Passage IDs are
    // immutable and never reused, including for byte-identical reimports.
    const q = try searchQuestion(db, alloc, turn);
    const result = try @import("api.zig").search(db, alloc, .{ .q = q, .limit = 5, .embedding = turn.embedding });
    const current = try std.json.parseFromSliceLeaky(struct { hits: []const Hit }, alloc, result, .{ .ignore_unknown_fields = true });
    try checkEvidence(turn, current.hits);
    const id = try db.query(alloc,
        \\INSERT INTO turns(thread,question,answer,status,model,citations,subject,subject_confirmed)
        \\ VALUES(?,?,?,?,nullif(?,''),?,nullif(?,''),?) RETURNING id
    , &.{ turn.thread, turn.question, turn.answer, turn.status, turn.model orelse "", try records.json(alloc, turn.citations), turn.subject orelse "", if (turn.subject_confirmed) "1" else "0" }) orelse return error.Sqlite;
    try db.run(
        \\INSERT INTO turn_inputs(turn_id,passage_id,position) SELECT ?1,value,key FROM json_each(?2)
    , &.{ id, try records.json(alloc, turn.inputs) });
    const receipt = try alloc.print("{{\"id\":{s}}}", .{id});
    try db.exec("COMMIT");
    return receipt;
}
