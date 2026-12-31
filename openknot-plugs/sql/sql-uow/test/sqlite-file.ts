import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** A SQLite file with a schema, for one test. */
export function sqliteFile(schema = "") {
  const directory = mkdtempSync(join(tmpdir(), "openknot-sqlite-"));
  const path = join(directory, "app.db");
  const connect = () => new DatabaseSync(path, { timeout: 250 });
  const database = connect();
  database.exec(`pragma journal_mode = wal; ${schema}`);
  return {
    path,
    database,
    connect,
    rows: (sql: string) =>
      database
        .prepare(sql)
        .all()
        .map((row) => ({ ...row })),
    close() {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
