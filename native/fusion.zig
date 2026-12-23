const std = @import("std");

const per_channel = 50;
const max_id = (1 << 53) - 1; // Passage IDs round-trip through JavaScript numbers.

const Candidate = struct {
    id: i64,
    score: f64,
    order: usize,
    discounted: bool,
    seen: [2]bool,

    fn precedes(_: void, a: Candidate, b: Candidate) bool {
        if (a.score != b.score) return a.score > b.score;
        return a.order < b.order;
    }
};

// sqlite3_aggregate_context provides zero-initialized storage per group.
// Unique ranks bound the number of candidates even without cross-list overlap.
const Fusion = struct {
    used: [2][per_channel]bool,
    candidates: [2 * per_channel]Candidate,
    count: usize,

    fn add(self: *Fusion, id: i64, channel: usize, rank: usize, discounted: bool) bool {
        @setFloatMode(.strict);
        if (self.used[channel][rank]) return false;
        const weight: f64 = if (discounted) 0.25 else 1;
        const score = weight / @as(f64, @floatFromInt(10 + rank));
        // Reproduce lexical-then-semantic Map insertion order even when SQLite
        // delivers rows in the opposite order.
        const order = channel * per_channel + rank;
        for (self.candidates[0..self.count]) |*c| {
            if (c.id != id) continue;
            if (c.seen[channel] or c.discounted != discounted) return false;
            self.used[channel][rank] = true;
            c.seen[channel] = true;
            c.score += score;
            c.order = @min(c.order, order);
            return true;
        }
        self.used[channel][rank] = true;
        self.candidates[self.count] = .{
            .id = id,
            .score = score,
            .order = order,
            .discounted = discounted,
            .seen = .{ channel == 0, channel == 1 },
        };
        self.count += 1;
        return true;
    }
};

export fn loom_fusion_size() c_int {
    return @sizeOf(Fusion);
}

export fn loom_fusion_step(state: *Fusion, id: i64, channel: i64, rank: i64, discount: i64) c_int {
    if (id <= 0 or id > max_id or channel < 0 or channel > 1 or
        rank < 0 or rank >= per_channel or discount < 0 or discount > 1) return 0;
    return @intFromBool(state.add(id, @intCast(channel), @intCast(rank), discount == 1));
}

export fn loom_fusion_result(state: ?*Fusion, buffer: [*]u8, capacity: usize) c_int {
    var out = std.Io.Writer.fixed(buffer[0..capacity]);
    out.writeByte('[') catch return -1;
    if (state) |s| {
        const candidates = s.candidates[0..s.count];
        std.mem.sort(Candidate, candidates, {}, Candidate.precedes);
        for (candidates, 0..) |c, i| {
            if (i > 0) out.writeByte(',') catch return -1;
            out.print("{d}", .{c.id}) catch return -1;
        }
    }
    out.writeByte(']') catch return -1;
    return @intCast(out.buffered().len);
}

test "combine repeated IDs, break ties by lexical order and discount chat" {
    var s = std.mem.zeroes(Fusion);
    try std.testing.expect(s.add(9, 1, 0, false));
    try std.testing.expect(s.add(3, 1, 1, false));
    try std.testing.expect(s.add(6, 1, 2, false));
    try std.testing.expect(s.add(5, 0, 3, true));
    try std.testing.expect(s.add(4, 0, 2, false));
    try std.testing.expect(s.add(9, 0, 1, false));
    try std.testing.expect(s.add(3, 0, 0, false));
    var result: [32]u8 = undefined;
    const length = loom_fusion_result(&s, &result, result.len);
    try std.testing.expectEqualStrings("[3,9,4,6,5]", result[0..@intCast(length)]);
}

test "refuse invalid ranks, IDs, channels and discounts" {
    var s = std.mem.zeroes(Fusion);
    try std.testing.expect(loom_fusion_step(&s, 1, 0, 0, 0) == 1);
    try std.testing.expect(loom_fusion_step(&s, 2, 0, 0, 0) == 0);
    try std.testing.expect(loom_fusion_step(&s, 1, 0, 1, 0) == 0);
    try std.testing.expect(loom_fusion_step(&s, 1, 1, 1, 1) == 0);
    try std.testing.expect(loom_fusion_step(&s, 0, 0, 1, 0) == 0);
    try std.testing.expect(loom_fusion_step(&s, max_id + 1, 0, 1, 0) == 0);
    try std.testing.expect(loom_fusion_step(&s, 2, -1, 1, 0) == 0);
    try std.testing.expect(loom_fusion_step(&s, 2, 1, 50, 0) == 0);
    try std.testing.expect(loom_fusion_step(&s, 2, 1, 0, 2) == 0);
    try std.testing.expectEqual(@as(usize, 1), s.count);
}

test "empty and full groups respect output capacity" {
    var result: [2048]u8 = undefined;
    try std.testing.expect(loom_fusion_result(null, &result, result.len) == 2);
    try std.testing.expectEqualStrings("[]", result[0..2]);
    var s = std.mem.zeroes(Fusion);
    for (0..2 * per_channel) |i| {
        try std.testing.expect(s.add(max_id - @as(i64, @intCast(i)), i / per_channel, i % per_channel, false));
    }
    try std.testing.expect(loom_fusion_result(&s, &result, result.len) == 1701);
    try std.testing.expect(loom_fusion_result(&s, &result, 1700) == -1);
}
