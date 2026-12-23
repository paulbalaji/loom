// Only the SQLite registration and type checks live here. The extension
// links to the host's SQLite API table and never opens a database itself.
#include <stddef.h>
#include <sqlite3ext.h>
SQLITE_EXTENSION_INIT1

extern double loom_cosine(const unsigned char *, const unsigned char *, size_t);
extern int loom_fusion_size(void);
extern int loom_fusion_step(void *, sqlite3_int64, sqlite3_int64, sqlite3_int64, sqlite3_int64);
extern int loom_fusion_result(void *, unsigned char *, size_t);

static void score(sqlite3_context *ctx, int argc, sqlite3_value **args) {
    (void)argc;
    if (sqlite3_value_type(args[0]) != SQLITE_BLOB ||
        sqlite3_value_type(args[1]) != SQLITE_BLOB) {
        sqlite3_result_null(ctx);
        return;
    }
    int bytes = sqlite3_value_bytes(args[0]);
    if (bytes <= 0 || bytes > 8192 * 8 || bytes % 8 ||
        bytes != sqlite3_value_bytes(args[1])) {
        sqlite3_result_null(ctx);
        return;
    }
    const unsigned char *a = sqlite3_value_blob(args[0]);
    const unsigned char *b = sqlite3_value_blob(args[1]);
    if (!a || !b) {
        sqlite3_result_error_nomem(ctx);
        return;
    }
    sqlite3_result_double(ctx, loom_cosine(a, b, (size_t)bytes));
}

static void fuse_step(sqlite3_context *ctx, int argc, sqlite3_value **args) {
    for (int i = 0; i < argc; i++) {
        if (sqlite3_value_type(args[i]) != SQLITE_INTEGER) {
            sqlite3_result_error(ctx, "loom_fuse requires integer arguments", -1);
            return;
        }
    }
    void *state = sqlite3_aggregate_context(ctx, loom_fusion_size());
    if (!state) {
        sqlite3_result_error_nomem(ctx);
        return;
    }
    if (!loom_fusion_step(state, sqlite3_value_int64(args[0]), sqlite3_value_int64(args[1]),
                          sqlite3_value_int64(args[2]), sqlite3_value_int64(args[3])))
        sqlite3_result_error(ctx, "loom_fuse invalid or duplicate candidate", -1);
}

static void fuse_final(sqlite3_context *ctx) {
    unsigned char json[2048]; // At most 100 positive 16-digit IDs plus separators.
    int n = loom_fusion_result(sqlite3_aggregate_context(ctx, 0), json, sizeof json);
    if (n < 0) sqlite3_result_error_toobig(ctx);
    else sqlite3_result_text(ctx, (const char *)json, n, SQLITE_TRANSIENT);
}

int sqlite3_extension_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
    (void)error;
    SQLITE_EXTENSION_INIT2(api);
    int flags = SQLITE_UTF8 | SQLITE_DETERMINISTIC | SQLITE_DIRECTONLY;
    int rc = sqlite3_create_function(db, "loom_cosine", 2, flags, NULL, score, NULL, NULL);
    if (rc != SQLITE_OK) return rc;
    return sqlite3_create_function(db, "loom_fuse", 4, flags, NULL, NULL, fuse_step, fuse_final);
}
