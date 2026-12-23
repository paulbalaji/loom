const std = @import("std");
const whatsapp = @import("whatsapp.zig");
const Allocator = std.mem.Allocator;
const Text = []const u8;
const whitespace = " \t\r\n";

// Zig permits byte arrays for strings and numeric strings for integers.
// Validate token types and bound lists before asking the typed parser to allocate.
fn validateShape(alloc: Allocator, body: Text) !void {
    var scanner = std.json.Scanner.initCompleteInput(alloc, body);
    defer scanner.deinit();
    try validateObject(&scanner, alloc, true);
    if (try scanner.next() != .end_of_document) return error.InvalidInput;
}

fn validateObject(scanner: *std.json.Scanner, alloc: Allocator, root: bool) !void {
    if (try scanner.next() != .object_begin) return error.InvalidInput;
    while (try scanner.peekNextTokenType() == .string) {
        const name = switch (try scanner.nextAlloc(alloc, .alloc_if_needed)) {
            inline .string, .allocated_string => |v| v,
            else => return error.InvalidInput,
        };
        if (root and std.mem.eql(u8, name, "embedding")) {
            try validateObject(scanner, alloc, false);
            continue;
        }
        if (root and std.mem.eql(u8, name, "subject_confirmed")) {
            const token = try scanner.peekNextTokenType();
            if (token != .true and token != .false) return error.InvalidInput;
            try scanner.skipValue();
            continue;
        }
        const items = root and (std.mem.eql(u8, name, "items") or std.mem.eql(u8, name, "deferred") or std.mem.eql(u8, name, "citations"));
        const removed = root and std.mem.eql(u8, name, "removed");
        const vector = std.mem.eql(u8, name, "vector");
        const inputs = root and std.mem.eql(u8, name, "inputs");
        if (items or removed or inputs or vector or std.mem.eql(u8, name, "aliases") or std.mem.eql(u8, name, "entities")) {
            if (try scanner.next() != .array_begin) return error.InvalidInput;
            const max: usize = if (items or removed) 10 else if (vector) 8192 else 32;
            const element: std.json.TokenType = if (items) .object_begin else if (vector or inputs) .number else .string;
            var n: usize = 0;
            while (try scanner.peekNextTokenType() == element) {
                if (n == max) return error.InvalidInput;
                if (items) try validateObject(scanner, alloc, false) else try scanner.skipValue();
                n += 1;
            }
            if (try scanner.next() != .array_end) return error.InvalidInput;
        } else {
            const numeric = std.mem.eql(u8, name, "limit") or std.mem.eql(u8, name, "ordinal") or std.mem.eql(u8, name, "revision") or
                std.mem.eql(u8, name, "head") or std.mem.eql(u8, name, "beforeId") or std.mem.eql(u8, name, "turnId") or std.mem.eql(u8, name, "minutes");
            const actual = try scanner.peekNextTokenType();
            const nullable = root and actual == .null and (std.mem.eql(u8, name, "expected") or std.mem.eql(u8, name, "model"));
            const expected: std.json.TokenType = if (numeric) .number else .string;
            if (actual != expected and !nullable) return error.InvalidInput;
            try scanner.skipValue();
        }
    }
    if (try scanner.next() != .object_end) return error.InvalidInput;
}

pub fn parse(comptime T: type, alloc: Allocator, body: Text) !T {
    validateShape(alloc, body) catch return error.InvalidInput;
    return std.json.parseFromSliceLeaky(T, alloc, body, .{}) catch |err| switch (err) {
        error.OutOfMemory => return error.OutOfMemory,
        else => return error.InvalidInput,
    };
}

pub fn json(alloc: Allocator, value: anytype) !Text {
    return std.json.Stringify.valueAlloc(alloc, value, .{ .emit_null_optional_fields = false });
}

pub fn digest(bytes: Text) [64]u8 {
    var hash: [32]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(bytes, &hash, .{});
    return std.fmt.bytesToHex(hash, .lower);
}

pub fn lowerHex(value: Text, length: usize) bool {
    if (value.len != length) return false;
    for (value) |c| if (!std.ascii.isHex(c) or std.ascii.isUpper(c)) return false;
    return true;
}

pub fn verifiedOriginal(db: *@import("archive.zig").Archive, alloc: Allocator, id: Text) !Text {
    const blob = try db.query(alloc, "SELECT blob FROM originals WHERE id=?", &.{id}) orelse return error.NotFound;
    if (!std.mem.eql(u8, &digest(blob), id)) return error.DamagedOriginal;
    return blob;
}

pub fn identifier(value: Text) !void {
    if (value.len == 0 or value.len > 64) return error.InvalidInput;
    for (value, 0..) |c, i| {
        if (std.ascii.isAlphanumeric(c)) continue;
        if (i == 0 or (c != '-' and c != '_' and c != '.')) return error.InvalidInput;
    }
}

pub fn label(value: Text) !Text {
    const trimmed = std.mem.trim(u8, value, whitespace);
    if (trimmed.len == 0 or trimmed.len > 256 or std.mem.findScalar(u8, trimmed, 0) != null) return error.InvalidInput;
    return trimmed;
}

pub fn kind(value: Text) !void {
    for ([_]Text{ "note", "document", "silvergrain", "whatsapp" }) |name| {
        if (std.mem.eql(u8, value, name)) return;
    }
    return error.InvalidInput;
}

fn number(s: Text) !u16 {
    for (s) |b| if (!std.ascii.isDigit(b)) return error.InvalidInput;
    return std.fmt.parseInt(u16, s, 10) catch error.InvalidInput;
}

// Fixed-width UTC is also the lexical order used by the archive.
pub fn instant(alloc: Allocator, text: Text) !Text {
    if ((text.len != 20 and text.len != 24) or text[text.len - 1] != 'Z' or
        text[4] != '-' or text[7] != '-' or text[10] != 'T' or text[13] != ':' or text[16] != ':') return error.InvalidInput;
    const year = try number(text[0..4]);
    const month = try number(text[5..7]);
    const day = try number(text[8..10]);
    const leap = year % 4 == 0 and (year % 100 != 0 or year % 400 == 0);
    const days: u16 = switch (month) {
        2 => if (leap) 29 else 28,
        4, 6, 9, 11 => 30,
        1, 3, 5, 7, 8, 10, 12 => 31,
        else => return error.InvalidInput,
    };
    if (day == 0 or day > days or try number(text[11..13]) >= 24 or try number(text[14..16]) >= 60 or try number(text[17..19]) >= 60) return error.InvalidInput;
    if (text.len == 20) return alloc.print("{s}.000Z", .{text[0..19]});
    if (text[19] != '.') return error.InvalidInput;
    _ = try number(text[20..23]);
    return text;
}

pub const Source = struct {
    kind: Text,
    key: Text,
    raw: Text,
    title: ?Text = null,
    at: ?Text = null,
    until: ?Text = null,
    entities: []const Text = &.{},
    dateOrder: ?Text = null,
    offset: ?Text = null,

    pub fn fromJson(alloc: Allocator, body: Text) !Source {
        return validated(try parse(Source, alloc, body), alloc);
    }

    pub fn validated(input: Source, alloc: Allocator) !Source {
        var s = input;
        try kind(s.kind);
        s.key = try label(s.key);
        if (std.mem.startsWith(u8, s.key, "loom-sync:")) return error.InvalidInput;
        if (s.title) |title| s.title = try label(title);
        if (s.raw.len > 500_000) return error.TooLarge;
        if (std.mem.trim(u8, s.raw, whitespace).len == 0 or std.mem.findScalar(u8, s.raw, 0) != null) return error.InvalidInput;
        if (s.entities.len > 32) return error.InvalidInput;
        for (s.entities) |name| _ = try label(name);
        if (std.mem.eql(u8, s.kind, "whatsapp")) {
            if (s.dateOrder == null or s.offset == null or s.at != null or s.until != null) return error.InvalidInput;
        } else if (s.dateOrder != null or s.offset != null) return error.InvalidInput;
        if (s.at) |at| s.at = try instant(alloc, at);
        if (s.until) |until| {
            s.until = try instant(alloc, until);
            if (s.at == null or std.mem.order(u8, s.at.?, s.until.?) != .lt) return error.InvalidInput;
        }
        return s;
    }

    const Passage = struct { title: Text, body: Text, starts: ?Text, ends: ?Text, entities: []const Text };

    fn appendChunks(writer: *std.json.Stringify, count: *usize, row: Passage) !void {
        var start: usize = 0;
        while (true) {
            if (count.* >= 2000) return error.TooLarge;
            // Match the Worker's 1,200 code points and 100-code-point overlap.
            var end = start;
            var next = start;
            for (0..1200) |i| {
                if (end == row.body.len) break;
                end += try std.unicode.utf8ByteSequenceLength(row.body[end]);
                if (i == 1099) next = end;
            }
            var passage = row;
            passage.body = row.body[start..end];
            try writer.write(passage);
            // Shared titles and entities repeat on each message. Bound the
            // expanded JSON as we go, reserving space for the closing bracket.
            if (writer.writer.buffered().len >= 1_500_000) return error.TooLarge;
            count.* += 1;
            if (end == row.body.len) break;
            start = next;
        }
    }

    pub fn passages(s: Source, alloc: Allocator) !struct { bytes: Text, count: usize } {
        var entities: std.ArrayList(Text) = .empty;
        for (s.entities) |name| {
            const normalized = try std.ascii.allocLowerString(alloc, try label(name));
            for (entities.items) |existing| {
                if (std.mem.eql(u8, existing, normalized)) break;
            } else try entities.append(alloc, normalized);
        }
        var out: std.Io.Writer.Allocating = .init(alloc);
        var writer: std.json.Stringify = .{ .writer = &out.writer, .options = .{ .emit_null_optional_fields = false } };
        var count: usize = 0;
        try writer.beginArray();
        const title = s.title orelse s.key;
        if (std.mem.eql(u8, s.kind, "whatsapp")) {
            const messages = try whatsapp.parse(alloc, s.raw, s.dateOrder.?, s.offset.?);
            if (messages.len == 0) return error.InvalidInput;
            for (messages) |message| {
                var names: []const Text = entities.items;
                if (message.sender) |sender| {
                    const name = try std.ascii.allocLowerString(alloc, try label(sender));
                    var merged: std.ArrayList(Text) = .empty;
                    try merged.append(alloc, name);
                    for (entities.items) |other| {
                        if (!std.mem.eql(u8, name, other)) try merged.append(alloc, other);
                    }
                    names = merged.items;
                }
                try appendChunks(&writer, &count, .{
                    .title = title,
                    .body = message.body,
                    .starts = message.starts,
                    .ends = null,
                    .entities = names,
                });
            }
        } else {
            try appendChunks(&writer, &count, .{
                .title = title,
                .body = s.raw,
                .starts = s.at,
                .ends = s.until,
                .entities = entities.items,
            });
        }
        try writer.endArray();
        return .{ .bytes = out.written(), .count = count };
    }
};

test "calendar validation rejects rollover and normalizes whole seconds" {
    const a = std.testing.allocator;
    const time = try instant(a, "2024-02-29T23:59:59Z");
    defer a.free(time);
    try std.testing.expectEqualStrings("2024-02-29T23:59:59.000Z", time);
    for ([_]Text{ "2025-02-29T00:00:00Z", "2026-04-31T00:00:00Z", "2025-01-01T24:00:00Z", "bad" }) |bad|
        try std.testing.expectError(error.InvalidInput, instant(a, bad));
}
