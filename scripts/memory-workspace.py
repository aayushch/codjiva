#!/usr/bin/env python3
"""Makes the made-up folder that the memory tour of the self-check opens.

Usage: scripts/memory-workspace.py <folder> [number of artifacts]

The folder gets:
  - small Go files under src/, one for each artifact and 300 at least,
  - twelve long source files under long/,
  - big.log, a log of about 8 MB,
  - artifacts under .codjiva/, 300 unless a number is given. Each has one
    of the pages of landing/demo as its page, so the thumbnails of the
    library are pages the app really makes.
The folder is a git repository with one commit, and a few files have
changes that are not committed, for the diff view.

Everything is made from the arguments alone, so two runs make the same
folder and the numbers of two memory tours can be compared.

A folder that exists is replaced only if this script made it. The script
knows such a folder by the file `.memory-workspace` in it.
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys

MARKER = '.memory-workspace'
KINDS = ['film', 'visual', 'schema', 'lanes', 'structure', 'stepthrough']
# The long source files: the ending of each, and how many functions it has.
LONG_FILES = [
    ('go', 300), ('ts', 350), ('rs', 400), ('go', 500),
    ('ts', 600), ('rs', 700), ('go', 800), ('ts', 900),
    ('rs', 1000), ('go', 1100), ('ts', 1200), ('rs', 1300),
]


def long_source(ending, functions):
    """The text of a long source file with that many small functions."""
    parts = []
    if ending == 'go':
        parts.append('package long\n\n')
    for n in range(functions):
        if ending == 'go':
            parts.append(
                f'// Total{n} adds the prices of the first {n} orders.\n'
                f'func Total{n}(prices []int) int {{\n'
                f'\tsum := 0\n'
                f'\tfor _, price := range prices[:{n}] {{\n'
                f'\t\tsum += price\n'
                f'\t}}\n'
                f'\treturn sum\n'
                f'}}\n\n')
        elif ending == 'ts':
            parts.append(
                f'// Adds the prices of the first {n} orders.\n'
                f'export function total{n}(prices: number[]): number {{\n'
                f'  let sum = 0;\n'
                f'  for (const price of prices.slice(0, {n})) sum += price;\n'
                f'  return sum;\n'
                f'}}\n\n')
        else:
            parts.append(
                f'/// Adds the prices of the first {n} orders.\n'
                f'pub fn total_{n}(prices: &[u64]) -> u64 {{\n'
                f'    prices.iter().take({n}).sum()\n'
                f'}}\n\n')
    return ''.join(parts)


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    dest = os.path.abspath(sys.argv[1])
    count = 300
    if len(sys.argv) > 2:
        count = int(sys.argv[2])
    repo = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    pages = os.path.join(repo, 'landing', 'demo')

    if os.path.exists(dest):
        if not os.path.exists(os.path.join(dest, MARKER)):
            sys.exit(f'{dest} exists and was not made by this script. '
                     'Name a folder that does not exist yet.')
        shutil.rmtree(dest)
    os.makedirs(dest)

    def write(rel, text):
        path = os.path.join(dest, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'w') as file:
            file.write(text)

    write(MARKER, 'Made by scripts/memory-workspace.py.\n')
    write('go.mod', 'module example.com/memory\n\ngo 1.22\n')
    write('.gitignore', '.codjiva/\n')

    small = []
    for i in range(max(count, 300)):
        rel = f'src/d{i // 50:02d}/f{i:04d}.go'
        steps = ''.join(
            f'// Step{i}x{n} adds {n} to its input.\n'
            f'func Step{i}x{n}(v int) int {{\n\treturn v + {n}\n}}\n\n'
            for n in range(12))
        write(rel, f'package d{i // 50:02d}\n\n{steps}')
        small.append(rel)

    long = []
    for index, (ending, functions) in enumerate(LONG_FILES):
        rel = f'long/l{index + 1:02d}.{ending}'
        write(rel, long_source(ending, functions))
        long.append(rel)

    with open(os.path.join(dest, 'big.log'), 'w') as file:
        for n in range(90000):
            file.write(
                f'2026-12-01 10:{n // 3600 % 60:02d}:{n % 60:02d} INFO '
                f'worker-{n % 7} handled order {n} in {n % 91} ms status=ok\n')

    def digest(rel):
        with open(os.path.join(dest, rel), 'rb') as file:
            return 'sha256:' + hashlib.sha256(file.read()).hexdigest()

    for i in range(count):
        kind = KINDS[i % len(KINDS)]
        subject = small[i]
        name = hashlib.sha1(subject.encode()).hexdigest()[:6]
        artifact = f'{kind}-f{i:04d}-{name}'
        base = os.path.join('.codjiva', 'artifacts', artifact)
        title = f'{kind.capitalize()} of f{i:04d} · how the steps add up'
        created = f'2026-11-{1 + i % 28:02d}T{i % 24:02d}:{i % 60:02d}:00Z'
        duration = None
        if kind == 'film':
            duration = 180.0
        write(os.path.join(base, 'artifact.json'), json.dumps({
            'schemaVersion': 1, 'id': artifact, 'kind': kind,
            'subject': [subject], 'title': title,
            'createdAt': created, 'currentVersion': 1,
        }, indent=2))
        write(os.path.join(base, 'v1', 'manifest.json'), json.dumps({
            'schemaVersion': 1, 'artifactId': artifact, 'version': 1,
            'kind': kind, 'title': title,
            'subject': [subject], 'companions': [],
            'sources': {subject: digest(subject)},
            'sourceSizes': {
                subject: os.path.getsize(os.path.join(dest, subject)),
            },
            'instructions': '',
            'agent': {
                'kind': '', 'version': None, 'model': None, 'sessionId': None,
            },
            'promptVersion': '1.0.0', 'runtimeVersion': '1.0.0',
            'durationSec': duration, 'chapters': [], 'ports': [],
            'validation': {
                'passed': True, 'iterations': 0, 'errors': 0, 'warnings': 0,
            },
            'createdAt': created,
        }, indent=2))
        shutil.copy(os.path.join(pages, f'{kind}.html'),
                    os.path.join(dest, base, 'v1', 'index.html'))

    def git(*arguments):
        subprocess.run(('git',) + arguments, cwd=dest, check=True,
                       capture_output=True)

    git('init', '-q')
    git('add', '-A')
    git('-c', 'user.name=memory', '-c', 'user.email=memory@example.com',
        'commit', '-q', '-m', 'start')
    for rel in small[:5] + long[:1]:
        with open(os.path.join(dest, rel), 'a') as file:
            file.write('\n// a line that is not committed\n' * 3)
    print(f'Made {dest} with {count} artifacts.')


main()
