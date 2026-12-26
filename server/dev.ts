import type { Database } from "bun:sqlite";
import { createApp } from "./app.ts";
import { openDb, seedFromFileIfEmpty } from "./db.ts";

// Entry for @hono/vite-dev-server (`dev` script); handles /api/* only.
// Reuse a single SQLite handle across Vite HMR reloads to avoid leaking file descriptors.
const devGlobal = globalThis as unknown as { __vocaDevDb?: Database; __vocaDevDbPath?: string };
const dbPath = process.env.VOCA_DB_PATH?.trim() || "data/voca.sqlite";

if (!devGlobal.__vocaDevDb || devGlobal.__vocaDevDbPath !== dbPath) {
  devGlobal.__vocaDevDb?.close();
  const db = openDb(dbPath);
  seedFromFileIfEmpty(db, process.env.VOCA_SEED_PATH);
  devGlobal.__vocaDevDb = db;
  devGlobal.__vocaDevDbPath = dbPath;
}

export default createApp(process.env, { db: devGlobal.__vocaDevDb });
