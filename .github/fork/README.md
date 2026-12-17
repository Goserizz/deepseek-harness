# DSH fork releases

This directory belongs to the fork's `automation` branch. It is not part of the official upstream source or the memory patch.

- `dsh-release.yml` runs daily at 01:00 UTC (09:00 Asia/Shanghai) and accepts a manual dispatch.
- `release.py sync` requires the same version from npm `latest` and a published official release tag. It rebases the newest finalized `maintenance/*` branch onto that tag. Conflicts stop before pushing a candidate. A clean result enters `candidates/<version>`.
- `focused-tests` builds the native modules and runs the session, JSONL and paging regressions on Ubuntu. `macos-package` compiles and packages an unsigned Apple silicon app on macOS. Each uses a frozen lockfile and checks the exact candidate commit.
- Only when both jobs succeed does `publish` promote the tested SHA to `maintenance/<version>` and publish a fork prerelease with the built artifact. The fork never publishes to the official npm namespace.
- Existing finalized releases are skipped on later daily checks. A rebuild requires an explicit manual dispatch. Unsigned ad hoc builds are for local validation, not an official Apple-notarized distribution.
- A local machine must still download the finalized fork artifact, verify its checksum and signature/runtime, and ask for approval before installing. GitHub production does not access local files, credentials or sessions.
