#!/usr/bin/env python3
"""Replay maintained source commits onto one verified official DSH release, or finalize that candidate."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import urllib.parse

UPSTREAM = 'https://github.com/deepseek-ai/deepseek-harness.git'
FORK = 'Goserizz/deepseek-harness'
VERSION = re.compile(r'(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(rc|alpha)\.([1-9]\d*))?\Z')
TAG = 'dsh-v{}'
MAINTAINED_RELEASE = 'dsh-fork-v{}'
GIT_ENV = {**os.environ, 'GIT_TERMINAL_PROMPT': '0', 'GIT_ASKPASS': '/bin/false'}


class ReleaseError(RuntimeError):
    """An upstream, patch or publication condition prevents this release from continuing."""


def git(*args, check=True):
    result = subprocess.run(['git', *args], env=GIT_ENV, text=True, capture_output=True)
    if check and result.returncode:
        raise ReleaseError((result.stderr or result.stdout).strip()[-1800:])
    return result.stdout.strip() if check else result


def version_key(value):
    if not VERSION.fullmatch(value):
        raise ReleaseError(f'unsupported release version: {value}')
    major, minor, patch, channel, number = VERSION.fullmatch(value).groups()
    return (int(major), int(minor), int(patch), 0 if channel is None else -1, {'alpha': 1, 'rc': 2}.get(channel, 3), int(number or 0))


def api(url):
    token = os.environ.get('GITHUB_TOKEN') or os.environ.get('GH_TOKEN')
    config = f'header = "Authorization: Bearer {token}"\n' if token else ''
    result = subprocess.run([
        '/usr/bin/curl', '--fail', '--silent', '--show-error', '--location', '--max-time', '30',
        '--header', 'Accept: application/vnd.github+json', '--header', 'Cache-Control: no-cache',
        '--header', 'User-Agent: dsh-fork-release', '--write-out', '\n%{http_code}', url,
    ] + (['--config', '-'] if config else []), input=config, capture_output=True, text=True)
    body, _, status = result.stdout.rpartition('\n')
    if result.returncode == 0 and status == '200':
        try:
            return json.loads(body)
        except json.JSONDecodeError as error:
            raise ReleaseError(f'Invalid JSON from {url}') from error
    if status == '404':
        return None
    raise ReleaseError(f'API lookup failed ({status or "network"}): {url}: {result.stderr.strip()[-240:]}')


def latest_official(requested=None):
    tags = api('https://registry.npmjs.org/-/package/@deepseek-ai%2fdsh/dist-tags')
    if not isinstance(tags, dict) or not isinstance(tags.get('latest'), str):
        raise ReleaseError('npm latest dist-tag unavailable')
    latest = tags['latest']
    version_key(latest)
    target = requested or latest
    version_key(target)
    if requested and requested != latest:
        raise ReleaseError(f'requested {requested} is not npm latest {latest}; refusing to guess another channel')
    tag = TAG.format(target)
    release = api(f'https://api.github.com/repos/deepseek-ai/deepseek-harness/releases/tags/{urllib.parse.quote(tag)}')
    if not release or release.get('draft') or release.get('tag_name') != tag:
        raise ReleaseError(f'official release {tag} is not published')
    return target, tag, str(release.get('html_url', ''))


def remote_heads(remote):
    pattern = 'refs/heads/maintenance/*'
    rows = git('ls-remote', remote, pattern).splitlines()
    return {row.split()[1].rsplit('/', 1)[-1]: row.split()[0] for row in rows if row}


def remote_ref(remote, ref):
    rows = git('ls-remote', remote, ref).splitlines()
    if not rows:
        return None
    if len(rows) != 1 or rows[0].split()[1] != ref:
        raise ReleaseError(f'unexpected remote references for {ref}')
    return rows[0].split()[0]


def fetch_official(target):
    tag = TAG.format(target)
    git('fetch', '--no-tags', UPSTREAM, f'+refs/tags/{tag}:refs/tags/{tag}')
    upstream = {r.split()[1]: r.split()[0] for r in git('ls-remote', UPSTREAM, f'refs/tags/{tag}', f'refs/tags/{tag}^{{}}').splitlines()}
    ref = f'refs/tags/{tag}'
    if ref not in upstream:
        raise ReleaseError(f'official tag {tag} is unavailable')
    commit = upstream.get(ref + '^{}', upstream[ref])
    if git('cat-file', '-t', commit) != 'commit':
        raise ReleaseError(f'official tag {tag} does not point to a commit')
    if git('rev-parse', f'{tag}^{{commit}}') != commit:
        raise ReleaseError(f'official tag {tag} moved while fetching')
    return tag, commit


def write_outputs(values, output=os.environ.get('GITHUB_OUTPUT')):
    for name, value in values.items():
        if not re.fullmatch(r'[a-z_]+', name):
            raise ReleaseError(f'invalid output name {name}')
        line = f'{name}={value}\n'
        if output:
            with open(output, 'a', encoding='utf8') as stream:
                stream.write(line)
        else:
            print(line, end='')


def summarize(version, tag, commit, branch, release_url, up_to_date=False):
    print(json.dumps({'version': version, 'upstream_tag': tag, 'upstream_commit': commit, 'candidate_branch': branch, 'official_release': release_url, 'up_to_date': up_to_date}, ensure_ascii=False, indent=2))


def sync(args):
    target, tag, url = latest_official(args.target)
    fork = args.remote or f'https://github.com/{FORK}.git'
    verified_ref = f'refs/heads/maintenance/{target}'
    verified = git('ls-remote', fork, verified_ref).split()
    release = api(f'https://api.github.com/repos/{FORK}/releases/tags/{MAINTAINED_RELEASE.format(target)}')
    if verified:
        certified = bool(release and any(a.get('name') == 'verification.json' and a.get('state') == 'uploaded' for a in release.get('assets', [])))
        if not args.force:
            if release and certified:
                write_outputs({'proceed': 'false', 'version': target, 'verified_commit': verified[0]})
                summarize(target, tag, verified[0], verified_ref, release.get('html_url', ''), up_to_date=True)
                return
            if release and not certified:
                print(f'{tag}: existing release lacks published CUA verification; rebuilding with current tooling')
            else:
                raise ReleaseError(f'{verified_ref} already exists but its release is missing; inspect before rebuilding')
        # An explicit repair republishes only the already tested source commit with newer packaging tooling.
        write_outputs({'proceed': 'true', 'version': target, 'tag': tag, 'commit': verified[0], 'candidate_branch': verified_ref})
        summarize(target, tag, verified[0], verified_ref, release.get('html_url', ''), up_to_date=False)
        return
    tag, official = fetch_official(target)
    heads = remote_heads(fork)
    baselines = [(version_key(v), v, sha) for v, sha in heads.items() if version_key(v) < version_key(target)]
    if not baselines:
        raise ReleaseError('no previously verified maintenance branch to replay')
    _, previous, previous_sha = max(baselines)
    previous_tag = TAG.format(previous)
    if not git('rev-parse', '--verify', f'{previous_tag}^{{commit}}', check=False):
        git('fetch', '--no-tags', UPSTREAM, f'+refs/tags/{previous_tag}:refs/tags/{previous_tag}')
    if not git('rev-parse', '--verify', f'{previous_tag}^{{commit}}', check=False):
        raise ReleaseError(f'previous official tag {previous_tag} is unavailable')
    branch = f'refs/heads/candidates/{target}'
    git('fetch', '--no-tags', fork, f'+refs/heads/maintenance/{previous}:refs/remotes/fork-maintenance/{previous}')
    if git('rev-parse', f'refs/remotes/fork-maintenance/{previous}') != previous_sha:
        raise ReleaseError('previous maintenance ref moved while fetching')
    base = git('merge-base', '--is-ancestor', f'{previous_tag}^{{commit}}', previous_sha, check=False)
    if base.returncode:
        raise ReleaseError(f'previous maintenance branch does not descend from {previous_tag}')
    # Rebase an explicit previous commit in detached HEAD. A fresh runner's local branches are not a publication record.
    git('switch', '--detach', f'{tag}^{{commit}}')
    rebase = git('-c', 'user.name=DSH Fork Maintainer', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com', 'rebase', '--onto', f'{tag}^{{commit}}', f'{previous_tag}^{{commit}}', previous_sha, check=False)
    if rebase.returncode:
        conflicts = git('diff', '--name-only', '--diff-filter=U', check=False).splitlines()
        git('rebase', '--abort', check=False)
        detail = ', '.join(conflicts[:12]) or (rebase.stderr or rebase.stdout).strip()[-600:]
        raise ReleaseError(f'patch replay conflict on {tag}; nothing published for installation. Resolve: {detail}')
    tip = git('rev-parse', 'HEAD')
    parent = git('rev-parse', 'HEAD^')
    manifest = json.loads(Path('package.json').read_bytes())
    if manifest.get('version') != target or parent != official:
        raise ReleaseError('replayed commit does not target the verified official release exactly')
    if not git('diff', f'{official}..HEAD', '--name-only').splitlines():
        raise ReleaseError('replayed release contains no maintained changes')
    candidate_ref = f'refs/heads/candidates/{target}'
    previous_candidate = remote_ref(fork, candidate_ref)
    if previous_candidate is None:
        git('push', fork, f'HEAD:{candidate_ref}')
    else:
        # Candidate jobs are replayed deterministically; only refresh our own checked remote tip.
        git('push', f'--force-with-lease={candidate_ref}:{previous_candidate}', fork, f'HEAD:{candidate_ref}')
    if remote_ref(fork, candidate_ref) != tip:
        raise ReleaseError(f'candidate push not confirmed at {tip}')
    write_outputs({'proceed': 'true', 'version': target, 'tag': tag, 'upstream_commit': official, 'candidate_branch': branch, 'commit': tip, 'previous_version': previous, 'previous_commit': previous_sha})
    summarize(target, tag, tip, branch, url)


def finalize(args):
    version = args.version
    version_key(version)
    branch = f'maintenance/{version}'
    commit = git('rev-parse', 'HEAD')
    if commit != args.commit:
        raise ReleaseError('checked-out candidate does not match tested commit')
    manifest = json.loads(Path('package.json').read_bytes())
    if manifest.get('version') != version:
        raise ReleaseError('candidate manifest version changed before publication')
    remote = args.remote or f'https://github.com/{FORK}.git'
    existing = git('ls-remote', remote, f'refs/heads/{branch}').split()
    if existing and existing[0] == commit:
        print(f'{branch} already finalized at {commit}')
        return
    git('push', remote, f'{commit}:refs/heads/{branch}')
    published = git('ls-remote', remote, f'refs/heads/{branch}').split()
    if not published or published[0] != commit:
        raise ReleaseError(f'{branch} push was not confirmed')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    check = commands.add_parser('sync', help='check npm/release and replay maintained commits onto the latest release')
    check.add_argument('--target', help='optional explicit version; must equal npm latest')
    check.add_argument('--remote', help='override fork git URL for isolated tests')
    check.add_argument('--force', action='store_true', help='ignore an already published fork release')
    check.set_defaults(action=sync)
    finish = commands.add_parser('finalize', help='promote a tested candidate only after every job succeeded')
    finish.add_argument('--version', required=True)
    finish.add_argument('--commit', required=True)
    finish.add_argument('--remote', help='override fork git URL for isolated tests')
    finish.set_defaults(action=finalize)
    args = parser.parse_args()
    try:
        args.action(args)
    except ReleaseError as error:
        print(f'DSH fork release: {error}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
