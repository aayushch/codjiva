#!/usr/bin/env python3
"""Prints the memory of the app after each step of the memory tour, beside
the memory the same step had when the baseline was written.

Usage: scripts/memory-report.py <output folder> <baseline file> [write]

The output folder is the one scripts/selfcheck.sh wrote with MEMORY=1. It
holds report.json, in which the tour recorded the time each step ended,
and memory.csv, which scripts/memory-sample.py wrote meanwhile. For each
step, the memory is read from the sample taken closest to that time.

The columns, all in MB:
  - page: the process that runs the page of the window. This is the
    number to watch. It is the sum if there are several such processes.
  - app: the app's own process.
  - gpu, net: the two helper processes of the web engine. They are printed
    without a baseline, because the web engine sizes them by what else
    runs on the computer.

With `write` as the third argument, the numbers of this run are written
into the baseline file, in place of what it held.
"""
import csv
import json
import os
import platform
import sys
import time

PREFIX = 'memory: '


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    out, baseline_path = sys.argv[1], sys.argv[2]
    write = len(sys.argv) > 3 and sys.argv[3] == 'write'

    with open(os.path.join(out, 'report.json')) as file:
        report = json.load(file)
    samples = {}
    with open(os.path.join(out, 'memory.csv')) as file:
        for row in csv.DictReader(file):
            samples.setdefault(int(row['ms']), []).append(row)
    steps = [check for check in report['checks']
             if check['name'].startswith(PREFIX)]
    if not steps or not samples:
        sys.exit('The run has no steps of the memory tour, or no samples '
                 'of the memory.')

    def total(sample, kind):
        return sum(float(row['footprint_mb']) for row in sample
                   if row['kind'].startswith(kind))

    measured = {}
    helpers = {}
    for check in steps:
        ended = int(check['detail'])
        closest = min(samples, key=lambda at: abs(at - ended))
        sample = samples[closest]
        name = check['name'][len(PREFIX):]
        measured[name] = {
            'page': round(total(sample, 'WebContent')),
            'app': round(total(sample, 'app')),
        }
        helpers[name] = (round(total(sample, 'GPU')),
                         round(total(sample, 'Networking')))

    if write:
        with open(baseline_path, 'w') as file:
            json.dump({
                'about': 'The memory of the app after each step of the '
                         'memory tour, in MB, as scripts/memory-report.py '
                         'wrote it. See MEMORY in scripts/selfcheck.sh.',
                'measuredOn': time.strftime('%Y-%m-%d'),
                'macOS': platform.mac_ver()[0],
                'steps': measured,
            }, file, indent=2, ensure_ascii=False)
            file.write('\n')
        print(f'Wrote the numbers of this run into {baseline_path}.')

    baseline = {}
    if os.path.exists(baseline_path):
        with open(baseline_path) as file:
            baseline = json.load(file)['steps']

    def against(now, before):
        if before is None:
            return f'{now:>5} {"":>5} {"":>5}'
        return f'{now:>5} {before:>5} {now - before:>+5}'

    width = max(len(name) for name in measured)
    print(f'{"step":<{width}}  {"page":>5} {"was":>5} {"diff":>5}  '
          f'{"app":>5} {"was":>5} {"diff":>5}  {"gpu":>5} {"net":>5}')
    for name, now in measured.items():
        before = baseline.get(name, {})
        gpu, net = helpers[name]
        print(f'{name:<{width}}  '
              f'{against(now["page"], before.get("page"))}  '
              f'{against(now["app"], before.get("app"))}  '
              f'{gpu:>5} {net:>5}')


main()
