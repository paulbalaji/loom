const std = @import("std");
const Io = std.Io;
const Api = @import("api.zig").Api;
const http = std.http;
const Request = http.Server.Request;
const max_body = 1024 * 1024;

fn matches(token: []const u8, expected: []const u8) bool {
    return token.len == expected.len and std.crypto.timing_safe.compare(u8, token, expected, .little) == .eq;
}

fn authorized(request: *const Request, owner: []const u8, read_token: ?[]const u8, workspace: bool) bool {
    var browser = false;
    var headers = request.iterateHeaders();
    var bearer: ?[]const u8 = null;
    while (headers.next()) |header| {
        if (std.ascii.eqlIgnoreCase(header.name, "origin") or std.ascii.eqlIgnoreCase(header.name, "x-loom-workspace")) browser = true;
        if (!std.ascii.eqlIgnoreCase(header.name, "authorization")) continue;
        const prefix = "Bearer ";
        if (bearer != null or !std.mem.startsWith(u8, header.value, prefix)) return false;
        bearer = header.value[prefix.len..];
    }
    const token = bearer orelse return false;
    if (browser and !workspace) return false;
    if (!browser and matches(token, owner)) return true;
    return request.head.method == .POST and std.mem.eql(u8, request.head.target, "/search") and
        matches(token, read_token orelse return false);
}

fn respond(request: *Request, status: http.Status, body: []const u8) !void {
    // Rejections before reading the body must not send a 100 Continue.
    request.head.expect = null;
    try request.respond(body, .{
        .status = status,
        .keep_alive = false,
        .extra_headers = &.{
            .{ .name = "content-type", .value = "application/json" },
            .{ .name = "cache-control", .value = "no-store" },
        },
    });
}

fn reject(request: *Request, status: http.Status) !void {
    var buf: [96]u8 = undefined;
    const message = try std.fmt.bufPrint(&buf, "{{\"error\":\"{s}\"}}", .{status.phrase().?});
    return respond(request, status, message);
}

fn localRequest(request: *const Request, origin: []const u8) bool {
    var headers = request.iterateHeaders();
    var host = false;
    while (headers.next()) |header| {
        if (std.ascii.eqlIgnoreCase(header.name, "host")) {
            if (host or !std.mem.eql(u8, header.value, origin["http://".len..])) return false;
            host = true;
        }
        if (std.ascii.eqlIgnoreCase(header.name, "origin") and !std.mem.eql(u8, header.value, origin)) return false;
    }
    return host;
}

fn asset(request: *Request, comptime file: []const u8, mime: []const u8) !void {
    try request.respond(@embedFile(file), .{
        .keep_alive = false,
        .extra_headers = &.{
            .{ .name = "content-type", .value = mime },
            .{ .name = "cache-control", .value = "no-store" },
            .{ .name = "referrer-policy", .value = "same-origin" },
            .{ .name = "x-content-type-options", .value = "nosniff" },
            .{ .name = "content-security-policy", .value = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" },
        },
    });
}

const Service = struct {
    owner: []const u8,
    reader: ?[]const u8,
    workspace: bool,
    origin: []const u8,
    api: *const Api,
    slots: Io.Semaphore = .{ .permits = 8 },
    database: Io.Mutex = .init,

    fn handle(self: *Service, io: Io, stream: Io.net.Stream) Io.Cancelable!void {
        defer self.slots.post(io);
        defer stream.close(io);
        var deadline = io.concurrent(expire, .{ io, stream }) catch return;
        defer deadline.cancel(io);
        connection(io, stream, self) catch return;
    }
};

fn connection(io: Io, stream: Io.net.Stream, service: *Service) !void {
    var input: [16 * 1024]u8 = undefined;
    var output: [4096]u8 = undefined;
    var reader = stream.reader(io, &input);
    var writer = stream.writer(io, &output);
    var server = http.Server.init(&reader.interface, &writer.interface);
    var request = server.receiveHead() catch |err| switch (err) {
        error.HttpHeadersInvalid, error.HttpHeadersOversize => {
            // A malformed head has no Request to respond through.
            try writer.interface.writeAll("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n" ++
                "Cache-Control: no-store\r\nContent-Type: application/json\r\n\r\n" ++
                "{\"error\":\"Bad Request\"}");
            return writer.interface.flush();
        },
        else => return,
    };
    if (!localRequest(&request, service.origin)) return reject(&request, .bad_request);
    if (service.workspace and request.head.method == .GET) {
        const target = request.head.target;
        if (std.mem.eql(u8, target, "/")) return asset(&request, "workspace.html", "text/html; charset=utf-8");
        if (std.mem.eql(u8, target, "/workspace.css")) return asset(&request, "workspace.css", "text/css");
        if (std.mem.eql(u8, target, "/workspace.js")) return asset(&request, "workspace.js", "text/javascript");
    }
    if (!authorized(&request, service.owner, service.reader, service.workspace)) return reject(&request, .unauthorized);
    const method = request.head.method;
    if (method != .POST and method != .GET) return reject(&request, .method_not_allowed);
    if (request.head.transfer_compression != .identity) return reject(&request, .unsupported_media_type);
    const chunked = request.head.transfer_encoding == .chunked;
    const length = request.head.content_length;
    if (chunked and length != null) return reject(&request, .bad_request);
    // Provider pages may include both original bytes and decoded text.
    const supplied = request.head.target;
    const limit: usize = if (std.mem.eql(u8, supplied, "/sync/page") or std.mem.eql(u8, supplied, "/sync/retry")) 4 * max_body else max_body;
    if ((length orelse 0) > limit) return reject(&request, .payload_too_large);
    if (method == .GET and (chunked or (length orelse 0) != 0)) return reject(&request, .bad_request);

    var arena = std.heap.ArenaAllocator.init(std.heap.page_allocator);
    defer arena.deinit();
    const allocator = arena.allocator();
    // Reading a body invalidates strings in the parsed request head.
    const path = try allocator.dupe(u8, request.head.target);
    var body: []const u8 = "";
    if (method == .POST) {
        const content_type = request.head.content_type orelse return reject(&request, .unsupported_media_type);
        var parts = std.mem.splitScalar(u8, content_type, ';');
        if (!std.ascii.eqlIgnoreCase(std.mem.trim(u8, parts.first(), " \t"), "application/json"))
            return reject(&request, .unsupported_media_type);
        if (parts.next()) |charset| {
            if (!std.ascii.eqlIgnoreCase(std.mem.trim(u8, charset, " \t"), "charset=utf-8") or parts.next() != null)
                return reject(&request, .unsupported_media_type);
        }
        const payload = request.readerExpectContinue(&.{}) catch return reject(&request, .expectation_failed);
        body = payload.allocRemaining(allocator, .limited(limit)) catch |err| switch (err) {
            error.StreamTooLong => return reject(&request, .payload_too_large),
            error.ReadFailed => return reject(&request, .bad_request),
            error.OutOfMemory => return reject(&request, .internal_server_error),
        };
        if (length) |expected| if (body.len != expected) return reject(&request, .bad_request);
    }
    // Browsers preconnect before sending requests. Bound socket concurrency,
    // but serialize transactions on the single archive connection.
    const result: anyerror![]const u8 = result: {
        try service.database.lock(io);
        defer service.database.unlock(io);
        break :result service.api.handle(allocator, method, path, body);
    };
    const json = result catch |err| return reject(&request, switch (err) {
        error.InvalidInput => .bad_request,
        error.NotFound => .not_found,
        error.Conflict => .conflict,
        error.TooLarge => .payload_too_large,
        else => .internal_server_error,
    });
    return respond(&request, .ok, json);
}

fn expire(io: Io, stream: Io.net.Stream) void {
    io.sleep(.fromSeconds(3), .awake) catch return;
    stream.shutdown(io, .both) catch {};
}

pub fn serve(io: Io, port: u16, owner: []const u8, read_token: ?[]const u8, workspace: bool, context: *const Api) !void {
    if (owner.len < 32) return error.InvalidToken;
    if (read_token) |token| if (token.len < 32 or matches(token, owner)) return error.InvalidToken;
    const address: Io.net.IpAddress = .{ .ip4 = .loopback(port) };
    var listener = try address.listen(io, .{});
    defer listener.deinit(io);
    var buf: [64]u8 = undefined;
    const origin = try std.fmt.bufPrint(&buf, "http://127.0.0.1:{d}", .{listener.socket.address.getPort()});
    var service = Service{ .owner = owner, .reader = read_token, .workspace = workspace, .origin = origin, .api = context };
    var requests: Io.Group = .init;
    defer requests.cancel(io);
    std.debug.print("Listening on {s}\n", .{origin});
    while (true) {
        const stream = listener.accept(io) catch |err| switch (err) {
            error.ConnectionAborted => continue,
            else => return err,
        };
        errdefer stream.close(io);
        try service.slots.wait(io);
        try requests.concurrent(io, Service.handle, .{ &service, io, stream });
    }
}
