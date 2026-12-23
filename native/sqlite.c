// Only the SQLite registration and type checks live here. The extension
// links to the host's SQLite API table and never opens a database itself.
#include <stddef.h>
#include <sqlite3ext.h>
SQLITE_EXTENSION_INIT1

extern double loom_cosine(const unsigned char *, const unsigned char *, size_t);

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

int sqlite3_extension_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
    (void)error;
    SQLITE_EXTENSION_INIT2(api);
    return sqlite3_create_function(db, "loom_cosine", 2,
        SQLITE_UTF8 | SQLITE_DETERMINISTIC | SQLITE_DIRECTONLY,
        NULL, score, NULL, NULL);
}
