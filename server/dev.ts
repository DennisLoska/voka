import type { Database } from "bun:sqlite";
import { createApp } from "./app.ts";
import { openDb, seedFromFileIfEmpty } from "./db.ts";

// Entry for @hono/vite-dev-server (`dev` script); handles /api/* only.
// Reuse a single SQLite handle across Vite HMR reloads to avoid leaking file descriptors.
const devGlobal = globalThis as unknown as { __vokaDevDb?: Database; __vokaDevDbPath?: string };
const dbPath = process.env.VOKA_DB_PATH?.trim() || "data/voka.sqlite";

if (!devGlobal.__vokaDevDb || devGlobal.__vokaDevDbPath !== dbPath) {
  devGlobal.__vokaDevDb?.close();
  const db = openDb(dbPath);
  seedFromFileIfEmpty(db, process.env.VOKA_SEED_PATH);
  devGlobal.__vokaDevDb = db;
  devGlobal.__vokaDevDbPath = dbPath;
}

export default createApp(process.env, { db: devGlobal.__vokaDevDb });
