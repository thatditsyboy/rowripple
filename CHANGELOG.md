# Changelog

Versions follow [Semantic Versioning](https://semver.org). Before 1.0, a minor version may change how a command works. The JSON format has [its own number](docs/json.md).

## Not released yet

- A [skill](skills/rowripple/SKILL.md) for Claude Code, Codex and other AI coding tools. It works with 0.1.1. The program is unchanged.

## 0.1.1 (December 2026)

- The README has a step by step guide, a moving demo and more pictures. The program itself is the same as 0.1.0.

## 0.1.0 (December 2026)

First version.

- `npx rowripple`: a live page that shows which rows changed in a local Postgres database or a SQLite file.
- `npx rowripple demo`: the same page on a small made-up shop.
- `npx rowripple run -- <command>`: the rows a command changed, for Postgres and SQLite, also as JSON.
- Every table that was not checked is named, with a reason.
- A hint when the same row seems to be added twice.
- A report as one HTML file, or as text for GitHub. Values stay hidden until you tick their column, and columns that look like secrets are marked.
- RowRipple leaves the last free Postgres connection to your app. `--use-last-connection` changes that.
- `--yes` takes the database that RowRipple finds, for scripts and AI coding tools.
- `npx rowripple limits`: what RowRipple can't see or promise.
