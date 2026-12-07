"""Hold the WAL-index locks of a connection that is rebuilding the index (WAL recovery).

SQLite's WAL locks are POSIX byte-range locks on the database's -shm file: WRITE at byte 120,
RECOVER at byte 122 and the dead-man switch (DMS) at byte 128. A connection running recovery holds
WRITE and RECOVER exclusively, and every open connection holds DMS shared. While these are held and
the index header is still unwritten (zero), another process's reader cannot read the database and
gets SQLITE_BUSY_RECOVERY, exactly as during a real recovery, but for as long as this process
chooses instead of for a few milliseconds.

Usage: hold-wal-recovery.py <database> <release-file> [<ms-after-first-reader>]

Prints LOCKED once the locks are held. Releases them as soon as <release-file> exists, or, with the
third argument, that many milliseconds after another process first mapped the -shm file (a reader
takes DMS shared, so upgrading this process's own DMS lock to exclusive starts failing). It creates
<release-file>.unlocking just before releasing, then <release-file>.done after, and exits.
"""

import fcntl
import os
import sys
import time

database, release = sys.argv[1], sys.argv[2]
after_reader = float(sys.argv[3]) / 1000 if len(sys.argv) > 3 else None
fd = os.open(database + "-shm", os.O_RDWR | os.O_CREAT, 0o644)
# A fresh, all-zero WAL index (unwritten header). Truncating an existing 32 KiB -shm to its own size
# is a no-op that keeps a VALID header left by the setup connection (observed on macOS, where the
# sidecar survives close), and a reader then uses that index instead of hitting recovery. Precondition:
# no SQLite connection has the file open (the test closes its setup connection first).
os.ftruncate(fd, 0)
os.ftruncate(fd, 32768)
fcntl.lockf(fd, fcntl.LOCK_SH | fcntl.LOCK_NB, 1, 128, 0)
fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB, 1, 120, 0)
fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB, 1, 122, 0)
print("LOCKED", flush=True)


def reader_present():
    try:
        fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB, 1, 128, 0)
    except OSError:
        return True
    fcntl.lockf(fd, fcntl.LOCK_SH | fcntl.LOCK_NB, 1, 128, 0)
    return False


deadline = time.monotonic() + 120
release_at = None
while time.monotonic() < deadline and not os.path.exists(release):
    if after_reader is not None and release_at is None and reader_present():
        release_at = time.monotonic() + after_reader
    if release_at is not None and time.monotonic() >= release_at:
        break
    time.sleep(0.001)
# Written BEFORE the locks go. One-way signal only: a read completing while it is absent completed
# while the locks were held; its presence does NOT show that a reader met SQLITE_BUSY_RECOVERY.
open(release + ".unlocking", "w").close()
fcntl.lockf(fd, fcntl.LOCK_UN, 1, 122, 0)
fcntl.lockf(fd, fcntl.LOCK_UN, 1, 120, 0)
fcntl.lockf(fd, fcntl.LOCK_UN, 1, 128, 0)
os.close(fd)
open(release + ".done", "w").close()
