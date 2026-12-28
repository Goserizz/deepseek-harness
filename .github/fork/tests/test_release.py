import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import types
import unittest
from unittest import mock

RELEASE_PATH = Path(__file__).resolve().parent.parent / 'release.py'
SPEC = importlib.util.spec_from_file_location('dsh_fork_release', RELEASE_PATH)
release = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(release)


def run_git(cwd, *args):
    env = {
        **os.environ,
        'GIT_AUTHOR_NAME': 'Test',
        'GIT_AUTHOR_EMAIL': 'test@example.com',
        'GIT_COMMITTER_NAME': 'Test',
        'GIT_COMMITTER_EMAIL': 'test@example.com',
        'GIT_TERMINAL_PROMPT': '0',
    }
    return subprocess.run(['git', '-C', str(cwd), *args], env=env, check=True, text=True, capture_output=True).stdout.strip()


class ReleaseTests(unittest.TestCase):
    def test_version_key_orders_channels(self):
        ordered = [
            '0.4.0-alpha.1',
            '0.4.0-alpha.2',
            '0.4.0-beta.1',
            '0.4.0-next.1',
            '0.4.0-rc.1',
            '0.4.0-rc.2',
            '0.4.0',
            '0.4.1-alpha.1',
        ]
        keys = [release.version_key(v) for v in ordered]
        self.assertEqual(keys, sorted(keys))
        self.assertEqual(len(set(keys)), len(ordered))

    def test_sync_conflict_reports_files_and_aborts_rebase(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            upstream_bare = root / 'upstream.git'
            fork_bare = root / 'fork.git'
            work = root / 'work'
            runner = root / 'runner'
            run_git(root, 'init', '--bare', str(upstream_bare))
            run_git(root, 'init', '--bare', str(fork_bare))
            run_git(root, 'init', str(work))

            # Base official v0.4.0-alpha.1
            (work / 'package.json').write_text(json.dumps({'version': '0.4.0-alpha.1'}) + '\n')
            (work / 'shared.txt').write_text('line1\nvalue=base\nline3\n')
            run_git(work, 'add', '.')
            run_git(work, 'commit', '-m', 'alpha.1')
            alpha_sha = run_git(work, 'rev-parse', 'HEAD')
            run_git(work, 'tag', 'dsh-v0.4.0-alpha.1', alpha_sha)
            run_git(work, 'push', str(upstream_bare), 'refs/tags/dsh-v0.4.0-alpha.1')

            # Previous maintenance branch modifying shared.txt
            (work / 'shared.txt').write_text('line1\nvalue=maintained\nline3\n')
            run_git(work, 'commit', '-am', 'maintained fix')
            maint_sha = run_git(work, 'rev-parse', 'HEAD')
            run_git(work, 'push', str(fork_bare), f'{maint_sha}:refs/heads/maintenance/0.4.0-alpha.1')

            # Newer official v0.4.0-rc.1 touching the same line in shared.txt
            run_git(work, 'checkout', '--detach', alpha_sha)
            (work / 'package.json').write_text(json.dumps({'version': '0.4.0-rc.1'}) + '\n')
            (work / 'shared.txt').write_text('line1\nvalue=upstream-rc1\nline3\n')
            run_git(work, 'commit', '-am', 'rc.1')
            rc_sha = run_git(work, 'rev-parse', 'HEAD')
            run_git(work, 'tag', 'dsh-v0.4.0-rc.1', rc_sha)
            run_git(work, 'push', str(upstream_bare), 'refs/tags/dsh-v0.4.0-rc.1')

            # Runner repo
            run_git(root, 'init', str(runner))
            old_cwd = os.getcwd()
            os.chdir(runner)
            try:
                args = types.SimpleNamespace(target='0.4.0-rc.1', remote=str(fork_bare), force=False)
                with (
                    mock.patch.object(release, 'UPSTREAM', str(upstream_bare)),
                    mock.patch.object(release, 'latest_official', return_value=('0.4.0-rc.1', 'dsh-v0.4.0-rc.1', 'https://example.invalid/rc1')),
                ):
                    with self.assertRaises(release.ReleaseError) as ctx:
                        release.sync(args)
                self.assertIn('patch replay conflict on dsh-v0.4.0-rc.1', str(ctx.exception))
                self.assertIn('shared.txt', str(ctx.exception))
                # Ensure git rebase --abort ran cleanly
                self.assertFalse((runner / '.git' / 'rebase-merge').exists())
                self.assertFalse((runner / '.git' / 'rebase-apply').exists())
            finally:
                os.chdir(old_cwd)


if __name__ == '__main__':
    unittest.main()
