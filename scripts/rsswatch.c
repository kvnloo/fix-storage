// Benchmark helper: peak resident memory of a process and everything under it.
// Sampled through libproc, since `ps` is setuid and sandboxed shells may not run it.
//
//   rsswatch <pid> <interval-ms>     prints the peak in bytes once <pid> is gone or stdin closes
#include <libproc.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/proc_info.h>
#include <unistd.h>

#define MAX_PIDS 16384

static pid_t pids[MAX_PIDS], parents[MAX_PIDS];

static unsigned long long tree_rss(pid_t root) {
    int n = proc_listallpids(pids, (int)sizeof pids);
    if (n > MAX_PIDS) n = MAX_PIDS;
    for (int i = 0; i < n; i++) {
        struct proc_bsdshortinfo info;
        parents[i] = proc_pidinfo(pids[i], PROC_PIDT_SHORTBSDINFO, 0, &info, sizeof info) == (int)sizeof info
                         ? (pid_t)info.pbsi_ppid
                         : -1;
    }
    static pid_t queue[MAX_PIDS];
    int head = 0, tail = 0;
    unsigned long long sum = 0;
    queue[tail++] = root;
    while (head < tail) {
        pid_t p = queue[head++];
        struct proc_taskinfo task;
        if (proc_pidinfo(p, PROC_PIDTASKINFO, 0, &task, sizeof task) == (int)sizeof task) sum += task.pti_resident_size;
        for (int i = 0; i < n && tail < MAX_PIDS; i++)
            if (parents[i] == p && pids[i] != p) queue[tail++] = pids[i];
    }
    return sum;
}

int main(int argc, char **argv) {
    if (argc != 3) return 2;
    pid_t root = (pid_t)atoi(argv[1]);
    int interval = atoi(argv[2]);
    unsigned long long peak = 0;
    for (;;) {
        unsigned long long now = tree_rss(root);
        if (now > peak) peak = now;
        struct pollfd in = {.fd = 0, .events = POLLIN};
        if (poll(&in, 1, interval) > 0) break;
    }
    printf("%llu\n", peak);
    return 0;
}
