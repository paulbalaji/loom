const std = @import("std");
comptime {
    _ = @import("fusion.zig");
}

const width = @sizeOf(f64);
const max_bytes = 8192 * width;

/// The SQLite shim supplies two blobs of the same byte length. Neither pointer
/// is guaranteed to be aligned for a floating-point load.
export fn loom_cosine(a: [*]const u8, b: [*]const u8, size: usize) f64 {
    // Match src/cosine.ts, including its accumulation order and rounding at 0.5.
    @setFloatMode(.strict);
    if (size == 0 or size > max_bytes or size % width != 0) return 0;

    var dot: f64 = 0;
    var left: f64 = 0;
    var right: f64 = 0;
    var offset: usize = 0;
    while (offset < size) : (offset += width) {
        const x: f64 = @bitCast(std.mem.readInt(u64, a[offset..][0..width], .little));
        const y: f64 = @bitCast(std.mem.readInt(u64, b[offset..][0..width], .little));
        dot += x * y;
        left += x * x;
        right += y * y;
    }
    // Every nonfinite component propagates to its squared norm.
    const norm = @sqrt(left * right);
    if (norm == 0 or !std.math.isFinite(norm)) return 0;
    const score = dot / norm;
    return if (score == 0 or !std.math.isFinite(score)) 0 else score;
}

fn encode(bytes: []u8, values: []const f64) void {
    for (values, 0..) |x, i| {
        std.mem.writeInt(u64, bytes[i * width ..][0..width], @bitCast(x), .little);
    }
}

test "unaligned little-endian blobs, signs, scale and zero norm" {
    var a: [17]u8 align(8) = undefined;
    var b: [19]u8 align(8) = undefined;
    const x = a[1..];
    const y = b[3..];
    encode(x, &.{ 3, 4 });
    encode(y, &.{ 1, 0 });
    try std.testing.expectEqual(@as(f64, 0.6), loom_cosine(x, y, x.len));
    encode(y, &.{ -6, -8 });
    try std.testing.expectEqual(@as(f64, -1), loom_cosine(x, y, x.len));
    encode(y, &.{ 0, 0 });
    try std.testing.expectEqual(@as(f64, 0), loom_cosine(x, y, x.len));
}

test "threshold, near ties and separately rounded products" {
    var a: [32]u8 = undefined;
    var b: [32]u8 = undefined;
    encode(&a, &.{ 1, 0, 0, 0 });
    encode(&b, &.{ 1, 1, 1, 1 });
    try std.testing.expectEqual(@as(f64, 0.5), loom_cosine(&a, &b, a.len));
    encode(&b, &.{ 1 - 0x1p-52, 1, 1, 1 });
    try std.testing.expect(loom_cosine(&a, &b, a.len) < 0.5);
    encode(&b, &.{ 1 + 0x1p-52, 1, 1, 1 });
    try std.testing.expect(loom_cosine(&a, &b, a.len) > 0.5);
    encode(&a, &.{ -1, 1 + 0x1p-27 });
    encode(&b, &.{ 1, 1 - 0x1p-27 });
    try std.testing.expectEqual(@as(f64, 0), loom_cosine(&a, &b, 2 * width));
}

test "invalid lengths and nonfinite values score zero" {
    var a: [width]u8 = undefined;
    var b: [width]u8 = undefined;
    encode(&a, &.{1});
    try std.testing.expectEqual(@as(f64, 1), loom_cosine(&a, &a, width));
    for ([_]usize{ 0, width - 1, width + 1, max_bytes + width }) |size| {
        try std.testing.expectEqual(@as(f64, 0), loom_cosine(&a, &a, size));
    }
    for ([_]f64{ std.math.inf(f64), -std.math.inf(f64), std.math.nan(f64), std.math.floatMax(f64) }) |x| {
        encode(&b, &.{x});
        try std.testing.expectEqual(@as(f64, 0), loom_cosine(&a, &b, width));
        try std.testing.expectEqual(@as(f64, 0), loom_cosine(&b, &a, width));
    }
    // The individual norms are positive but their product underflows.
    encode(&a, &.{1e-100});
    try std.testing.expectEqual(@as(f64, 0), loom_cosine(&a, &a, width));
}

test "8192 dimensions include the final coordinate" {
    var a: [max_bytes]u8 = @splat(0);
    encode(a[max_bytes - width ..], &.{2});
    try std.testing.expectEqual(@as(f64, 1), loom_cosine(&a, &a, a.len));
}
