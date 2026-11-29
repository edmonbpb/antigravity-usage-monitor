import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdtempSync, rmSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createLocalConversationFileSnapshot } from '../backend/local-conversation-file-snapshot.mjs';
import { computeSqliteWalSig } from '../backend/sqlite-client.mjs';

function mockSnapshot() {
  const dir = join(tmpdir(), 'conversation-file-snapshot-mock');
  const db = join(dir, 'session.db');
  const wal = `${db}-wal`;
  const files = new Map([
    [dir, { dev: 1, ino: 1, birthtimeMs: 1 }],
    [db, { size: 4096, mtimeMs: 10 }],
    [wal, { size: 0, mtimeMs: 20 }],
  ]);
  const statPaths = [];
  const watchers = [];
  let now = 1_000;
  const snapshot = createLocalConversationFileSnapshot({
    statSyncFn(path) {
      statPaths.push(path);
      return files.get(path);
    },
    watchFn(path, options, onChange) {
      assert.equal(path, dir);
      assert.equal(options.persistent, false);
      const watcher = new EventEmitter();
      watcher.on('change', onChange);
      watcher.close = () => { watcher.closed = true; };
      watchers.push(watcher);
      return watcher;
    },
    nowMs: () => now,
  });
  const dirs = new Set([dir]);
  snapshot.updateDirectories(dirs);
  statPaths.length = 0;
  return {
    dir, dirs, db, wal, files, snapshot, statPaths, watchers,
    advance: (ms) => { now += ms; },
    walInfo: (statSyncFn = snapshot.read) => computeSqliteWalSig(db, { statSyncFn }),
  };
}

test('file snapshot shares warm reads and invalidates only the DB or WAL named by the watcher', () => {
  const f = mockSnapshot();
  const initial = f.walInfo();
  assert.deepEqual(f.walInfo(), initial);
  assert.deepEqual(f.statPaths.splice(0), [f.db, f.wal]);

  f.files.set(f.wal, { size: 1024, mtimeMs: 30 });
  f.watchers[0].emit('change', 'change', 'session.db-wal');
  const written = f.walInfo();
  assert.notEqual(written.sig, initial.sig);
  assert.equal(written.mtimeMs, 30);
  assert.deepEqual(f.statPaths.splice(0), [f.wal]);

  f.files.delete(f.wal);
  f.watchers[0].emit('change', 'rename', 'session.db-wal');
  assert.deepEqual(f.walInfo(), initial);
  f.files.set(f.wal, { size: 2048, mtimeMs: 40 });
  assert.equal(f.walInfo().mtimeMs, 40);
  assert.deepEqual(f.statPaths, [f.wal, f.wal]);
});

test('fresh reads bypass cached stats and an unnamed or missed event cannot permanently hide updates', () => {
  const f = mockSnapshot();
  const initial = f.walInfo();
  f.files.set(f.db, { size: 8192, mtimeMs: 30 });
  assert.deepEqual(f.walInfo(), initial);
  assert.equal(f.walInfo(f.snapshot.readFresh).mtimeMs, 30);
  assert.equal(f.walInfo().mtimeMs, 30);

  f.files.set(f.db, { size: 8192, mtimeMs: 40 });
  f.watchers[0].emit('change', 'rename', null);
  assert.equal(f.walInfo().mtimeMs, 40);

  f.files.set(f.db, { size: 12_288, mtimeMs: 50 });
  f.advance(29_999);
  assert.equal(f.walInfo().mtimeMs, 40);
  f.advance(1);
  assert.equal(f.walInfo().mtimeMs, 50);
});

test('watcher loss, directory replacement and removal discard stale file stats', () => {
  const f = mockSnapshot();
  assert.equal(f.walInfo().mtimeMs, 10);
  f.watchers[0].emit('error', new Error('watch lost'));
  assert.equal(f.watchers[0].closed, true);
  f.files.set(f.db, { size: 8192, mtimeMs: 30 });
  assert.equal(f.walInfo().mtimeMs, 30);
  f.snapshot.updateDirectories(f.dirs);
  assert.equal(f.watchers.length, 1);
  f.advance(30_000);
  f.snapshot.updateDirectories(f.dirs);
  assert.equal(f.watchers.length, 2);
  assert.equal(f.walInfo().mtimeMs, 30);

  f.files.set(f.dir, { dev: 1, ino: 2, birthtimeMs: 2 });
  f.files.set(f.db, { size: 12_288, mtimeMs: 40 });
  f.snapshot.updateDirectories(f.dirs);
  assert.equal(f.watchers[1].closed, true);
  assert.equal(f.walInfo().mtimeMs, 40);

  f.snapshot.updateDirectories(new Set());
  assert.equal(f.watchers[2].closed, true);
  f.files.delete(f.db);
  assert.equal(f.walInfo().exists, false);
  f.snapshot.updateDirectories(f.dirs);
  f.snapshot.clear();
  assert.equal(f.watchers[3].closed, true);
});

test('native watcher reports a WAL creation, append and deletion without touching the main DB', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-file-snapshot-'));
  const db = join(dir, 'session.db');
  const wal = `${db}-wal`;
  writeFileSync(db, 'main database');
  const names = [];
  const snapshot = createLocalConversationFileSnapshot({
    watchFn: (path, options, onChange) => watch(path, options, (event, name) => {
      onChange(event, name);
      names.push(name);
    }),
  });
  t.after(() => {
    snapshot.clear();
    rmSync(dir, { recursive: true, force: true });
  });
  snapshot.updateDirectories(new Set([dir]));
  const read = () => computeSqliteWalSig(db, { statSyncFn: snapshot.read });
  async function waitForWalChange() {
    for (let i = 0; i < 200 && !names.includes('session.db-wal'); i++) await delay(10);
    assert.ok(names.includes('session.db-wal'), 'native WAL event arrived');
    names.length = 0;
  }

  const initial = read();
  writeFileSync(wal, 'WAL entry');
  await waitForWalChange();
  const created = read();
  assert.notEqual(created.sig, initial.sig);
  appendFileSync(wal, 'another entry');
  await waitForWalChange();
  assert.notEqual(read().sig, created.sig);
  unlinkSync(wal);
  await waitForWalChange();
  assert.deepEqual(read(), initial);
});

test('darwin defaults to direct statSync without FSEvents watcher caching', () => {
  const dir = join(tmpdir(), 'conversation-file-snapshot-darwin');
  const db = join(dir, 'session.db');
  const files = new Map([
    [dir, { dev: 1, ino: 1, birthtimeMs: 1 }],
    [db, { size: 4096, mtimeMs: 10 }],
  ]);
  const snapshot = createLocalConversationFileSnapshot({
    platform: 'darwin',
    statSyncFn: (path) => files.get(path),
  });
  assert.equal(snapshot.updateDirectories(new Set([dir])), false);
  assert.equal(snapshot.read(db).mtimeMs, 10);
  files.set(db, { size: 8192, mtimeMs: 25 });
  assert.equal(snapshot.read(db).mtimeMs, 25);
});
