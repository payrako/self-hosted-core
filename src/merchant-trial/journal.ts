import { DatabaseSync } from "node:sqlite";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Journal, State } from "./trial";

// Single local merchant, independent volume. Nothing here is readable by a
// sandbox API, worker, emulator, fixture import or database restore.
export class LocalJournal implements Journal {
  private readonly db: DatabaseSync;
  constructor(
    file: string,
    private readonly key: Buffer,
  ) {
    if (key.length !== 32) throw Error("invalid_key");
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA synchronous=FULL;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS vault (id INTEGER PRIMARY KEY CHECK (id=1),revision INTEGER NOT NULL,box BLOB);
      INSERT OR IGNORE INTO vault(id,revision) VALUES(1,0);
      CREATE TABLE IF NOT EXISTS audit (revision INTEGER PRIMARY KEY, event TEXT NOT NULL,at INTEGER NOT NULL);
    `);
    this.load();
  }
  private scope(revision: number) {
    return Buffer.from("payrako/merchant-trial/v1/" + revision);
  }
  load() {
    const row = this.db
      .prepare("SELECT revision,box FROM vault WHERE id=1")
      .get()!;
    const revision = Number(row.revision);
    if (revision === 0) return { revision, state: {} as State };
    const data = Buffer.from(row.box as Uint8Array);
    const cipher = createDecipheriv(
      "aes-256-gcm",
      this.key,
      data.subarray(0, 12),
    );
    cipher.setAAD(this.scope(revision));
    cipher.setAuthTag(data.subarray(12, 28));
    const state = JSON.parse(
      Buffer.concat([
        cipher.update(data.subarray(28)),
        cipher.final(),
      ]).toString(),
    ) as State;
    return { revision, state };
  }
  save(revision: number, state: State, event: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(this.scope(revision + 1));
    const data = Buffer.concat([
      cipher.update(JSON.stringify(state)),
      cipher.final(),
    ]);
    const box = Buffer.concat([iv, cipher.getAuthTag(), data]);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const updated = this.db
        .prepare(
          "UPDATE vault SET revision=revision+1,box=? WHERE id=1 AND revision=?",
        )
        .run(box, revision);
      if (updated.changes !== 1) throw Error("stale_write");
      this.db
        .prepare("INSERT INTO audit(revision,event,at) VALUES(?,?,?)")
        .run(revision + 1, event, Date.now());
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  close() {
    this.db.close();
  }
}
