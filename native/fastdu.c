/*
 * fastdu: `du -kx -d <depth> <root>...` for macOS, on getattrlistbulk(2) and a work-stealing thread pool.
 *
 * Read-only. It opens directories, asks for names and sizes, and prints "<kb>\t<path>" lines (children before
 * parents, like du). Same rules as du:
 *   - stays on each root's device: never into a mount point, an automount trigger or a firmlink to elsewhere
 *   - a file with several hard links is counted once per run
 *   - sizes are allocated blocks (sparse, cloned and compressed files count what du counts)
 *   - folders that cannot be read count only themselves and get no line
 *
 * A directory that blocks inside one system call (a macOS privacy prompt nobody answers) is given up on after
 * --stall seconds and another worker takes over, so the scan always ends. Dataless (cloud) files are never
 * downloaded.
 *
 * Exit status: 0 done, 1 a root could not be examined, 2 usage, 3 stopped early (timeout or signal; the lines
 * printed are lower bounds).
 */

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/attr.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/vnode.h>
#include <time.h>
#include <unistd.h>

#define BULK_BUFFER (256 * 1024)
#define BASE_WORKERS 8
#define MAX_WORKERS 64

/* A folder that gets its own output line (depth <= -d). Deeper folders add straight to their nearest one. */
typedef struct node {
  struct node *parent;
  char *path;
  _Atomic uint64_t blocks; /* 512-byte blocks; own files until the final roll-up */
  _Atomic bool unreadable; /* counted, but like du, not given a line */
} node;

typedef struct {
  char *path;
  node *sink; /* the node this folder's files count toward */
  uint32_t depth;
  dev_t dev; /* device of the root it came from */
  bool owns_path;
} item;

typedef struct {
  pthread_mutex_t lock;
  item *items;
  size_t head, tail, cap;
  /* stall watch, guarded by watch */
  pthread_mutex_t watch;
  uint64_t since; /* start of the system call in flight, 0 when none */
  const char *doing;
  bool abandoned;
  int index;
} worker;

typedef struct {
  dev_t dev;
  uint64_t ino;
  uint64_t blocks;
  node *owner;
} link_entry;

typedef struct {
  pthread_mutex_t lock;
  link_entry *slots;
  size_t used, cap;
} link_shard;

typedef struct {
  char *path;
  uint64_t blocks;
} file_line;

typedef struct {
  pthread_mutex_t lock;
  file_line *items;
  size_t len, cap;
} file_list;

#define SHARDS 64

static worker workers[MAX_WORKERS];
static _Atomic int worker_count;
static _Atomic long pending; /* folders queued or being read */
static _Atomic int active;   /* workers inside process() */
static _Atomic bool stopping;
static volatile sig_atomic_t interrupted;

static pthread_mutex_t idle_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t idle_cond = PTHREAD_COND_INITIALIZER;
static _Atomic int sleepers;

static pthread_mutex_t nodes_lock = PTHREAD_MUTEX_INITIALIZER;
static node **nodes; /* creation order: a parent always comes before its children */
static size_t nodes_len, nodes_cap;

static link_shard links[SHARDS];
static file_list listed = {.lock = PTHREAD_MUTEX_INITIALIZER};   /* --children: loose files */
static file_list pitfalls = {.lock = PTHREAD_MUTEX_INITIALIZER}; /* --pitfalls: abandoned git packs */

static uint32_t max_depth = UINT32_MAX;
static bool show_files;
static uint64_t pitfall_min;
static bool want_pitfalls;

static _Atomic uint64_t stat_dirs, stat_files, stat_denied, stat_stalled, stat_errors;

static void die(const char *what) {
  fprintf(stderr, "fastdu: %s\n", what);
  _exit(1);
}

static void *xmalloc(size_t n) {
  void *p = malloc(n ? n : 1);
  if (!p) die("out of memory");
  return p;
}

static void *xrealloc(void *old, size_t n) {
  void *p = realloc(old, n);
  if (!p) die("out of memory");
  return p;
}

static char *xstrdup(const char *s) {
  size_t n = strlen(s) + 1;
  return memcpy(xmalloc(n), s, n);
}

static char *join(const char *dir, const char *name) {
  size_t d = strlen(dir), n = strlen(name);
  if (d > 0 && dir[d - 1] == '/') d--;
  char *out = xmalloc(d + n + 2);
  memcpy(out, dir, d);
  out[d] = '/';
  memcpy(out + d + 1, name, n + 1);
  return out;
}

static uint64_t now_ns(void) { return clock_gettime_nsec_np(CLOCK_UPTIME_RAW); }

static node *new_node(node *parent, char *path) {
  node *n = xmalloc(sizeof *n);
  n->parent = parent;
  n->path = path;
  atomic_init(&n->blocks, 0);
  atomic_init(&n->unreadable, false);
  pthread_mutex_lock(&nodes_lock);
  if (nodes_len == nodes_cap) {
    nodes_cap = nodes_cap ? nodes_cap * 2 : 4096;
    nodes = xrealloc(nodes, nodes_cap * sizeof *nodes);
  }
  nodes[nodes_len++] = n;
  pthread_mutex_unlock(&nodes_lock);
  return n;
}

static void add_file_line(file_list *list, const char *dir, const char *name, uint64_t blocks) {
  char *path = join(dir, name);
  pthread_mutex_lock(&list->lock);
  if (list->len == list->cap) {
    list->cap = list->cap ? list->cap * 2 : 64;
    list->items = xrealloc(list->items, list->cap * sizeof *list->items);
  }
  list->items[list->len++] = (file_line){path, blocks};
  pthread_mutex_unlock(&list->lock);
}

/* --- work queues ------------------------------------------------------- */

static void push(worker *w, item it) {
  atomic_fetch_add(&pending, 1);
  pthread_mutex_lock(&w->lock);
  if (w->tail == w->cap) {
    if (w->head > w->cap / 2) {
      memmove(w->items, w->items + w->head, (w->tail - w->head) * sizeof *w->items);
      w->tail -= w->head;
      w->head = 0;
    } else {
      w->cap = w->cap ? w->cap * 2 : 256;
      w->items = xrealloc(w->items, w->cap * sizeof *w->items);
    }
  }
  w->items[w->tail++] = it;
  pthread_mutex_unlock(&w->lock);
  if (atomic_load(&sleepers) > 0) {
    pthread_mutex_lock(&idle_lock);
    pthread_cond_signal(&idle_cond);
    pthread_mutex_unlock(&idle_lock);
  }
}

/* Own queue from the new end (depth first); other queues from the old end (biggest subtrees). */
static bool take(worker *self, item *out) {
  bool found = false;
  pthread_mutex_lock(&self->lock);
  if (self->tail > self->head) {
    *out = self->items[--self->tail];
    found = true;
  }
  pthread_mutex_unlock(&self->lock);
  if (found) return true;
  int count = atomic_load(&worker_count);
  for (int i = 1; i < count && !found; i++) {
    worker *victim = &workers[(self->index + i) % count];
    pthread_mutex_lock(&victim->lock);
    if (victim->tail > victim->head) {
      *out = victim->items[victim->head++];
      found = true;
    }
    pthread_mutex_unlock(&victim->lock);
  }
  return found;
}

/* --- stall watch ------------------------------------------------------- */

static void enter_call(worker *w, const char *path) {
  pthread_mutex_lock(&w->watch);
  w->since = now_ns();
  w->doing = path;
  pthread_mutex_unlock(&w->watch);
}

/* A worker the monitor gave up on must not touch anything again: its folder is already accounted for. */
static void leave_call(worker *w) {
  int saved = errno;
  pthread_mutex_lock(&w->watch);
  bool abandoned = w->abandoned;
  w->since = 0;
  w->doing = NULL;
  pthread_mutex_unlock(&w->watch);
  if (abandoned) pthread_exit(NULL);
  errno = saved;
}

/* --- hard links -------------------------------------------------------- */

/* Component-wise order, so which folder a shared file counts toward does not depend on thread timing. */
static int path_order(const char *a, const char *b) {
  while (*a && *a == *b) a++, b++;
  int x = *a == '/' ? 1 : (unsigned char)*a + (*a ? 1 : 0);
  int y = *b == '/' ? 1 : (unsigned char)*b + (*b ? 1 : 0);
  return x - y;
}

static uint64_t mix(uint64_t x) {
  x ^= x >> 30;
  x *= 0xbf58476d1ce4e5b9ULL;
  x ^= x >> 27;
  x *= 0x94d049bb133111ebULL;
  return x ^ (x >> 31);
}

static void add_link(dev_t dev, uint64_t ino, uint64_t blocks, node *sink) {
  uint64_t h = mix(ino ^ ((uint64_t)(uint32_t)dev << 40));
  link_shard *s = &links[h % SHARDS];
  pthread_mutex_lock(&s->lock);
  if ((s->used + 1) * 4 >= s->cap * 3) {
    size_t cap = s->cap ? s->cap * 2 : 256;
    link_entry *slots = calloc(cap, sizeof *slots);
    if (!slots) die("out of memory");
    for (size_t i = 0; i < s->cap; i++) {
      if (!s->slots[i].owner) continue;
      uint64_t k = mix(s->slots[i].ino ^ ((uint64_t)(uint32_t)s->slots[i].dev << 40));
      size_t at = (k / SHARDS) & (cap - 1);
      while (slots[at].owner) at = (at + 1) & (cap - 1);
      slots[at] = s->slots[i];
    }
    free(s->slots);
    s->slots = slots;
    s->cap = cap;
  }
  size_t at = (h / SHARDS) & (s->cap - 1);
  while (s->slots[at].owner && (s->slots[at].ino != ino || s->slots[at].dev != dev)) at = (at + 1) & (s->cap - 1);
  link_entry *e = &s->slots[at];
  if (!e->owner) {
    *e = (link_entry){dev, ino, blocks, sink};
    s->used++;
  } else if (e->owner != sink && path_order(sink->path, e->owner->path) < 0) {
    e->owner = sink;
  }
  pthread_mutex_unlock(&s->lock);
}

/* --- reading a folder -------------------------------------------------- */

static bool is_pack_dir(const char *path) {
  size_t n = strlen(path);
  static const char tail[] = "/objects/pack";
  size_t t = sizeof tail - 1;
  return n > t && strcmp(path + n - t, tail) == 0 && strstr(path, ".git") != NULL;
}

typedef struct {
  const item *it;
  uint64_t blocks; /* plain files, added to the sink once per folder */
  uint64_t files;
  bool pack_dir;
} folder;

static void on_file(folder *f, const char *name, uint64_t blocks, uint64_t nlink, dev_t dev, uint64_t ino) {
  f->files++;
  if (nlink > 1)
    add_link(dev, ino, blocks, f->it->sink);
  else
    f->blocks += blocks;
  if (show_files && f->it->depth == 0) add_file_line(&listed, f->it->path, name, blocks);
  if (f->pack_dir && blocks * 512 >= pitfall_min && strncmp(name, "tmp_pack_", 9) == 0)
    add_file_line(&pitfalls, f->it->path, name, blocks);
}

/* A child folder. `cross` means it is on another device or is a mount point: count it, never go in. */
static void on_dir(worker *w, folder *f, int dirfd, const char *name, bool cross) {
  const item *it = f->it;
  uint32_t depth = it->depth + 1;
  uint64_t own = 0;
  if (cross) {
    struct stat st;
    enter_call(w, it->path);
    int failed = fstatat(dirfd, name, &st, AT_SYMLINK_NOFOLLOW);
    leave_call(w);
    if (!failed) own = (uint64_t)st.st_blocks;
    if (depth <= max_depth)
      atomic_fetch_add(&new_node(it->sink, join(it->path, name))->blocks, own);
    else
      f->blocks += own;
    return;
  }
  char *path = join(it->path, name);
  item child = {.path = path, .sink = it->sink, .depth = depth, .dev = it->dev, .owns_path = true};
  if (depth <= max_depth) {
    child.sink = new_node(it->sink, path);
    child.owns_path = false;
  }
  push(w, child);
}

/* Paths past PATH_MAX (deep node_modules) are opened a stretch at a time. */
static int open_dir(const char *path) {
  const int flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK;
  size_t len = strlen(path);
  if (len < PATH_MAX - 1) return open(path, flags);
  char part[PATH_MAX];
  int at = AT_FDCWD;
  size_t from = 0;
  while (from < len) {
    size_t n = len - from;
    if (n >= PATH_MAX - 1) {
      n = PATH_MAX - 2;
      while (n > 0 && path[from + n] != '/') n--;
      if (n == 0) {
        if (at != AT_FDCWD) close(at);
        errno = ENAMETOOLONG;
        return -1;
      }
    }
    memcpy(part, path + from, n);
    part[n] = '\0';
    int next = openat(at, part, flags);
    int saved = errno;
    if (at != AT_FDCWD) close(at);
    if (next < 0) {
      errno = saved;
      return -1;
    }
    at = next;
    from += n;
    while (path[from] == '/') from++;
  }
  return at;
}

/* For filesystems without getattrlistbulk. */
static void read_slowly(worker *w, folder *f, int fd) {
  int copy = dup(fd);
  DIR *dir = copy < 0 ? NULL : fdopendir(copy);
  if (!dir) {
    if (copy >= 0) close(copy);
    atomic_fetch_add(&stat_errors, 1);
    return;
  }
  rewinddir(dir);
  for (;;) {
    enter_call(w, f->it->path);
    struct dirent *e = readdir(dir);
    leave_call(w);
    if (!e || atomic_load(&stopping)) break;
    if (strcmp(e->d_name, ".") == 0 || strcmp(e->d_name, "..") == 0) continue;
    struct stat st;
    enter_call(w, f->it->path);
    int failed = fstatat(fd, e->d_name, &st, AT_SYMLINK_NOFOLLOW);
    leave_call(w);
    if (failed) continue;
    if (S_ISDIR(st.st_mode))
      on_dir(w, f, fd, e->d_name, st.st_dev != f->it->dev);
    else
      on_file(f, e->d_name, (uint64_t)st.st_blocks, st.st_nlink, st.st_dev, st.st_ino);
  }
  closedir(dir);
}

static void read_bulk(worker *w, folder *f, int fd, char *buffer) {
  struct attrlist want = {
      .bitmapcount = ATTR_BIT_MAP_COUNT,
      .commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_NAME | ATTR_CMN_ERROR | ATTR_CMN_DEVID | ATTR_CMN_OBJTYPE |
                    ATTR_CMN_FILEID,
      .dirattr = ATTR_DIR_MOUNTSTATUS,
      .fileattr = ATTR_FILE_LINKCOUNT | ATTR_FILE_ALLOCSIZE,
  };
  bool first = true;
  while (!atomic_load(&stopping)) {
    enter_call(w, f->it->path);
    int count = getattrlistbulk(fd, &want, buffer, BULK_BUFFER, 0);
    leave_call(w);
    if (count == 0) return;
    if (count < 0) {
      if (errno == EINTR) continue;
      if (first && (errno == ENOTSUP || errno == EINVAL)) {
        read_slowly(w, f, fd);
        return;
      }
      atomic_fetch_add(errno == EPERM || errno == EACCES ? &stat_denied : &stat_errors, 1);
      return;
    }
    first = false;
    char *entry = buffer;
    for (int i = 0; i < count; i++) {
      uint32_t length;
      memcpy(&length, entry, sizeof length);
      const char *p = entry + sizeof length;
      entry += length;

      attribute_set_t got;
      memcpy(&got, p, sizeof got);
      p += sizeof got;

      uint32_t error = 0;
      const char *name = NULL;
      dev_t dev = f->it->dev;
      fsobj_type_t type = VNON;
      uint64_t ino = 0;
      uint32_t mount = 0, nlink = 1;
      off_t alloc = 0;
      bool have_alloc = false;

      if (got.commonattr & ATTR_CMN_ERROR) {
        memcpy(&error, p, sizeof error);
        p += sizeof error;
      }
      if (got.commonattr & ATTR_CMN_NAME) {
        attrreference_t ref;
        memcpy(&ref, p, sizeof ref);
        name = p + ref.attr_dataoffset;
        p += sizeof ref;
      }
      if (got.commonattr & ATTR_CMN_DEVID) {
        memcpy(&dev, p, sizeof dev);
        p += sizeof dev;
      }
      if (got.commonattr & ATTR_CMN_OBJTYPE) {
        memcpy(&type, p, sizeof type);
        p += sizeof type;
      }
      if (got.commonattr & ATTR_CMN_FILEID) {
        memcpy(&ino, p, sizeof ino);
        p += sizeof ino;
      }
      if (got.dirattr & ATTR_DIR_MOUNTSTATUS) {
        memcpy(&mount, p, sizeof mount);
        p += sizeof mount;
      }
      if (got.fileattr & ATTR_FILE_LINKCOUNT) {
        memcpy(&nlink, p, sizeof nlink);
        p += sizeof nlink;
      }
      if (got.fileattr & ATTR_FILE_ALLOCSIZE) {
        memcpy(&alloc, p, sizeof alloc);
        p += sizeof alloc;
        have_alloc = true;
      }
      if (!name) {
        atomic_fetch_add(&stat_errors, 1);
        continue;
      }

      if (error || type == VNON || (type != VDIR && !have_alloc)) {
        /* The bulk call could not describe this entry: ask for it alone. */
        struct stat st;
        enter_call(w, f->it->path);
        int failed = fstatat(fd, name, &st, AT_SYMLINK_NOFOLLOW);
        leave_call(w);
        if (failed) {
          atomic_fetch_add(errno == EPERM || errno == EACCES ? &stat_denied : &stat_errors, 1);
          continue;
        }
        if (S_ISDIR(st.st_mode))
          on_dir(w, f, fd, name, st.st_dev != f->it->dev);
        else
          on_file(f, name, (uint64_t)st.st_blocks, st.st_nlink, st.st_dev, st.st_ino);
        continue;
      }

      if (type == VDIR)
        on_dir(w, f, fd, name, dev != f->it->dev || (mount & (DIR_MNTSTATUS_MNTPOINT | DIR_MNTSTATUS_TRIGGER)));
      else
        on_file(f, name, ((uint64_t)alloc + 511) / 512, nlink, dev, ino);
    }
  }
}

static void process(worker *w, const item *it, char *buffer) {
  folder f = {.it = it, .pack_dir = want_pitfalls && is_pack_dir(it->path)};
  enter_call(w, it->path);
  int fd = open_dir(it->path);
  leave_call(w);
  if (fd < 0) {
    /* du still counts a folder it cannot open. */
    int why = errno;
    struct stat st;
    enter_call(w, it->path);
    int failed = lstat(it->path, &st);
    leave_call(w);
    if (!failed) f.blocks += (uint64_t)st.st_blocks;
    if (!it->owns_path) atomic_store(&it->sink->unreadable, true);
    atomic_fetch_add(why == EPERM || why == EACCES ? &stat_denied : &stat_errors, 1);
  } else {
    struct stat st;
    enter_call(w, it->path);
    int failed = fstat(fd, &st);
    leave_call(w);
    if (failed) {
      atomic_fetch_add(&stat_errors, 1);
    } else {
      f.blocks += (uint64_t)st.st_blocks;
      /* The last word on devices: a mount point or firmlink opens onto its target. */
      if (st.st_dev == it->dev) read_bulk(w, &f, fd, buffer);
    }
    close(fd);
    atomic_fetch_add(&stat_dirs, 1);
  }
  atomic_fetch_add(&stat_files, f.files);
  atomic_fetch_add(&it->sink->blocks, f.blocks);
}

static void *run_worker(void *arg) {
  worker *w = arg;
  char *buffer = xmalloc(BULK_BUFFER);
  while (!atomic_load(&stopping)) {
    item it;
    atomic_fetch_add(&active, 1);
    if (take(w, &it)) {
      process(w, &it, buffer);
      if (it.owns_path) free(it.path);
      atomic_fetch_sub(&active, 1);
      atomic_fetch_sub(&pending, 1);
      continue;
    }
    atomic_fetch_sub(&active, 1);
    if (atomic_load(&pending) == 0) break;
    struct timespec nap = {0, 500 * 1000};
    pthread_mutex_lock(&idle_lock);
    atomic_fetch_add(&sleepers, 1);
    pthread_cond_timedwait_relative_np(&idle_cond, &idle_lock, &nap);
    atomic_fetch_sub(&sleepers, 1);
    pthread_mutex_unlock(&idle_lock);
  }
  free(buffer);
  return NULL;
}

static bool spawn_worker(void) {
  int index = atomic_load(&worker_count);
  if (index >= MAX_WORKERS) return false;
  atomic_store(&worker_count, index + 1);
  pthread_t thread;
  pthread_attr_t attr;
  pthread_attr_init(&attr);
  pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
  int failed = pthread_create(&thread, &attr, run_worker, &workers[index]);
  pthread_attr_destroy(&attr);
  return !failed;
}

static void on_signal(int sig) {
  (void)sig;
  interrupted = 1;
}

/* Waits for the walk to end. Returns false when it was cut short. */
static bool monitor(double timeout, double stall) {
  uint64_t started = now_ns();
  uint64_t checked = started;
  for (;;) {
    if (atomic_load(&pending) == 0) return atomic_load(&stat_stalled) == 0;
    uint64_t now = now_ns();
    if (interrupted || (timeout > 0 && (double)(now - started) / 1e9 >= timeout)) break;
    if (stall > 0 && now - checked > 100 * 1000 * 1000) {
      checked = now;
      int count = atomic_load(&worker_count);
      for (int i = 0; i < count; i++) {
        worker *w = &workers[i];
        pthread_mutex_lock(&w->watch);
        if (!w->abandoned && w->since && (double)(now_ns() - w->since) / 1e9 >= stall) {
          w->abandoned = true;
          fprintf(stderr, "fastdu: gave up waiting on %s\n", w->doing);
          atomic_fetch_add(&stat_stalled, 1);
          atomic_fetch_sub(&active, 1);
          atomic_fetch_sub(&pending, 1);
          spawn_worker();
        }
        pthread_mutex_unlock(&w->watch);
      }
      /* Every worker stuck and no room for more: report what there is. */
      int alive = 0;
      for (int i = 0; i < atomic_load(&worker_count); i++) alive += !workers[i].abandoned;
      if (alive == 0 && atomic_load(&pending) > 0) break;
    }
    usleep(1000);
  }
  atomic_store(&stopping, true);
  for (int i = 0; i < 500 && atomic_load(&active) > 0; i++) usleep(1000);
  return false;
}

static unsigned long long kb(uint64_t blocks) { return (blocks + 1) / 2; }

static void report(void) {
  /* Shared files go to their owner, then every folder rolls up into its parent. */
  for (int i = 0; i < SHARDS; i++) {
    pthread_mutex_lock(&links[i].lock);
    for (size_t j = 0; j < links[i].cap; j++)
      if (links[i].slots[j].owner) atomic_fetch_add(&links[i].slots[j].owner->blocks, links[i].slots[j].blocks);
  }
  pthread_mutex_lock(&nodes_lock);
  pthread_mutex_lock(&listed.lock);
  pthread_mutex_lock(&pitfalls.lock);
  for (size_t i = 0; i < listed.len; i++) printf("%llu\t%s\n", kb(listed.items[i].blocks), listed.items[i].path);
  /* Not du lines (the leading "!" keeps du parsers from reading them as folders). */
  for (size_t i = 0; i < pitfalls.len; i++) printf("!%llu\t%s\n", kb(pitfalls.items[i].blocks), pitfalls.items[i].path);
  for (size_t i = nodes_len; i-- > 0;) {
    node *n = nodes[i];
    uint64_t blocks = atomic_load(&n->blocks);
    if (n->parent) atomic_fetch_add(&n->parent->blocks, blocks);
    if (!atomic_load(&n->unreadable)) printf("%llu\t%s\n", kb(blocks), n->path);
  }
}

static int usage(void) {
  fputs("usage: fastdu [-d depth] [--children] [--threads n] [--timeout secs] [--stall secs]\n"
        "              [--pitfalls min-bytes] [--stats] root...\n",
        stderr);
  return 2;
}

int main(int argc, char **argv) {
  double timeout = 0, stall = 15;
  long threads = 0;
  bool stats = false;
  int first_root = argc;
  for (int i = 1; i < argc; i++) {
    const char *a = argv[i];
    const char *value = i + 1 < argc ? argv[i + 1] : NULL;
    if (strcmp(a, "--") == 0) {
      first_root = i + 1;
      break;
    } else if (strcmp(a, "-d") == 0 || strcmp(a, "--depth") == 0) {
      char *end;
      long d = value ? strtol(value, &end, 10) : -1;
      if (!value || *end || d < 0) return usage();
      max_depth = (uint32_t)d;
      i++;
    } else if (strcmp(a, "--children") == 0) {
      show_files = true;
      max_depth = 1;
    } else if (strcmp(a, "--threads") == 0 && value) {
      threads = strtol(value, NULL, 10);
      i++;
    } else if (strcmp(a, "--timeout") == 0 && value) {
      timeout = strtod(value, NULL);
      i++;
    } else if (strcmp(a, "--stall") == 0 && value) {
      stall = strtod(value, NULL);
      i++;
    } else if (strcmp(a, "--pitfalls") == 0 && value) {
      want_pitfalls = true;
      pitfall_min = strtoull(value, NULL, 10);
      i++;
    } else if (strcmp(a, "--stats") == 0) {
      stats = true;
    } else if (a[0] == '-') {
      return usage();
    } else {
      first_root = i;
      break;
    }
  }
  if (first_root >= argc) return usage();

  if (threads <= 0) {
    int ncpu = 1;
    size_t size = sizeof ncpu;
    if (sysctlbyname("hw.ncpu", &ncpu, &size, NULL, 0) != 0) ncpu = 4;
    threads = ncpu < BASE_WORKERS ? ncpu : BASE_WORKERS;
  }
  if (threads < 1) threads = 1;
  if (threads > MAX_WORKERS / 2) threads = MAX_WORKERS / 2;

  /* Reading sizes must never pull a cloud file down. */
  setiopolicy_np(IOPOL_TYPE_VFS_MATERIALIZE_DATALESS_FILES, IOPOL_SCOPE_PROCESS, IOPOL_MATERIALIZE_DATALESS_FILES_OFF);
  signal(SIGINT, on_signal);
  signal(SIGTERM, on_signal);

  for (int i = 0; i < SHARDS; i++) pthread_mutex_init(&links[i].lock, NULL);
  for (int i = 0; i < MAX_WORKERS; i++) {
    pthread_mutex_init(&workers[i].lock, NULL);
    pthread_mutex_init(&workers[i].watch, NULL);
    workers[i].index = i;
  }

  int status = 0;
  int seeded = 0;
  for (int i = first_root; i < argc; i++) {
    struct stat st;
    if (lstat(argv[i], &st) != 0) {
      fprintf(stderr, "fastdu: %s: %s\n", argv[i], strerror(errno));
      status = 1;
      continue;
    }
    node *root = new_node(NULL, xstrdup(argv[i]));
    if (!S_ISDIR(st.st_mode)) {
      atomic_fetch_add(&root->blocks, (uint64_t)st.st_blocks);
      continue;
    }
    push(&workers[seeded++ % threads], (item){.path = root->path, .sink = root, .depth = 0, .dev = st.st_dev});
  }

  for (long i = 0; i < threads; i++)
    if (!spawn_worker() && i == 0) die("could not start a thread");

  bool complete = monitor(timeout, stall);

  static char out[1 << 20];
  setvbuf(stdout, out, _IOFBF, sizeof out);
  report();
  if (fflush(stdout) != 0) status = 1;
  if (stats)
    fprintf(stderr, "fastdu: dirs=%llu files=%llu denied=%llu stalled=%llu errors=%llu complete=%d\n",
            (unsigned long long)atomic_load(&stat_dirs), (unsigned long long)atomic_load(&stat_files),
            (unsigned long long)atomic_load(&stat_denied), (unsigned long long)atomic_load(&stat_stalled),
            (unsigned long long)atomic_load(&stat_errors), complete);
  /* _exit: a worker may still sit in a call that never returns. */
  _exit(complete ? status : 3);
}
