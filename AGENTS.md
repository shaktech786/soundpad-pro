# Prelive Deck (repo `soundpad-pro`)

Windows Electron soundboard for streamers, driven by a gamepad, with a Next.js 14 UI. npm, Node 20 in CI.

## Commands

| Command | What it does |
|---|---|
| `npm run verify` | The full gate: `verify:push`, action pin check, `test`, `build` |
| `npm run verify:push` | `typecheck` only. This repo has no linter |
| `npm run typecheck` | Same as `npm run type-check` (`tsc --noEmit`) |
| `npm test` | Vitest, once |
| `npm run build` | `next build`, a static export to `out/` |
| `npm run dev` | Next on port 3005 plus Electron |
| `npm run build:win` | Windows installer with electron-builder. Windows only, not part of `verify` |

## Layout

- `main/`: Electron main process, plain JavaScript. `main/index.js` is the entry.
- `pages/`, `components/`, `contexts/`, `hooks/`, `utils/`, `types/`: the renderer.
- `__tests__/` and `test/setup.ts`: Vitest. `scripts/`: setup and CI scripts. `docs/`: integration notes.

## Hazards

- `typecheck` does not cover `main/`, `__tests__/` or `test/`. Tests are the only check on the main process.
- Some tests assume Windows paths. On macOS, 16 tests in 4 files fail, so `verify` stops there.
  CI on Windows is the verdict.
- `npm ci` runs `electron-rebuild` for the native `audify` module, so it needs a C++ toolchain.
- CI builds on `windows-2022`. A newer Windows image could not rebuild the native modules.
- CI also packages the app and checks that closing the window keeps it running. A file missing from the
  package only fails there.
- The `release.yml` workflow publishes to installed users. Do not run it unless asked.
- Installed clients still update from this repo's releases. Read the comments in `release.yml` before
  changing the installer name or the update feed.
- The local server on port 3006 binds to loopback only. Keep it that way.
- The repo is public. Commit no secrets.
