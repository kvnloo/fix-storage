# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- `native/fastdu`, a multi-threaded `getattrlistbulk` walker used by volume scans on macOS, with `du -kx` as the fallback (`--engine auto|fastdu|du`).
- `--fast`, a cached incremental volume scan, and `--browse PATH`, a labeled JSON listing of one folder.
- Labels for agent leftovers: git `tmp_pack_*`, `pytest-of-*`, wip backup stores, Chrome's code-sign clone, SQLite databases.
- `scripts/bench_scan.mjs`, a paired benchmark against `du`.

### Changed

- Several `--root` scans run at the same time.

### Fixed

- `out` folders holding rendered media are no longer labeled as rebuildable build output.
- Non-ASCII folder names are no longer garbled in volume scans.

## [0.1.0] - 2026-11-14

### Added

- Interactive disk view with a live dot-matrix meter, a category list and a folder browser you can dive into at any depth.
- Culprit finder: shows which nested folder or file holds most of a folder's space; `g` jumps straight to it.
- Labels on every item (`junk`, `unused`, `system`) with a one-line reason, plus a filter (`f`) to show only junk and unused.
- Last-used ages from Spotlight's last-opened dates, falling back to modification time.
- Reveal in Finder, move to Trash, and delete for good (caches and Trash only), each behind a second keypress.
- One-step clearing of caches and emptying the Trash.
- `--dry-run`, `--demo`, `--plain` and `--json` modes.
- `curl | sh` installer with `--version` and `--uninstall`.

[Unreleased]: https://github.com/govijr/fix-storage/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/govijr/fix-storage/releases/tag/v0.1.0
