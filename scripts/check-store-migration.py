#!/usr/bin/env python3
"""Checks, with real Claude Code processes, that the plugin moves saved session state out of the
plugin store into files and prunes what expired. Needs no sign-in and no Delta: the hooks run anyway.

Run from anywhere: python3 scripts/check-store-migration.py. Exits non-zero when a check fails.
"""
import glob, json, os, shutil, subprocess, sys, tempfile, time, uuid

PLUGIN = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WORK = os.path.join(tempfile.gettempdir(), f'delta-store-check-{uuid.uuid4().hex[:8]}')
CONFIG, REPO = os.path.join(WORK, 'config'), os.path.join(WORK, 'repo')
LEGACY = ('session:', 'appended:', 'child:', 'drawn:')
THREAD = 'ksQQ' + 'T' * 56
DAY_MS = 24 * 60 * 60 * 1000
# An agent ID that is not a file name as it stands, so its state file's name is escaped.
ODD_AGENT = 'agent:odd/1'
ODD_AGENT_FILE = 'agent%003aodd%002f1'
problems = []


def main():
    os.makedirs(CONFIG)
    os.makedirs(REPO)
    print('platform', sys.platform, '|', subprocess.run(claude_argv() + ['--version'], capture_output=True, text=True).stdout.strip())

    # Claude Code names the store file; a first process shows the name and leaves a transcript folder,
    # which pruning reads to learn which sessions still have a transcript.
    first = Claude('first')
    first.prompt('Reply ok')
    time.sleep(15)
    first.close()
    stores = glob.glob(os.path.join(CONFIG, 'plugins', 'store', 'delta*.json'))
    store_path = stores[0] if stores else os.path.join(CONFIG, 'plugins', 'store', 'delta_inline-453446cf9a99.json')
    print('store file', os.path.basename(store_path), '(found)' if stores else '(assumed)')

    now = int(time.time() * 1000)
    seeded = seed_store(store_path, now)
    seed_files(now)
    print('seeded', len(seeded), 'store keys,', os.path.getsize(store_path), 'bytes')

    mover = Claude('mover')
    end = time.time() + 420
    while time.time() < end and legacy_keys(store_path):
        time.sleep(2)
    left = legacy_keys(store_path)
    print('legacy keys left', len(left), 'after', round(420 - (end - time.time())), 's')
    mover.close()
    # Folders the first pass could not judge are pruned by the next process.
    again = Claude('again')
    time.sleep(25)
    again.close()

    check(left == [], f'{len(left)} keys were never moved: {left[:5]}')
    check_moved(seeded)
    check_pruned(store_path)
    for process in (mover, again):
        for line in process.debug_lines(('could not move', 'could not clean', 'could not clear', 'threw')):
            problems.append(f'{process.name}: {line[-240:]}')

    if problems:
        # What a failure on a machine nobody can look at needs to be understood.
        print('store folder', os.listdir(os.path.dirname(store_path)))
        print('sessions', sorted(os.listdir(sessions()))[:40] if os.path.isdir(sessions()) else 'no sessions folder')
        for process in (first, mover, again):
            print(f'--- {process.name}: plugin lines of its debug log')
            print('\n'.join(line[-300:] for line in process.debug_lines(('[delta]', 'delta@inline'))[-60:]))
    print('\n'.join(['FAILED'] + problems) if problems else 'OK')
    shutil.rmtree(WORK, ignore_errors=not problems)
    sys.exit(1 if problems else 0)


def claude_argv():
    path = shutil.which('claude')
    if not path:
        sys.exit('claude is not on PATH')
    return ['cmd', '/c', path] if path.lower().endswith(('.cmd', '.bat')) else [path]


class Claude:
    """A Claude Code process with the plugin, kept open on its input stream until closed."""

    def __init__(self, name):
        self.name = name
        self.debug = os.path.join(WORK, f'{name}.debug.log')
        env = {key: value for key, value in os.environ.items() if not key.startswith(('DELTA_', 'CLAUDE'))}
        env.update(CLAUDE_CONFIG_DIR=CONFIG, ANTHROPIC_API_KEY='sk-ant-invalid')
        self.process = subprocess.Popen(
            claude_argv() + ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
                             '--plugin-dir', PLUGIN, '--session-id', str(uuid.uuid4()), '--debug-file', self.debug],
            cwd=REPO, env=env, stdin=subprocess.PIPE, stdout=open(os.path.join(WORK, f'{name}.out.jsonl'), 'w'), stderr=subprocess.STDOUT)

    def prompt(self, text):
        message = {'type': 'user', 'message': {'role': 'user', 'content': [{'type': 'text', 'text': text}]}}
        self.process.stdin.write((json.dumps(message) + '\n').encode())
        self.process.stdin.flush()

    def close(self):
        try:
            self.process.stdin.close()
            self.process.wait(60)
        except (OSError, subprocess.TimeoutExpired):
            self.process.kill()

    def debug_lines(self, needles):
        try:
            return [line.rstrip() for line in open(self.debug, errors='replace') if any(needle in line for needle in needles)]
        except FileNotFoundError:
            return [f'no debug log at {self.debug}']


def old_session(session, now, ended_ago, rows=6, items=5):
    """A session's keys as plugin 0.1.69 kept them."""
    keys = {
        f'session:{session}': {'session': session, 'thread': THREAD, 'snapshot': True, 'next': 3, 'pending': [],
                               'endedAt': now - ended_ago, 'children': [ODD_AGENT]},
        f'appended:{session}': {'thread': THREAD, 'items': {f'item{i:05d}' + 'A' * 47: ('omitted' if i % 9 == 0 else f'{i:064x}') for i in range(items)}},
        f'child:{session}:{ODD_AGENT}': {'session': session, 'agentId': ODD_AGENT, 'next': 3, 'pending': []},
    }
    for i in range(rows):
        keys[f'drawn:{session}:{uuid.UUID(int=i + 1)}'] = {'echo': True} if i % 3 == 0 else f'item{i:05d}' + 'A' * 47
    return keys


def seed_store(path, now):
    seeded = {}
    for index in range(12):
        seeded.update(old_session(f'mig-{index}', now, 2 * 60 * 60 * 1000))
    # Long enough for its rows and its ledger to need more than one segment each.
    seeded.update(old_session('long', now, 2 * 60 * 60 * 1000, rows=4800, items=6000))
    seeded.update(old_session('dead-claim', now, 2 * 60 * 60 * 1000))

    store = json.load(open(path)) if os.path.exists(path) else {}
    store.update(seeded)
    # The claim of a process that no longer runs, which must not keep its session in the store.
    pid = ended_pid()
    store[f'owner:dead-claim:{pid}:1'] = {'pid': pid, 'started': '1'}
    # Past the 30 days Claude Code keeps a transcript, with none: its keys are removed, not moved.
    store.update(old_session('expired-store', now, 40 * DAY_MS))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    json.dump(store, open(path, 'w'))
    return seeded


def ended_pid():
    """A process ID nothing runs under."""
    if sys.platform == 'win32':
        return 999996
    for pid in range(90001, 99000):
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return pid
        except PermissionError:
            continue
    sys.exit('no unused process ID found')


def seed_files(now):
    for session, ended_ago in (('expired-files', 40 * DAY_MS), ('kept-files', 2 * DAY_MS)):
        binding = {'session': session, 'thread': THREAD, 'snapshot': True, 'next': 3, 'acknowledged': 2, 'endedAt': now - ended_ago}
        write(os.path.join(sessions(), session, 'binding'), json.dumps(binding) + '\n')
        for sequence in (1, 2):
            write(os.path.join(CONFIG, 'delta-plugin', 'outbox', session, f'{sequence}-0.json'), json.dumps({'schemaVersion': 1, 'sequence': sequence}) + '\n')


def check_moved(seeded):
    for key, value in seeded.items():
        kind, session, *rest = key.split(':', 2)
        folder = os.path.join(sessions(), session)
        if kind == 'session':
            check(with_acknowledged(state_file(os.path.join(folder, 'binding'))) == with_acknowledged(value), f'{key}: its binding file differs')
        elif kind == 'child':
            path = os.path.join(folder, 'children', ODD_AGENT_FILE)
            check(with_acknowledged(state_file(path)) == with_acknowledged(value), f'{key}: its state file at {path} differs')
        elif kind == 'appended':
            items = {}
            for item, shown in log_entries(os.path.join(folder, f'ledger-{THREAD}')):
                items[item] = shown
            check(items == value['items'], f'{key}: its ledger log holds {len(items)} of {len(value["items"])} items')
    for session in sorted({key.split(':')[1] for key in seeded}):
        rows = {key.split(':', 2)[2]: value for key, value in seeded.items() if key.startswith(f'drawn:{session}:')}
        saved = {row: (item or {'echo': True}) for row, item in log_entries(os.path.join(sessions(), session, 'rows'))}
        check(saved == rows, f'{session}: its rows log holds {len(saved)} of {len(rows)} rows')

    long = os.path.join(sessions(), 'long')
    for name in ('rows', f'ledger-{THREAD}'):
        files = glob.glob(os.path.join(long, f'{name}-*'))
        segments = {os.path.basename(path).rsplit('-', 1)[1] for path in files}
        largest = max((os.path.getsize(path) for path in files), default=0)
        print(f'long session {name[:6]}: {len(segments)} segments, largest file {largest} bytes')
        check(len(segments) > 1, f'long: {name[:6]} is in one segment')
        check(largest <= 300_000, f'long: a {name[:6]} file is {largest} bytes')
    leftover = glob.glob(os.path.join(sessions(), '**', '*.tmp'), recursive=True)
    check(not leftover, f'files left beside the ones they replaced: {leftover[:5]}')


def check_pruned(store_path):
    store = json.load(open(store_path))
    check(not [key for key in store if key.startswith('owner:')], f'claims left in the store: {[key for key in store if key.startswith("owner:")]}')
    check(not [key for key in store if ':expired-store' in key], 'the expired session still has keys in the store')
    check(not os.path.exists(os.path.join(sessions(), 'expired-store')), 'the expired session was moved to a folder')
    outbox = os.path.join(CONFIG, 'delta-plugin', 'outbox')
    check(not os.path.exists(os.path.join(sessions(), 'expired-files')), "the expired session's folder is still there")
    check(not os.path.exists(os.path.join(outbox, 'expired-files')), "the expired session's outbox folder is still there")
    check(os.path.exists(os.path.join(sessions(), 'kept-files', 'binding')), 'a session ended two days ago lost its folder')
    check(os.listdir(os.path.join(outbox, 'kept-files')) == [], f'delivered records were not removed: {os.listdir(os.path.join(outbox, "kept-files"))}')


def check(passed, problem):
    if not passed:
        problems.append(problem)


def sessions():
    return os.path.join(CONFIG, 'delta-plugin', 'sessions')


def legacy_keys(path):
    for _ in range(40):
        try:
            return [key for key in json.load(open(path)) if key.startswith(LEGACY)]
        except (ValueError, OSError):
            time.sleep(0.05)
    return ['the store could not be read']


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    open(path, 'w', newline='').write(text)


def state_file(path):
    """The value saved in a state file, or None."""
    try:
        return json.load(open(path, encoding='utf-8'))
    except (FileNotFoundError, ValueError):
        return None


def log_entries(path):
    """The entries of a key-value log, segment by segment."""
    entries = []
    for segment in range(10_000):
        try:
            text = open(f'{path}-{segment}', encoding='utf-8', newline='').read()
        except FileNotFoundError:
            break
        entries += [line.split('\t', 1) for line in text.split('\n')[:-1] if '\t' in line]
    return entries


def with_acknowledged(binding):
    if not isinstance(binding, dict) or 'pending' not in binding:
        return binding
    moved = {key: value for key, value in binding.items() if key != 'pending'}
    moved['acknowledged'] = binding['next'] - 1 - len(binding['pending'])
    return moved


if __name__ == '__main__':
    main()
