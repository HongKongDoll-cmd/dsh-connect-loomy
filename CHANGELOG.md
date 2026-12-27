# Changelog

All notable changes to `dsh-connect-loomy` will be documented in this file.

## [0.4.1] - 2026-12-27

### Fixed
- Synced 10 `@deepseek-ai/dsh-*` peer dependency specifiers in `pnpm-lock.yaml` with `package.json` (`>=0.1.7-rc.1`), fixing `pnpm install --frozen-lockfile` failures in CI and Release workflows since `v0.3.0`.
- Upgraded GitHub Actions workflows (`.github/workflows/ci.yml`, `.github/workflows/release.yml`) to Node.js 24-native major versions: `actions/checkout@v7`, `pnpm/action-setup@v6`, `actions/setup-node@v7`, and `softprops/action-gh-release@v3`.

## [0.4.0] - 2026-12-27

### Added
- **Loomy 2.0 official Workspace points & daily check-in sync**:
  - Integrated `GET https://loomy.xunfei.cn/api/workspace/auth/points-summary` (`X-Loomy-Client: loomy-desktop/2.0.0`, `token` header) to sync authoritative real-time `permanent`, `daily`, and `dailyCheckIn` activity snapshots (`status: 'available' | 'claimed' | 'inactive'`, `amount`, `businessDate`, `resetsAt`) without opening the Loomy desktop client.
  - Integrated `POST https://loomy.xunfei.cn/api/workspace/points/daily-check-in` (`{ businessDate }`) as the primary daily check-in endpoint, with post-claim summary re-read and legacy `POST /api/v1/points/first-login` fallback only when Workspace returns no activity snapshot.
  - Added server `resetsAt` timestamp rollover support to `LoomyCheckInStore`, persisting `activityStatus`, `activityAmount`, `resetsAt`, and `verificationRequired`.
  - Updated Settings card & composer popover UI to show live activity source badge (`官方实时` / `旧版接口`), official reset time, actionable reward button (`签到 +2,000`), `暂无活动` disabled state, and `需安全验证` warning badge.
  - Added unit tests covering Workspace-over-legacy override, `available → claimed` claim flow, `inactive` skipping, `FREE_REWARD_VERIFICATION_REQUIRED` handling, and `resetsAt` auto-reset.

### Fixed
- Fixed stale daily quota display (e.g. legacy v1 returning `dailyBalance: 5000` while official Loomy 2.0 activity is `2000`): `fetchCredits()` now queries Workspace summary and legacy ledger in parallel and always prefers live Workspace balances.
- Handled `FREE_REWARD_VERIFICATION_REQUIRED` cleanly without attempting to solve or bypass CAPTCHA verification.

## [0.3.1] - 2026-12-27

### Fixed
- Fixed manual token submission payload mismatch: `LoomyCard` now sends `{ token }` (instead of `{ session }`) to `POST /plugins/dsh-connect-loomy/auth/token`, matching the backend handler.
- Added backward-compatible fallback on `POST /plugins/dsh-connect-loomy/auth/token` to accept legacy `{ session }` payloads from cached client bundles.
- Added regression test coverage for `{ token }`, legacy `{ session }`, and empty (`400`) payloads in `tests/checkin.spec.ts`.

## [0.3.0] - 2026-12-27

### Added
- **Daily check-in & full credit sync**:
  - Added `LoomyUpstreamClient.checkIn()` calling Loomy's verified idempotent `POST /api/v1/points/first-login` endpoint to retrieve `alreadyProcessed`, `currentBalance`, `permanentBalance`, `dailyBalance`, `dailyQuota`, `dailyConsumed`, and server `dailyCycleDate`.
  - Added `LoomyCheckInStore` (`src/checkin.ts`) persisting non-sensitive per-account check-in state in `$DSH_HOME/loomy-vault/checkin-state.json` (`0600`) with automatic cross-day reset aligned to `Asia/Shanghai` (UTC+8) and server `dailyCycleDate`.
  - Added `POST /plugins/dsh-connect-loomy/accounts/check-in` supporting single-account check-in (`{ accountId }`) and rate-spaced batch check-in (`{ all: true }`), with duplicate in-flight guards, auto-skip for already-checked-in or disabled accounts, per-account error isolation, and immediate post-check-in balance refresh.
  - Added pool-wide `creditsSummary` (`totalAvailable`, `totalDaily`, `totalPermanent`, `checkedInCount`, `enabledCount`, `loadedCount`) to `/usage`.
  - Added per-account `签到` button, global `一键签到` button, check-in status badges, batch result summary banner (with failure reasons), daily quota/consumed display, and ledger source tags (`每日` / `永久` / `团队` with `balanceBefore → balanceAfter` tooltip) in both the settings card and the composer credits popover.
  - Added unit tests in `tests/checkin.spec.ts` covering date helpers, persistence & cross-day reset, upstream parsing, and single/batch check-in route error isolation.

### Fixed
- Sync and display complete credit breakdowns (`availableBalance`, `dailyBalance`, `balance`, `dailyQuota`, `dailyConsumed`, `dailyCycleDate`) and refresh balances promptly after model calls finish (debounced host-side refresh in `onPointsConsumed` plus client-side refresh when `lastPointsConsumed.at` updates).
- Fixed `LoomyUpstreamClient.claimDailyRewards()` pet-work snapshot parsing to match the live API schema (`config.version`, `config.tiers`, `status.rewardedTierIds`).
- Guarded `ComposerCredits` ledger source badge rendering against unknown future `consumeSource` values.

### Notes
- Verified live against `loomyad.xunfei.cn`: Loomy has no separate `/points/checkin` endpoint; daily quota refresh and check-in confirmation are handled via `POST /api/v1/points/first-login`. Actual deduction priority between `daily` and `permanent` pools is determined server-side by Loomy (each ledger row reflects the real `consumeSource` returned by the API).
- Includes existing `package.json` compatibility update (`engines.dsh >= 0.2.1` and open-ended DSH peer dependency ranges).

## [0.2.2] - 2026-12-04

### Fixed
- Map Loomy `内容太长了，请精简输入或开启新对话` (HTTP 400) to HTTP 413 (`request_too_large`) so DSH triggers automatic `/compact` instead of presenting a generic 400 the user cannot act on. Previously this error was only covered by the `请求有误` regex, so requests just over the gateway's ~2 MB limit surfaced as an unrecoverable `INVALID_REQUEST`.
- Lower `LOOMY_OVERSIZE_BYTES_THRESHOLD` from 3.5 MB to 2 MB, matching the measured Loomy gateway limit (`iflytek-spark-loomy-2` rejects payloads above ~2 MB with `内容太长` / `请求有误`).

## [0.2.1] - 2026-11-27

### Fixed
- Guard against Loomy upstream `400 UPSTREAM_ERROR` (`请求有误，请重试；若多次出现请更新应用版本`) by omitting sub-56x56px images (such as 32x32 icons in tool/session history), sanitizing empty `content` messages and empty `tool_calls` arguments, and adding a bounded single-shot image-stripped retry if Loomy still rejects an image-bearing payload with generic 400.
- Surface oversized (> 3.5 MB) generic 400 rejections as HTTP 413 (`request_too_large`) so DSH can trigger automatic compaction instead of repeating the error.
- Strip cross-provider unsigned `thinking` blocks in `Context` (and all historical `thinking` / `reasoning_content` when `dropAllThinking` compatibility mode is enabled), and send `loomy-version: 0.9.39` header.

## [0.2.0] - 2026-11-26

### Added
- WorkBuddy-aligned 5-tab settings & full-page UI (`Accounts`, `Models`, `Capabilities`, `Diagnostics`, `SDK`).
- Optional **Show Loomy in the sidebar** toggle with dedicated full-page route and "Back to conversation" navigation.
- Live per-model and batch availability/latency/TPS probing (`Probe`).
- Points redemption code support (`POST /api/v1/points/redemption-codes/redeem`).
- Compatibility mode toggle (`dropAllThinking`) forcing `reasoning_effort: none` and `enable_thinking: false`.
- Repository publishing hygiene: 128px PNG icon, privacy policy, GitHub CI & Release tarball workflows, PII scanner, and `awesome-dsh-plugin` submission template.

### Fixed
- Primary button contrast in DSH dark themes and non-overlapping section tabs.
- Immediate persistence of local settings overrides alongside DSH host settings service.

## [0.1.0] - 2026-11-26

### Added
- Initial release integrating iFlyTek Loomy models into DeepSeek Harness.
- Standalone WeChat QR login (with SMS phone-binding fallback), SMS login, manual token entry, and local Loomy Desktop session auto-discovery.
- Multi-account vault (`$DSH_HOME/loomy-vault/accounts.json`) and automatic same-model failover across accounts on `100002`, `429`, credit exhaustion, or model unavailability.
- Composer credits pill with one-click primary account switching.
