import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import { memoryAttachmentStore } from "@pelen/kit/chat/server";
import { aiSettingsFeature, chatFeature, createPelenServer } from "@pelen/kit/server";
import { openDb, seedFromFileIfEmpty } from "./db.ts";
import { createRouter, type AppEnv } from "./router.ts";
import { createVocaRoutes } from "./routes/voka.ts";

export interface CreateAppOptions {
  db?: Database;
  autoSeed?: boolean;
  seedPath?: string;
  now?: () => Date;
}

/** Builds the HTTP app: Voka REST routes and pelen routes under /api. Static files are added by server/main.ts in production. */
export function createApp(env: AppEnv, options: CreateAppOptions = {}): Hono {
  const db = options.db ?? openDb(env.VOKA_DB_PATH);
  if (!options.db && options.autoSeed !== false) {
    seedFromFileIfEmpty(db, options.seedPath, env);
  }

  const { router, mode } = createRouter(env);
  const pelen = createPelenServer({
    router,
    // Open by default: every caller is allowed. Before exposing publicly, add authorize.
    // Logs the error class only, never the message (it may echo provider responses).
    onError: (err, info) => console.error(`[pelen:${info.feature}]`, err instanceof Error ? err.name : "unknown"),
    health: { details: () => ({ mode }) },
    chat: chatFeature({
      system: "You are a concise, helpful assistant.",
      attachments: {
        principal: () => "default",
        store: memoryAttachmentStore(),
      },
    }),
    settings: aiSettingsFeature({ ladder: true }),
  });

  const app = new Hono();
  app.route("/api", createVocaRoutes(db, { now: options.now }));
  app.all("/api/*", (c) => pelen(c.req.raw));
  return app;
}
