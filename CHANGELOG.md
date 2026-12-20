# Changelog

## 3.0.0 — 2026-12-20

### Breaking changes

- Require DSH `>=0.3.0-rc.3 <0.4.0-0`. The obsolete `@deepseek-ai/dsh-client-runtime` peer is removed and client types now use the Cordis context provided by the current host.
- Verified against DSH `0.3.0-rc.3` and `0.3.0-rc.4`. The six DSH host/client packages used by this plugin have identical relevant source in both releases.

### Added

- Persistent, profile-scoped icon cache in `profile/<mode>/open-with/icons/`.
- Icons are extracted with PowerShell only on a cold miss; later DSH processes reuse the cached PNG.
- Cache entries are invalidated when the executable path, size, modification time, change time, or file identity changes. Old variants for the same path are pruned.
- Corrupt cache entries self-heal. Failed cache reads or writes never prevent an extracted icon from being returned.
- Observable `icon cache hit`, `icon cache miss`, and `icon cached` host log events.
- Automated tests for cross-process hits, executable updates, corrupt entries, concurrent requests, failed extractions, write failures, and non-PNG results.

### Changed

- Updated the build toolchain to `tsdown` 0.23.11 so the plugin can be rebuilt on the current Node.js runtime.
- Documented the two-layer icon cache and its invalidation rules.

## 2.0.0 — 2026-10-09

- Upstream release supporting DSH 0.2 with the capsule split button, configurable launchers, settings page, and per-process icon memoization.
