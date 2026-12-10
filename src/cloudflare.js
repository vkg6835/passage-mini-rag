import { DurableObject } from "cloudflare:workers";
export { default } from "./worker.js";

const retentionMs = 24 * 60 * 60 * 1000;
const norm = (v) => Math.sqrt(v.reduce((sum, n) => sum + n * n, 0)) || 1;

// One SQLite database per immutable document namespace provides read-after-write search.
export class RecentIndex extends DurableObject {
  async stage(records) {
    const sql = this.ctx.storage.sql;
    await this.ctx.storage.setAlarm(Date.now() + retentionMs);
    this.ctx.storage.transactionSync(() => {
      sql.exec(`CREATE TABLE IF NOT EXISTS passages (
        position INTEGER PRIMARY KEY, metadata TEXT NOT NULL,
        embedding TEXT NOT NULL, norm REAL NOT NULL
      )`);
      for (const item of records) {
        sql.exec(
          "INSERT OR REPLACE INTO passages (position, metadata, embedding, norm) VALUES (?, ?, ?, ?)",
          item.metadata.position,
          JSON.stringify(item.metadata),
          JSON.stringify(item.values),
          norm(item.values),
        );
      }
    });
  }

  count() {
    const sql = this.ctx.storage.sql;
    const table = sql
      .exec("SELECT name FROM sqlite_schema WHERE name = 'passages'")
      .toArray();
    return table.length
      ? Number(sql.exec("SELECT COUNT(*) AS n FROM passages").one().n)
      : 0;
  }

  search(vector, k) {
    if (!this.count()) return [];
    const rows = this.ctx.storage.sql.exec(
      `WITH query_vector AS MATERIALIZED (
         SELECT key AS dim, value AS weight FROM json_each(?)
       )
       SELECT p.metadata, SUM(component.value * q.weight) / (p.norm * ?) AS score
       FROM passages AS p
       JOIN json_each(p.embedding) AS component
       JOIN query_vector AS q ON q.dim = component.key
       GROUP BY p.position ORDER BY score DESC, p.position ASC LIMIT ?`,
      JSON.stringify(vector),
      norm(vector),
      k,
    );
    return rows
      .toArray()
      .map((row) => ({ metadata: JSON.parse(row.metadata), score: row.score }));
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}
