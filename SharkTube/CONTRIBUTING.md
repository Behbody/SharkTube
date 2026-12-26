# Contributing to SharkTube

Thanks for helping improve SharkTube. Please open an issue before making a large change so the scope can be discussed.

## Development

1. Install [Bun](https://bun.sh/) and Git.
2. Copy `.env.example` to `.env` and set `SHARKORD_PLUGINS_PATH` if you want to test against a local Sharkord server.
3. Run `bun run setup` to clone and link the current Sharkord SDK and plugin builder.
4. Run `bun run build` to create a release build.

## Pull requests

- Keep changes focused and explain the user-visible effect.
- Include reproduction steps for bug fixes.
- Test playback, pause/resume, queue advancement, skip, stop, and plugin unload when changing the media pipeline.
- Do not commit `.env`, GitHub tokens, downloaded runtime binaries, `.repos/`, `node_modules/`, or `dist/`.
- Update `CHANGELOG.md` when changing user-visible behavior.

## Bug reports

Include SharkTube and Sharkord versions, server operating system/architecture, relevant logs with private URLs and tokens removed, and steps to reproduce the issue.
