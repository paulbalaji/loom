#include <errno.h>
#include <sys/stat.h>
#include <unistd.h>

// File ownership isn't exposed by Zig's portable File.Stat.
int loom_private_path(const char *path, int directory) {
    struct stat st;
    if (lstat(path, &st) != 0) return !directory && errno == ENOENT;
    if (st.st_uid != geteuid() || (st.st_mode & 0077)) return 0;
    if (directory) return S_ISDIR(st.st_mode);
    return S_ISREG(st.st_mode) && st.st_nlink == 1;
}
