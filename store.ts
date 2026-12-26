// Where state lives. With DATABASE_URL: Postgres, which survives sleeps and redeploys.
// Without it: one JSON file per document in DATA_DIR, which hosts like Render's free tier wipe.
import { SQL } from "bun";
import fs from "node:fs";
import path from "node:path";

export interface Store {
  kind: "postgres" | "file";
  /** Null when nothing was saved yet. Throws when the store can't be read: never treat that as empty. */
  load(id: string): Promise<string | null>;
  save(id: string, json: string): Promise<void>;
}

export function fileStore(dir: string): Store {
  const file = (id: string) => path.join(dir, `${id}.json`);
  return {
    kind: "file",
    async load(id) {
      return fs.existsSync(file(id)) ? fs.readFileSync(file(id), "utf8") : null;
    },
    async save(id, json) {
      fs.mkdirSync(dir, { recursive: true });
      // Write then rename, so a crash mid-write can't destroy the API keys.
      fs.writeFileSync(`${file(id)}.tmp`, json, "utf8");
      fs.renameSync(`${file(id)}.tmp`, file(id));
    },
  };
}

export async function postgresStore(databaseUrl: string): Promise<Store> {
  const url = new URL(databaseUrl);
  url.searchParams.delete("channel_binding"); // in Neon's copied URL; a libpq-only option
  const sql = new SQL(url.toString(), {
    max: 1,
    idleTimeout: 30, // let the database go to sleep too
    connectionTimeout: 15,
    prepare: false, // pooled connections (pgbouncer) can't rely on named statements
  });
  await sql`CREATE TABLE IF NOT EXISTS app_state (id text PRIMARY KEY, data text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`;
  return {
    kind: "postgres",
    async load(id) {
      const rows = await sql`SELECT data FROM app_state WHERE id = ${id}`;
      return rows[0]?.data ?? null;
    },
    async save(id, json) {
      await sql`INSERT INTO app_state (id, data) VALUES (${id}, ${json})
        ON CONFLICT (id) DO UPDATE SET data = excluded.data, updated_at = now()`;
    },
  };
}
