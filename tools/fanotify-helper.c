/*
 * DumpBox fanotify helper (host-gated build).
 *
 * Compile on the target host (requires kernel >= 5.1 with FAN_REPORT_FID,
 * >= 5.17 for FAN_RENAME, and CAP_SYS_ADMIN or fanotify permission granted):
 *
 *   cc -O2 -Wall -o fanotify-helper tools/fanotify-helper.c
 *
 * Usage: fanotify-helper <mountpoint-or-dir>
 * It registers an FAN_MARK_MOUNT mark (read-only, no permission events) and
 * prints one JSON object per line:
 *
 *   {"kind":"event","mask":["CREATE","MOVED_TO"],"pid":<pid>}
 *   {"kind":"overflow"}
 *
 * DumpBox's Node listener owns lifecycle, restart policy and reconciliation
 * integration; this helper intentionally stays minimal and intentionally does
 * not need to decode opaque file handles (DumpBox only needs to know that
 * something under the storage root changed, then triggers a reconciliation
 * scan).
 */

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#if defined(__has_include)
# if __has_include(<sys/fanotify.h>)
#  include <sys/fanotify.h>
# else
#  include <linux/fanotify.h>
# endif
#else
# include <linux/fanotify.h>
#endif

#ifndef FAN_REPORT_FID
#define FAN_REPORT_FID 0x00000200
#endif
#ifndef FAN_RENAME
#define FAN_RENAME 0x00001000
#endif

static const char *mask_name(unsigned long long mask) {
  switch (mask & (FAN_CREATE | FAN_ATTRIB | FAN_MOVED_FROM | FAN_MOVED_TO |
                  FAN_DELETE | FAN_DELETE_SELF | FAN_MOVE_SELF |
                  FAN_CLOSE_WRITE | FAN_OPEN | FAN_ACCESS | FAN_MODIFY |
                  FAN_RENAME)) {
    case FAN_CREATE: return "CREATE";
    case FAN_ATTRIB: return "ATTRIB";
    case FAN_MOVED_FROM: return "MOVED_FROM";
    case FAN_MOVED_TO: return "MOVED_TO";
    case FAN_RENAME: return "RENAME";
    case FAN_DELETE: return "DELETE";
    case FAN_DELETE_SELF: return "DELETE_SELF";
    case FAN_MOVE_SELF: return "MOVE_SELF";
    case FAN_CLOSE_WRITE: return "CLOSE_WRITE";
    case FAN_OPEN: return "OPEN";
    case FAN_ACCESS: return "ACCESS";
    case FAN_MODIFY: return "MODIFY";
    default: return "OTHER";
  }
}

int main(int argc, char **argv) {
  if (argc < 2) {
    fprintf(stderr, "usage: fanotify-helper <dir>\n");
    return 2;
  }
  const char *target = argv[1];

  int fd = fanotify_init(FAN_CLASS_NOTIF | FAN_REPORT_FID | FAN_NONBLOCK,
                         O_RDONLY | O_CLOEXEC | O_LARGEFILE);
  if (fd < 0) {
    fprintf(stderr, "fanotify_init: %s\n", strerror(errno));
    return 1;
  }

  unsigned long long mark_mask = FAN_CREATE | FAN_ATTRIB | FAN_MOVED_FROM |
    FAN_MOVED_TO | FAN_DELETE | FAN_DELETE_SELF | FAN_MOVE_SELF |
    FAN_CLOSE_WRITE | FAN_MODIFY;
#ifdef FAN_RENAME
  mark_mask |= FAN_RENAME;
#endif

  if (fanotify_mark(fd, FAN_MARK_ADD | FAN_MARK_MOUNT, mark_mask,
                    AT_FDCWD, target) != 0) {
    fprintf(stderr, "fanotify_mark: %s\n", strerror(errno));
    close(fd);
    return 1;
  }

  char buf[4096];
  for (;;) {
    ssize_t len = read(fd, buf, sizeof(buf));
    if (len < 0) {
      if (errno == EINTR || errno == EAGAIN) continue;
      fprintf(stderr, "read: %s\n", strerror(errno));
      close(fd);
      return 1;
    }
    for (struct fanotify_event_metadata *meta = (struct fanotify_event_metadata *)buf;
         (char *)meta - buf < len;
         meta = (struct fanotify_event_metadata *)((char *)meta + meta->event_len)) {
      if (meta->mask & FAN_Q_OVERFLOW) {
        printf("{\"kind\":\"overflow\"}\n");
        fflush(stdout);
        continue;
      }
      printf("{\"kind\":\"event\",\"mask\":[\"%s\"],\"pid\":%d}\n",
             mask_name(meta->mask), (int)meta->pid);
      fflush(stdout);
    }
  }
}
