#!/usr/bin/env python3
"""Writes down the memory of a running Codjiva and of the processes of its
web engine, four times a second, until the app has ended. macOS only.

Usage: scripts/memory-sample.py <process id of the app> <output file>

The output is a CSV file with one line for each process at each time:
the time in milliseconds since 1970, the process id, the kind of process,
and its memory in MB. The kind is `app` for the app itself, and for a
process of the web engine it is the end of its name: `WebContent` for the
process that runs the page of a window, `GPU` and `Networking` for the
two helpers.

The memory is the number that Activity Monitor shows in its Memory
column, which macOS calls the physical footprint.

Which processes belong to the app. macOS starts the processes of the web
engine itself, so they are not children of the app. macOS does record
which process is responsible for each of them. For an app that was
started from a terminal, as scripts/selfcheck.sh starts it, that is the
terminal, for the app and for its web engine alike. So the processes of
the app's web engine are the WebKit processes that have the same
responsible process as the app and that started when the app did or
later. Only the three kinds named above are written down. A test browser
that the same terminal started has processes with other names.
"""
import ctypes
import subprocess
import sys
import time

# The index of the physical footprint in the numbers that
# `proc_pid_rusage` fills in for the flavour RUSAGE_INFO_V4.
RUSAGE_INFO_V4 = 4
FOOTPRINT_INDEX = 9
WEBKIT = 'com.apple.WebKit.'
KINDS = ('WebContent', 'GPU', 'Networking')

system = ctypes.CDLL(None)
responsible_for = system.responsibility_get_pid_responsible_for_pid
responsible_for.restype = ctypes.c_int


def footprint_mb(pid):
    """The memory of a process in MB, or None for a process that ended."""
    numbers = (ctypes.c_uint64 * 64)()
    if system.proc_pid_rusage(pid, RUSAGE_INFO_V4, ctypes.byref(numbers)) != 0:
        return None
    return numbers[FOOTPRINT_INDEX] / 1048576


def started(pid):
    """When a process started, in seconds since 1970, or 0 if it ended."""
    text = subprocess.run(['ps', '-o', 'lstart=', '-p', str(pid)],
                          capture_output=True, text=True).stdout.strip()
    if not text:
        return 0
    return time.mktime(time.strptime(text, '%a %d %b %H:%M:%S %Y'))


def alive(pid):
    return subprocess.run(['kill', '-0', str(pid)],
                          capture_output=True).returncode == 0


def main():
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    app = int(sys.argv[1])
    app_started = started(app)
    app_responsible = responsible_for(app)
    # For each WebKit process seen so far: its kind if it belongs to the
    # app, or None if it belongs to another program.
    kinds = {}
    with open(sys.argv[2], 'w') as out:
        out.write('ms,pid,kind,footprint_mb\n')
        while alive(app):
            listing = subprocess.run(['ps', '-axo', 'pid=,comm='],
                                     capture_output=True, text=True).stdout
            now = int(time.time() * 1000)
            for line in listing.split('\n'):
                parts = line.strip().split(None, 1)
                if len(parts) < 2 or WEBKIT not in parts[1]:
                    continue
                pid = int(parts[0])
                if pid not in kinds:
                    kinds[pid] = None
                    same_owner = responsible_for(pid) == app_responsible
                    # The clock of `ps` has whole seconds, so a process that
                    # started in the same second as the app can read as up
                    # to two seconds earlier.
                    with_the_app = started(pid) >= app_started - 2
                    kind = parts[1].rsplit(WEBKIT, 1)[1]
                    if same_owner and with_the_app and kind in KINDS:
                        kinds[pid] = kind
                if kinds[pid] is None:
                    continue
                size = footprint_mb(pid)
                if size is not None:
                    out.write(f'{now},{pid},{kinds[pid]},{size:.1f}\n')
            size = footprint_mb(app)
            if size is not None:
                out.write(f'{now},{app},app,{size:.1f}\n')
            out.flush()
            time.sleep(0.25)


main()
