// Read-only APFS generation evidence. A diagnostic, not a hash authority.
#include <sys/attr.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static int probe(int fd) {
    struct stat info;
    struct statfs volume;
    if (fstat(fd, &info) != 0 || !S_ISREG(info.st_mode) ||
        fstatfs(fd, &volume) != 0 || strcmp(volume.f_fstypename, "apfs") != 0)
        return 0;
    struct attrlist request = {0};
    request.bitmapcount = ATTR_BIT_MAP_COUNT;
    request.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_GEN_COUNT;
    struct {
        uint32_t length;
        attribute_set_t returned;
        uint32_t generation;
    } result = {0};
    if (fgetattrlist(fd, &request, &result, sizeof(result), FSOPT_ATTR_CMN_EXTENDED) != 0 ||
        result.length != sizeof(result) ||
        !(result.returned.commonattr & ATTR_CMN_GEN_COUNT) ||
        result.generation == 0)
        return 0;
    printf("{\"status\":\"observed\",\"evidence\":{\"device\":\"%" PRIuMAX
           "\",\"inode\":\"%" PRIuMAX "\",\"bytes\":\"%" PRIdMAX
           "\",\"birthSeconds\":\"%" PRIdMAX "\",\"birthNanoseconds\":\"%ld"
           "\",\"generation\":%" PRIu32 "}}\n",
           (uintmax_t)info.st_dev, (uintmax_t)info.st_ino, (intmax_t)info.st_size,
           (intmax_t)info.st_birthtimespec.tv_sec, info.st_birthtimespec.tv_nsec, result.generation);
    return 1;
}

int main(int argc, char **argv) {
    if (argc != 2 || argv[1][0] != '/') return 2;
    int fd = open(argv[1], O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    int observed = fd >= 0 && probe(fd);
    if (fd >= 0) close(fd);
    if (!observed) puts("{\"status\":\"unavailable\"}");
    return 0;
}
