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
  /** Only with Postgres: what several copies of the app need to act as one. */
  shared?: Shared;
}

/** `period` is a UTC day (2026-12-28) or minute (2026-12-28T10:05). */
export interface Count {
  period: string;
  name: string;
  n: number;
}

export interface Shared {
  /** Checks both limits and counts the request in one atomic statement. 0 = unlimited. */
  take(
    name: string,
    at: { minute: string; day: string },
    limits: { rpm: number; rpd: number },
  ): Promise<{ refused: "minute" | "day" } | { usedToday: number }>;
  add(counts: Count[]): Promise<void>;
  /** Brings in history from before counters existed. Does nothing once there are any. */
  importOnce(counts: Count[]): Promise<void>;
  days(): Promise<Count[]>;
  prune(beforeDay: string, beforeMinute: string): Promise<void>;
  /** The document, or null while it is still at `version`. */
  changedSince(id: string, version: string): Promise<{ json: string; version: string } | null>;
  /** Read, change and write a document while no other copy can. Returns the new version. */
  update(id: string, change: (json: string | null) => string): Promise<string>;
  /** Saves `value` unless another copy already saved one. Returns the saved one. */
  saveOnce(id: string, value: string): Promise<string>;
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
    max: 5, // so limit checks don't queue behind saves
    idleTimeout: 30, // let the database go to sleep too
    connectionTimeout: 15,
    prepare: false, // pooled connections (pgbouncer) can't rely on named statements
  });
  await sql`CREATE TABLE IF NOT EXISTS app_state (id text PRIMARY KEY, data text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`;
  await sql`CREATE TABLE IF NOT EXISTS counters (period text, name text, n bigint NOT NULL, PRIMARY KEY (period, name))`;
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
    shared: {
      // The row lock taken by ON CONFLICT makes simultaneous requests queue, so one slot admits one.
      // Minute goes first: a slot wasted there on a day refusal doesn't matter, the reverse would.
      async take(name, at, { rpm, rpd }) {
        const [row] = await sql`
          WITH m AS (
            INSERT INTO counters AS c (period, name, n) VALUES (${at.minute}, ${name}, 1)
            ON CONFLICT (period, name) DO UPDATE SET n = c.n + 1
              WHERE ${rpm}::int = 0 OR c.n < ${rpm}::int
            RETURNING n
          ), d AS (
            INSERT INTO counters AS c (period, name, n)
            SELECT ${at.day}::text, ${name}::text, 1 WHERE EXISTS (SELECT 1 FROM m)
            ON CONFLICT (period, name) DO UPDATE SET n = c.n + 1
              WHERE ${rpd}::int = 0 OR c.n < ${rpd}::int
            RETURNING n
          )
          SELECT (SELECT n FROM m) AS minute, (SELECT n FROM d) AS day`;
        if (row.minute === null) return { refused: "minute" };
        if (row.day === null) return { refused: "day" };
        return { usedToday: Number(row.day) };
      },
      async add(counts) {
        // Sorted, so two copies saving at once lock rows in the same order and can't deadlock.
        await sql`INSERT INTO counters AS c (period, name, n)
          SELECT period, name, n FROM json_to_recordset(${JSON.stringify(counts)}::text::json)
            AS r(period text, name text, n bigint) ORDER BY period, name
          ON CONFLICT (period, name) DO UPDATE SET n = c.n + excluded.n`;
      },
      async importOnce(counts) {
        await sql`INSERT INTO counters (period, name, n)
          SELECT period, name, n FROM json_to_recordset(${JSON.stringify(counts)}::text::json)
            AS r(period text, name text, n bigint)
          WHERE NOT EXISTS (SELECT 1 FROM counters) ORDER BY period, name
          ON CONFLICT DO NOTHING`;
      },
      async days() {
        const rows = await sql`SELECT period, name, n FROM counters WHERE length(period) = 10`;
        return rows.map((r: Count) => ({ period: r.period, name: r.name, n: Number(r.n) }));
      },
      async prune(beforeDay, beforeMinute) {
        await sql`DELETE FROM counters WHERE period < ${beforeDay}
          OR (length(period) > 10 AND period < ${beforeMinute})`;
      },
      async changedSince(id, version) {
        const [row] = await sql`SELECT data, extract(epoch FROM updated_at)::text AS version
          FROM app_state WHERE id = ${id} AND extract(epoch FROM updated_at)::text <> ${version}`;
        return row ? { json: row.data, version: row.version } : null;
      },
      update(id, change) {
        return sql.begin(async (tx) => {
          // Unlike a row lock, this also works before the row exists.
          await tx`SELECT pg_advisory_xact_lock(hashtext(${id}))`;
          const [old] = await tx`SELECT data FROM app_state WHERE id = ${id}`;
          const [row] = await tx`INSERT INTO app_state (id, data, updated_at)
            VALUES (${id}, ${change(old?.data ?? null)}, clock_timestamp())
            ON CONFLICT (id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
            RETURNING extract(epoch FROM updated_at)::text AS version`;
          return row.version as string;
        });
      },
      async saveOnce(id, value) {
        await sql`INSERT INTO app_state (id, data) VALUES (${id}, ${value}) ON CONFLICT DO NOTHING`;
        const [row] = await sql`SELECT data FROM app_state WHERE id = ${id}`;
        return row.data;
      },
    },
  };
}
