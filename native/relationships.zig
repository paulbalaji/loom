const std = @import("std");
const Archive = @import("archive.zig").Archive;
const records = @import("records.zig");
const Allocator = std.mem.Allocator;
const Text = []const u8;

// These keys are explicit and case-sensitive. A display name or an alias from
// the passage search index cannot resolve or silently merge two participants.
fn entityId(id: Text) !Text {
    const colon = std.mem.findScalar(u8, id, ':') orelse return error.InvalidInput;
    const kind = id[0..colon];
    if (!std.mem.eql(u8, kind, "person") and !std.mem.eql(u8, kind, "organization") and
        !std.mem.eql(u8, kind, "event")) return error.InvalidInput;
    const key = id[colon + 1 ..];
    if (key.len == 0 or id.len > 256) return error.InvalidInput;
    for (key) |c| {
        if (!std.ascii.isAlphanumeric(c) and c != '-' and c != '_' and c != '.') return error.InvalidInput;
    }
    return id;
}

// std.json also accepts numeric strings as enum ordinals. Review decisions
// must use the exact action name, never a numeric value.
const Action = enum { approve, reject, correct, revoke };
const Status = enum { pending, approved, rejected, revoked };
const Request = struct {
    source_id: ?Text = null,
    ordinal: ?u32 = null,
    id: ?Text = null,
    revision: ?u32 = null,
    action: ?Text = null,
    subject_id: ?Text = null,
    subject: ?Text = null,
    relation: ?Text = null,
    object_id: ?Text = null,
    object: ?Text = null,
    valid_from: ?Text = null,
    valid_until: ?Text = null,

    fn fields(r: Request, alloc: Allocator) ![7]Text {
        const subject = try entityId(r.subject_id orelse return error.InvalidInput);
        const object = try entityId(r.object_id orelse return error.InvalidInput);
        if (std.mem.eql(u8, subject, object)) return error.InvalidInput;
        const from = try records.instant(alloc, r.valid_from orelse return error.InvalidInput);
        const until = if (r.valid_until) |v| try records.instant(alloc, v) else "";
        if (until.len != 0 and std.mem.order(u8, from, until) != .lt) return error.InvalidInput;
        return .{
            subject,
            try records.label(r.subject orelse return error.InvalidInput),
            try records.label(r.relation orelse return error.InvalidInput),
            object,
            try records.label(r.object orelse return error.InvalidInput),
            from,
            until,
        };
    }
};

const insert =
    \\INSERT INTO relationships(id,revision,recorded_at,status,source_id,ordinal,
    \\ subject_id,subject,relation,object_id,object,valid_from,valid_until)
;
const receipt = " RETURNING json_object('id',id,'revision',revision,'status',status,'recorded_at',recorded_at)";

pub fn propose(db: *Archive, alloc: Allocator, body: Text) !Text {
    const r = try records.parse(Request, alloc, body);
    if (r.id != null or r.revision != null or r.action != null) return error.InvalidInput;
    const source = r.source_id orelse return error.InvalidInput;
    if (source.len != 64 or r.ordinal == null) return error.InvalidInput;
    const args = [_]Text{ source, try alloc.print("{d}", .{r.ordinal.?}) } ++ try r.fields(alloc);
    return try db.query(alloc, insert ++
        \\ SELECT lower(hex(randomblob(16))),1,max(s.recorded_at,strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        \\ 'pending',p.source_id,p.ordinal,?3,?4,?5,?6,?7,?8,nullif(?9,'')
        \\ FROM passages p JOIN sources s ON s.id=p.source_id
        \\ WHERE p.source_id=?1 AND p.ordinal=?2 AND s.superseded_at IS NULL
    ++ receipt, &args) orelse error.NotFound;
}

pub fn review(db: *Archive, alloc: Allocator, body: Text) !Text {
    const r = try records.parse(Request, alloc, body);
    const action = std.meta.stringToEnum(Action, r.action orelse "") orelse return error.InvalidInput;
    const id = r.id orelse return error.InvalidInput;
    const revision = r.revision orelse return error.InvalidInput;
    if (r.source_id != null or r.ordinal != null or id.len != 32 or revision == 0) return error.InvalidInput;
    const status: Text = switch (action) {
        .approve => "approved",
        .reject => "rejected",
        .correct => "pending",
        .revoke => "revoked",
    };
    const fields = if (action == .correct) try r.fields(alloc) else blk: {
        if (r.subject_id != null or r.subject != null or r.relation != null or r.object_id != null or
            r.object != null or r.valid_from != null or r.valid_until != null) return error.InvalidInput;
        break :blk @as([7]Text, @splat(""));
    };
    const args = [_]Text{ id, try alloc.print("{d}", .{revision}), status } ++ fields;
    // Compare and append in one statement. Only a full correction replaces
    // fields; a decision always applies to the exact version the owner saw.
    return try db.query(alloc, insert ++
        \\ SELECT r.id,r.revision+1,max(strftime('%Y-%m-%dT%H:%M:%fZ','now'),
        \\ strftime('%Y-%m-%dT%H:%M:%fZ',r.recorded_at,'+0.001 seconds')),?3,r.source_id,r.ordinal,
        \\ coalesce(nullif(?4,''),r.subject_id),coalesce(nullif(?5,''),r.subject),coalesce(nullif(?6,''),r.relation),
        \\ coalesce(nullif(?7,''),r.object_id),coalesce(nullif(?8,''),r.object),coalesce(nullif(?9,''),r.valid_from),
        \\ CASE WHEN ?3='pending' THEN nullif(?10,'') ELSE r.valid_until END
        \\ FROM relationships r JOIN sources s ON s.id=r.source_id
        \\ WHERE r.id=?1 AND r.revision=?2 AND s.superseded_at IS NULL
        \\ AND NOT EXISTS(SELECT 1 FROM relationships n WHERE n.id=r.id AND n.revision>r.revision)
        \\ AND ((?3 IN ('approved','rejected') AND r.status='pending')
        \\   OR (?3='revoked' AND r.status='approved') OR (?3='pending' AND r.status!='revoked'))
    ++ receipt, &args) orelse error.Conflict;
}

const relationshipFields =
    \\'id',id,'revision',revision,'recorded_at',recorded_at,'status',status,
    \\'source_id',source_id,'ordinal',ordinal,'kind',kind,'source_key',source_key,'title',title,'body',body,
    \\'subject_id',subject_id,'subject',subject,'relation',relation,'object_id',object_id,'object',object,
    \\'valid_from',valid_from,'valid_until',valid_until
;

fn validId(id: Text) bool {
    if (id.len != 32) return false;
    for (id) |c| if (!std.ascii.isHex(c) or std.ascii.isUpper(c)) return false;
    return true;
}

pub fn history(db: *Archive, alloc: Allocator, body: Text) !Text {
    const r = try records.parse(struct { id: Text, revision: ?u32 = null }, alloc, body);
    if (!validId(r.id) or r.revision == 0) return error.InvalidInput;
    // Revisions are consecutive, starting at one. Paging backwards from the
    // next revision stays stable when another decision arrives.
    return try db.query(alloc,
        \\SELECT json_object('next',CASE WHEN min(revision)>1 THEN min(revision)-1 END,
        \\ 'relationships',json_group_array(json_object('superseded_at',superseded_at,
    ++ relationshipFields ++
        \\))) FROM (
        \\ SELECT r.*,s.kind,s.source_key,s.superseded_at,p.title,p.body
        \\ FROM relationships r JOIN sources s ON s.id=r.source_id
        \\ JOIN passages p ON p.source_id=r.source_id AND p.ordinal=r.ordinal
        \\ WHERE r.id=?1 AND r.revision<=?2 ORDER BY r.revision DESC LIMIT 10
        \\) HAVING count(*)>0
    , &.{ r.id, try alloc.print("{d}", .{r.revision orelse std.math.maxInt(u32)}) }) orelse error.NotFound;
}

pub fn search(db: *Archive, alloc: Allocator, body: Text) !Text {
    const r = try records.parse(struct {
        entity: ?Text = null,
        relation: ?Text = null,
        status: Text = "approved",
        at: ?Text = null,
        asOf: ?Text = null,
        limit: u8 = 20,
        before: ?Text = null,
    }, alloc, body);
    if (r.limit == 0 or r.limit > 100 or std.meta.stringToEnum(Status, r.status) == null) return error.InvalidInput;
    // Fixed-width UTC plus the immutable relationship ID breaks ties without
    // depending on the boundary row still being present or pending.
    if (r.before) |cursor| {
        if (cursor.len != 24 + 32 or !validId(cursor[24..])) return error.InvalidInput;
        _ = try records.instant(alloc, cursor[0..24]);
    }
    // Resolve review history at asOf independently of the validity interval.
    // A later rejection or correction must hide earlier matching revisions.
    return try db.query(alloc,
        \\WITH page AS (
        \\ SELECT r.rowid AS seq,r.recorded_at||r.id AS cursor
        \\ FROM relationships r JOIN sources s ON s.id=r.source_id
        \\ WHERE r.status=?1 AND (?2='' OR ?2 IN (r.subject_id,r.object_id)) AND (?3='' OR r.relation=?3)
        \\ AND (?4='' OR (r.valid_from<=?4 AND (r.valid_until IS NULL OR r.valid_until>?4)))
        \\ AND (?5='' OR r.recorded_at<=?5) AND (s.superseded_at IS NULL OR (?5!='' AND s.superseded_at>?5))
        \\ AND NOT EXISTS(SELECT 1 FROM relationships n WHERE n.id=r.id AND n.revision>r.revision
        \\   AND (?5='' OR n.recorded_at<=?5))
        \\ AND (?7='' OR r.recorded_at||r.id < ?7)
        \\ ORDER BY cursor DESC LIMIT ?6+1
        \\)
        \\SELECT json_object('next',CASE WHEN EXISTS(SELECT 1 FROM page LIMIT 1 OFFSET ?6) THEN min(cursor) END,
        \\ 'relationships',json_group_array(json_object(
    ++ relationshipFields ++
        \\))) FROM (
        \\ SELECT page.cursor,r.*,s.kind,s.source_key,p.title,p.body
        \\ FROM page JOIN relationships r ON r.rowid=page.seq JOIN sources s ON s.id=r.source_id
        \\ JOIN passages p ON p.source_id=r.source_id AND p.ordinal=r.ordinal
        \\ ORDER BY page.cursor DESC LIMIT ?6
        \\)
    , &.{
        r.status,
        if (r.entity) |v| try entityId(v) else "",
        if (r.relation) |v| try records.label(v) else "",
        if (r.at) |v| try records.instant(alloc, v) else "",
        if (r.asOf) |v| try records.instant(alloc, v) else "",
        try alloc.print("{d}", .{r.limit}),
        r.before orelse "",
    }) orelse error.Sqlite;
}
