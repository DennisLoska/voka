import { serveStatic } from "hono/bun";
import { createApp } from "./app.ts";
import { openDb, seedFromFileIfEmpty } from "./db.ts";

// Production entry (`start` script): serves /api/* plus the built SPA from dist/ on Bun.
interface BunServeRuntime {
  serve(o: {
    hostname: string;
    port: number;
    idleTimeout?: number;
    fetch: (req: Request, server: BunServer) => Response | Promise<Response>;
  }): BunServer;
}
interface BunServer {
  port: number;
  /** Overrides `idleTimeout` for one request; `0` disables it. */
  timeout(req: Request, seconds: number): void;
}
const runtime = globalThis as unknown as { Bun?: BunServeRuntime };
if (!runtime.Bun) {
  throw new Error("Voka server requires the Bun runtime (run with `bun server/main.ts`).");
}

const hostname = process.env.VOKA_HOST?.trim() || process.env.HOST?.trim() || "0.0.0.0";
const port = Number(process.env.VOKA_PORT?.trim() || process.env.PORT?.trim() || "3010");
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error("PORT/VOKA_PORT must be an integer from 0 to 65535");
}

const db = openDb(process.env.VOKA_DB_PATH);
const seedResult = seedFromFileIfEmpty(db, process.env.VOKA_SEED_PATH);
if (seedResult.seeded) {
  console.log(
    `voka: seeded ${seedResult.cardsAdded} cards across ${seedResult.domainsUpserted} domains`,
  );
} else if (seedResult.reason === "file_not_found") {
  console.warn(
    `voka: startup seed file not found (VOKA_SEED_PATH=${process.env.VOKA_SEED_PATH ?? "seed/initial-deck.json"}); starting with empty database`,
  );
}

const app = createApp(process.env, { db });
app.use("/*", serveStatic({ root: "./dist" }));
app.get("*", serveStatic({ path: "./dist/index.html" }));

// Bun's 10-second default idle timeout expires before the 15-second chat SSE heartbeat.
const server = runtime.Bun.serve({
  hostname,
  port,
  idleTimeout: 30,
  fetch(req, bunServer) {
    // An explicit reindex sends nothing until every card is embedded, which can take minutes.
    if (req.method === "POST" && new URL(req.url).pathname === "/api/graph/reindex") {
      bunServer.timeout(req, 0);
    }
    return app.fetch(req, bunServer);
  },
});
console.log(`voka listening on http://${hostname}:${server.port}`);
