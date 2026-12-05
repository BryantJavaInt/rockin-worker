// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Bryant Giorgini

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS, migrate } from './migrations.js';

const userVersion = (db: DatabaseSync) =>
  (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;

describe('migrations', () => {
  it('brings a fresh database to the latest version and is idempotent', () => {
    const db = new DatabaseSync(':memory:');

    migrate(db);
    migrate(db);

    expect(userVersion(db)).toBe(MIGRATIONS.length);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    expect(tables.map((t) => t.name)).toEqual(
      expect.arrayContaining(['repos', 'notion_pages', 'sync_state']),
    );
  });

  it('adopts a pre-versioning database without losing its data', () => {
    // The schema and rows exactly as written by the original, un-versioned worker.
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE repos (id INTEGER PRIMARY KEY, name TEXT NOT NULL, stars INTEGER NOT NULL, syncedAt TEXT NOT NULL);
      CREATE TABLE sync_state (source TEXT PRIMARY KEY, lastSyncAt TEXT NOT NULL);
      INSERT INTO repos (id, name, stars, syncedAt) VALUES (1, 'legacy-repo', 7, '2026-01-01T00:00:00Z');
      INSERT INTO sync_state VALUES ('github', '2026-01-01T00:00:00Z');
    `);

    migrate(db);

    expect(db.prepare('SELECT name FROM repos WHERE id = 1').get()).toMatchObject({
      name: 'legacy-repo',
    });
    expect(db.prepare('SELECT watermark FROM sync_state').get()).toMatchObject({
      watermark: '2026-01-01T00:00:00Z',
    });
  });

  it('lets a second process starting at the same time skip what the first one applied', async () => {
    // Two processes sharing one database file (a worker and an MCP server after an upgrade) both
    // open it while it is one version behind. The other process holds the write lock and is
    // applying the last migration when this one calls migrate().
    const dir = mkdtempSync(path.join(tmpdir(), 'rockin-migrate-'));
    const file = path.join(dir, 'race.db');
    const last = MIGRATIONS.length - 1;

    const setup = new DatabaseSync(file);
    setup.exec('PRAGMA journal_mode = WAL');
    for (const sql of MIGRATIONS.slice(0, last)) setup.exec(sql);
    setup.exec(`PRAGMA user_version = ${last}`);
    setup.close();

    const other = new Worker(
      `
      const { parentPort, workerData } = require('node:worker_threads');
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(workerData.file);
      db.exec('BEGIN IMMEDIATE');
      parentPort.postMessage('locked');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
      db.exec(workerData.sql);
      db.exec('PRAGMA user_version = ' + workerData.version);
      db.exec('COMMIT');
      db.close();
      `,
      { eval: true, workerData: { file, sql: MIGRATIONS[last], version: MIGRATIONS.length } },
    );
    const exited = new Promise((resolve) => other.once('exit', resolve));
    await new Promise((resolve) => other.once('message', resolve));

    const db = new DatabaseSync(file);
    db.exec('PRAGMA busy_timeout = 5000');
    try {
      expect(() => migrate(db)).not.toThrow();
      expect(userVersion(db)).toBe(MIGRATIONS.length);
    } finally {
      db.close();
      await exited;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to run against a schema newer than this build understands', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);

    expect(() => migrate(db)).toThrow(/newer schema/);
  });
});
