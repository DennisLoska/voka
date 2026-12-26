import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ValidationError, openDb, upsertDeck } from "../server/db.ts";

export interface UpsertCliSummary {
  domainsUpserted: number;
  cardsAdded: number;
  cardsUpdated: number;
}

export function upsertDeckFile(filePath: string, dbPath?: string): UpsertCliSummary {
  const resolvedPath = resolve(filePath);
  if (!existsSync(resolvedPath)) {
    throw new Error(`Deck file not found: ${resolvedPath}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolvedPath, "utf8"));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ValidationError(`Invalid JSON in ${filePath}: ${detail}`);
  }

  const record =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;

  const source =
    record && typeof record.source === "string" && record.source.trim()
      ? record.source.trim()
      : filePath;
  const summary =
    record && typeof record.summary === "string" && record.summary.trim()
      ? record.summary.trim()
      : `CLI upsert from ${basename(resolvedPath)}`;

  const db = openDb(dbPath);
  try {
    const result = upsertDeck(db, parsed, {
      recordRun: true,
      source,
      summary,
    });
    return {
      domainsUpserted: result.domainsUpserted,
      cardsAdded: result.cardsAdded,
      cardsUpdated: result.cardsUpdated,
    };
  } finally {
    db.close();
  }
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const fileArg = process.argv[2];
  if (!fileArg) {
    console.error("Usage: bun run scripts/upsert-cards.ts <path/to/deck.json>");
    process.exit(1);
  }

  try {
    const summary = upsertDeckFile(fileArg, process.env.VOCA_DB_PATH);
    console.log(JSON.stringify(summary));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Error: ${message}`);
    process.exit(1);
  }
}
