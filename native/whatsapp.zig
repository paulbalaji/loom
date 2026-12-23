const std = @import("std");
const mem = std.mem;
const records = @import("records.zig");
const Text = []const u8;
const Allocator = mem.Allocator;

pub const Message = struct { body: Text, starts: Text, sender: ?Text };

fn decimal(s: Text, min: usize, max: usize) !u16 {
    if (s.len < min or s.len > max) return error.InvalidInput;
    var value: u16 = 0;
    for (s) |c| {
        if (!std.ascii.isDigit(c)) return error.InvalidInput;
        value = value * 10 + (c - '0');
    }
    return value;
}

fn zoneMinutes(offset: Text) !i32 {
    if (offset.len != 6 or (offset[0] != '+' and offset[0] != '-') or offset[3] != ':') return error.InvalidInput;
    const hours = try decimal(offset[1..3], 2, 2);
    const mins = try decimal(offset[4..], 2, 2);
    if (hours > 14 or mins > 59) return error.InvalidInput;
    const value: i32 = hours * 60 + mins;
    return if (offset[0] == '-') -value else value;
}

const WallTime = struct {
    year: u16,
    month: u16,
    day: u16,
    hour: u16,
    minute: u16,
    second: u16,

    fn stamp(t: WallTime, alloc: Allocator) !Text {
        return alloc.print("{d:0>4}-{d:0>2}-{d:0>2}T{d:0>2}:{d:0>2}:{d:0>2}.000Z", .{
            t.year, t.month, t.day, t.hour, t.minute, t.second,
        });
    }

    fn monthDays(t: WallTime) u16 {
        return std.time.epoch.getDaysInMonth(t.year, @fromBackingInt(@intCast(t.month)));
    }

    fn utc(local: WallTime, alloc: Allocator, zone: i32) !Text {
        // Validate before applying the offset, which can cross at most one day.
        const checked = try records.instant(alloc, try local.stamp(alloc));
        if (zone == 0) return checked;
        var t = local;
        const mins = @as(i32, t.hour) * 60 + t.minute - zone;
        t.hour = @intCast(@divTrunc(@mod(mins, 1440), 60));
        t.minute = @intCast(@mod(mins, 60));
        if (mins < 0) {
            t.day -= 1;
            if (t.day == 0) {
                if (t.month == 1) {
                    if (t.year == 0) return error.InvalidInput;
                    t.year -= 1;
                    t.month = 13;
                }
                t.month -= 1;
                t.day = t.monthDays();
            }
        } else if (mins >= 1440) {
            t.day += 1;
            if (t.day > t.monthDays()) {
                t.day = 1;
                t.month += 1;
                if (t.month == 13) {
                    if (t.year == 9999) return error.InvalidInput;
                    t.year += 1;
                    t.month = 1;
                }
            }
        }
        return t.stamp(alloc);
    }
};

fn skipSpace(text: Text) Text {
    var s = mem.trimStart(u8, text, " \t");
    while (mem.cutPrefix(u8, s, "\u{a0}")) |rest| s = mem.trimStart(u8, rest, " \t");
    return s;
}

fn header(alloc: Allocator, line: Text, dmy: bool, zone: i32) !?Message {
    const start = mem.cutPrefix(u8, line, "[") orelse line;
    if (start.len == 0 or !std.ascii.isDigit(start[0])) return null;
    const date, const clock = mem.cutScalar(u8, start, ' ') orelse return null;
    var parts = mem.splitAny(u8, mem.cutSuffix(u8, date, ",") orelse date, "/.");
    const a = parts.first();
    const b = parts.next() orelse return null;
    const y = parts.next() orelse return null;
    const h, const rest = mem.cutScalar(u8, mem.trimStart(u8, clock, " "), ':') orelse return null;
    var hour = decimal(h, 1, 2) catch return null;
    if (parts.next() != null or (y.len != 2 and y.len != 4) or rest.len < 2) return error.InvalidInput;
    const minute = try decimal(rest[0..2], 2, 2);
    var tail = rest[2..];
    var second: u16 = 0;
    if (mem.startsWith(u8, tail, ":")) {
        if (tail.len < 3) return error.InvalidInput;
        second = try decimal(tail[1..3], 2, 2);
        tail = tail[3..];
    }
    const period = skipSpace(tail);
    if (period.len >= 3 and (period[2] == ']' or skipSpace(period[2..]).len < period.len - 2) and
        (std.ascii.eqlIgnoreCase(period[0..2], "am") or std.ascii.eqlIgnoreCase(period[0..2], "pm")))
    {
        if (hour == 0 or hour > 12) return error.InvalidInput;
        hour %= 12;
        if (std.ascii.toLower(period[0]) == 'p') hour += 12;
        tail = period[2..];
    }
    tail = mem.cutPrefix(u8, tail, "]") orelse tail;
    const text = skipSpace(tail);
    if (text.len == tail.len) return error.InvalidInput;
    const body = mem.cutPrefix(u8, text, "- ") orelse text;
    const split = mem.find(u8, body, ": ") orelse 0;
    const local: WallTime = .{
        .year = try decimal(y, 2, 4) + @as(u16, if (y.len == 2) 2000 else 0),
        .month = try decimal(if (dmy) b else a, 1, 2),
        .day = try decimal(if (dmy) a else b, 1, 2),
        .hour = hour,
        .minute = minute,
        .second = second,
    };
    return .{ .starts = try local.utc(alloc, zone), .body = body, .sender = if (split == 0) null else body[0..split] };
}

// Clean only candidate headers. Continuation text retains the original marks.
fn clean(line: Text, dest: []u8) Text {
    var i: usize = 0;
    var n: usize = 0;
    while (i < line.len) {
        if (mem.startsWith(u8, line[i..], "\u{200e}") or mem.startsWith(u8, line[i..], "\u{200f}")) {
            i += 3;
            continue;
        }
        if (mem.startsWith(u8, line[i..], "\u{202f}")) {
            dest[n] = ' ';
            i += 3;
        } else {
            dest[n] = line[i];
            i += 1;
        }
        n += 1;
    }
    return dest[0..n];
}

pub fn parse(alloc: Allocator, raw: Text, order: Text, offset: Text) ![]const Message {
    const dmy = mem.eql(u8, order, "DMY");
    if (!dmy and !mem.eql(u8, order, "MDY")) return error.InvalidInput;
    const zone = try zoneMinutes(offset);
    // One derived copy keeps even long multiline messages linear to assemble.
    const copy = try alloc.alloc(u8, raw.len);
    var messages: std.ArrayList(Message) = .empty;
    var used: usize = 0;
    var body_start: usize = 0;
    const export_text = mem.cutPrefix(u8, raw, "\u{feff}") orelse raw;
    var lines = mem.splitScalar(u8, export_text, '\n');
    while (lines.next()) |part| {
        const line = mem.cutSuffix(u8, part, "\r") orelse part;
        const candidate = clean(line, copy[used..]);
        if (try header(alloc, candidate, dmy, zone)) |message| {
            if (messages.items.len == 2000) return error.TooLarge;
            try messages.append(alloc, message);
            used += candidate.len;
            body_start = used - message.body.len;
        } else if (messages.items.len != 0) {
            copy[used] = '\n';
            used += 1;
            @memcpy(copy[used..][0..line.len], line);
            used += line.len;
            messages.items[messages.items.len - 1].body = copy[body_start..used];
        } else if (mem.trim(u8, line, " \t").len != 0) return error.InvalidInput;
    }
    if (messages.items.len == 0) return error.InvalidInput;
    return messages.items;
}

const testing = std.testing;
test "WhatsApp headers preserve sender prefixes, multiline bodies and system messages" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const raw = "\u{feff}\r\n\u{200e}[14/02/2025, 1:30:12\u{202f}PM] Ada\u{200f}: Bring gloves\r\nand a hat\r\n" ++
        "14.2.25 14:00 - Pat: OK\r\n\r\n14/02/25, 14:01 - Pat left";
    const messages = try parse(arena.allocator(), raw, "DMY", "+01:00");
    try testing.expectEqual(3, messages.len);
    try testing.expectEqualStrings("2025-02-14T12:30:12.000Z", messages[0].starts);
    try testing.expectEqualStrings("Ada", messages[0].sender.?);
    try testing.expectEqualStrings("Ada: Bring gloves\nand a hat", messages[0].body);
    try testing.expectEqualStrings("2025-02-14T13:00:00.000Z", messages[1].starts);
    try testing.expectEqualStrings("Pat: OK\n", messages[1].body);
    try testing.expect(messages[2].sender == null);
    try testing.expectEqualStrings("Pat left", messages[2].body);
}

test "WhatsApp UTC offsets cross leap days, year boundaries, midnight and noon" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const west = try parse(a, "[12/31/24, 11:55pm] A: bye\n1/1/25 12:00\u{a0}PM - A: hi", "MDY", "-03:30");
    try testing.expectEqualStrings("2025-01-01T03:25:00.000Z", west[0].starts);
    try testing.expectEqualStrings("2025-01-01T15:30:00.000Z", west[1].starts);
    const east = try parse(a, "1/3/24, 12:05 am - B: hi\n1/1/24, 0:00 - A: hi", "DMY", "+05:45");
    try testing.expectEqualStrings("2024-02-29T18:20:00.000Z", east[0].starts);
    try testing.expectEqualStrings("2023-12-31T18:15:00.000Z", east[1].starts);
}

test "WhatsApp invalid headers, local times, order and offsets fail closed" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const valid = "1/1/25, 12:34 - Ada: first";
    for ([_]Text{
        "",
        "unsupported",
        "29/2/25 0:00 invalid",
        "31/4/25 12:30 PM invalid",
        "1/1/25 13:20pm invalid",
        "1/1/25 0:15 am invalid",
        "1/1/25 24:00 invalid",
        "1/1/25 12:60 invalid",
        "1/1/25 11:50:60 invalid",
        valid ++ "\n32/1/25, 11:10 - Pat: invalid",
    }) |raw|
        try testing.expectError(error.InvalidInput, parse(a, raw, "DMY", "+00:00"));
    for ([_]Text{ "", "Z", "01:00", "+1:00", "+0100", "-00:60", "+15:00", "+1x:20" }) |offset|
        try testing.expectError(error.InvalidInput, parse(a, valid, "DMY", offset));
    try testing.expectError(error.InvalidInput, parse(a, valid, "YMD", "+00:00"));
}

test "WhatsApp caps an import at two thousand messages" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const line = "1/1/25 0:00 - hello\n";
    const raw = try a.alloc(u8, line.len * 2001);
    for (0..2001) |i| @memcpy(raw[i * line.len ..][0..line.len], line);
    try testing.expectEqual(2000, (try parse(a, raw[0 .. line.len * 2000], "DMY", "+00:00")).len);
    try testing.expectError(error.TooLarge, parse(a, raw, "DMY", "+00:00"));
}
