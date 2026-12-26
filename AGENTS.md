# Voca - Agent Guide

Voca is a personal, mobile-friendly spaced-repetition (FSRS / Anki-style) vocabulary and concept mastery web app built with SolidJS, Hono, Bun SQLite (`bun:sqlite`), and `@pelen/kit@0.6.0`.

## Key Conventions

- For `@pelen/kit` APIs and conventions, check `node_modules/@pelen/kit/skills/*/SKILL.md`.
- Always reuse `@pelen/kit/ui` primitives, themes, and layout components before writing custom CSS/HTML.
- Never output the emdash character (U+2014) anywhere (code, UI copy, docs, commit messages).
- Runtime & package manager: `bun` (`bun:sqlite` for persistence).
- Database path: `process.env.VOCA_DB_PATH || "data/voca.sqlite"` (gitignored; tests use `:memory:` or temp files).
- Production port: `PORT=3010` bound to `0.0.0.0` (Tailscale URL: `http://100.79.86.17:3010`).

## Verification

Before opening or merging any PR:
```sh
bun run typecheck && bun test && bun run build
```
