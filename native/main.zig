const std = @import("std");
const Archive = @import("archive.zig").Archive;
const Api = @import("api.zig").Api;
const server = @import("server.zig");

comptime {
    _ = @import("cosine.zig");
}

extern fn loom_private_path(path: [*:0]const u8, directory: c_int) c_int;

fn token(value: []const u8) ![]const u8 {
    if (value.len < 32 or value.len > 1024) return error.InvalidToken;
    for (value) |c| if (c <= 32 or c >= 127) return error.InvalidToken;
    return value;
}

pub fn main(init: std.process.Init) !void {
    const alloc = init.arena.allocator();
    const env = init.environ_map;
    const owner = try token(env.get("LOOM_TOKEN") orelse return error.MissingOwnerToken);
    const reader = if (env.get("LOOM_READ_TOKEN")) |v| try token(v) else null;
    if (reader) |r| if (std.mem.eql(u8, r, owner)) return error.InvalidToken;
    const port = std.fmt.parseInt(u16, env.get("LOOM_PORT") orelse "8788", 10) catch return error.InvalidPort;
    const workspace = std.mem.eql(u8, env.get("LOOM_WORKSPACE") orelse "0", "1");
    if (workspace and reader == null) return error.MissingReadToken;
    const manager = if (env.get("LOOM_MANAGE_TOKEN")) |v| try token(v) else null;
    if (manager) |m| {
        if (!workspace or std.mem.eql(u8, m, owner) or std.mem.eql(u8, m, reader.?)) return error.InvalidToken;
    }
    const path = try alloc.dupeSentinel(u8, env.get("LOOM_DB") orelse return error.MissingDatabasePath, 0);
    if (!std.Io.Dir.path.isAbsolute(path)) return error.InvalidPath;
    const dir = std.Io.Dir.path.dirname(path) orelse return error.InvalidPath;
    if (loom_private_path((try alloc.dupeSentinel(u8, dir, 0)).ptr, 1) == 0) return error.PrivateDirectoryRequired;
    for ([_][]const u8{ "", "-shm", "-wal", "-journal" }) |suffix| {
        const file = try alloc.printSentinel("{s}{s}", .{ path, suffix }, 0);
        if (loom_private_path(file.ptr, 0) == 0) return error.UnsafeDatabasePath;
    }
    _ = std.c.umask(0o077);
    var db = try Archive.open(path);
    defer db.close();
    const api = Api{ .db = &db };
    try server.serve(init.io, port, owner, reader, manager, workspace, &api);
}

test {
    _ = @import("server.zig");
    _ = @import("records.zig");
    _ = @import("whatsapp.zig");
    _ = @import("archive.zig");
}
