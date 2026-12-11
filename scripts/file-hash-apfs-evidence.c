// Read-only APFS generation evidence. A diagnostic, not a hash authority.
#include <sys/attr.h>
#include <sys/mount.h>
#include <sys/mman.h>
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

#ifdef TOTALITY_APFS_QUALIFICATION_TEST
// This mode is compiled only for the regression's disposable fixture.
// Ordinary probe builds remain strictly read-only.
static int probe_writable_fixture(const char *path) {
    int fd = open(path, O_RDWR | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0) return 2;
    struct stat info;
    if (fstat(fd, &info) != 0 || !S_ISREG(info.st_mode) || info.st_size != 8) {
        close(fd);
        return 2;
    }
    unsigned char initial[8];
    if (pread(fd, initial, sizeof(initial), 0) != (ssize_t)sizeof(initial) ||
        memcmp(initial, "abcdefgh", sizeof(initial)) != 0) {
        close(fd);
        return 2;
    }
    void *address = mmap(NULL, 8, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (address == MAP_FAILED) {
        close(fd);
        return 2;
    }
    if (!probe(fd)) puts("{\"status\":\"unavailable\"}");
    memcpy(address, "abcdXXXX", 8);
    if (!probe(fd)) puts("{\"status\":\"unavailable\"}");
    int synced = msync(address, 8, MS_SYNC);
    int unmapped = munmap(address, 8);
    if (!probe(fd)) puts("{\"status\":\"unavailable\"}");
    close(fd);
    return synced == 0 && unmapped == 0 ? 0 : 2;
}
#endif

int main(int argc, char **argv) {
#ifdef TOTALITY_APFS_QUALIFICATION_TEST
    if (argc == 3 && strcmp(argv[1], "--test-writable-map") == 0 && argv[2][0] == '/')
        return probe_writable_fixture(argv[2]);
#endif
    // The parent passes its exact open file as descriptor 3. No second
    // pathname lookup can substitute a different file in this mode.
    int inherited = argc == 2 && strcmp(argv[1], "--inherited-fd") == 0;
    int mapped = argc == 3 && strcmp(argv[1], "--mapped-readonly") == 0;
    if (!inherited && ((!mapped && argc != 2) || argv[mapped ? 2 : 1][0] != '/')) return 2;
    int fd = inherited ? 3 : open(argv[mapped ? 2 : 1], O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    int observed = 0;
    if (fd >= 0 && mapped) {
        struct stat info;
        if (fstat(fd, &info) == 0 && S_ISREG(info.st_mode) && info.st_size > 0) {
            void *address = mmap(NULL, 1, PROT_READ, MAP_SHARED, fd, 0);
            if (address != MAP_FAILED) {
                volatile unsigned char value = *(const unsigned char *)address;
                (void)value;
                observed = probe(fd);
                munmap(address, 1);
            }
        }
    } else if (fd >= 0) {
        observed = probe(fd);
    }
    if (fd >= 0) close(fd);
    if (!observed) puts("{\"status\":\"unavailable\"}");
    return 0;
}
