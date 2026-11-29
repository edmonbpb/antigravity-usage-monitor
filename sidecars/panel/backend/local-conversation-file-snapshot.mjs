/**
 * @fileoverview 复用各端 `conversations` 目录下的文件元数据，供本地会话扫描共享。
 */

import { statSync, watch } from 'node:fs';
import { basename, dirname } from 'node:path';

const LOCAL_FILE_RECHECK_MS = 30_000;
const MAX_LOCAL_FILE_STATS_PER_DIR = 4096;

export function createLocalConversationFileSnapshot({
  statSyncFn = statSync,
  platform = process.platform,
  // macOS FSEvents 存在异步启动与 ~50ms 批处理延迟，无法保证紧邻写入后的单轮扫描一致性，
  // 因此 darwin 默认走直接 statSync，仅在显式注入 watchFn（如单测）或 Windows/Linux 上启用。
  watchFn = platform !== 'darwin' && typeof watch === 'function' ? watch : null,
  nowMs = Date.now,
} = {}) {
  const roots = new Map();
  const filenameKey = platform === 'win32' ? (name) => name.toLowerCase() : (name) => name;
  const readDirect = (path) => statSyncFn(path, { throwIfNoEntry: false });

  function stopWatching(root) {
    const watcher = root.watcher;
    root.watcher = null;
    root.files.clear();
    watcher?.close();
  }

  function updateDirectories(dirs) {
    if (!watchFn) return false;
    for (const [dir, root] of roots) {
      if (!dirs.has(dir)) {
        stopWatching(root);
        roots.delete(dir);
      }
    }

    for (const dir of dirs) {
      let st;
      try {
        st = readDirect(dir);
      } catch {
        // 无法确认目录身份时，本轮直接读取会话文件。
      }
      const previous = roots.get(dir);
      if (!st || (!st.ino && !st.birthtimeMs)) {
        if (previous) stopWatching(previous);
        roots.delete(dir);
        continue;
      }
      const identity = `${st.dev}:${st.ino}:${st.birthtimeMs}`;
      const now = nowMs();
      if (previous?.identity === identity && (previous.watcher || now < previous.retryAtMs)) continue;
      if (previous) stopWatching(previous);

      const root = { identity, watcher: null, files: new Map(), retryAtMs: now + LOCAL_FILE_RECHECK_MS };
      roots.set(dir, root);
      try {
        const watcher = watchFn(dir, { persistent: false }, (_event, filename) => {
          if (root.watcher !== watcher) return;
          if (typeof filename === 'string' && filename) {
            root.files.delete(filenameKey(filename));
          } else {
            root.files.clear();
          }
        });
        root.watcher = watcher;
        const onWatchLost = () => {
          if (root.watcher !== watcher) return;
          root.retryAtMs = nowMs() + LOCAL_FILE_RECHECK_MS;
          stopWatching(root);
        };
        watcher.on('error', onWatchLost);
        watcher.on('close', onWatchLost);
      } catch {
        stopWatching(root);
      }
    }
    for (const root of roots.values()) {
      if (root.watcher) return true;
    }
    return false;
  }

  function read(path, fresh) {
    const root = roots.get(dirname(path));
    if (!root?.watcher) return readDirect(path);
    const name = filenameKey(basename(path));
    const cached = root.files.get(name);
    const now = nowMs();
    const age = now - (cached?.checkedAtMs ?? Infinity);
    if (!fresh && age >= 0 && age < LOCAL_FILE_RECHECK_MS) return cached.stat;

    // 定期重新核对，覆盖监听事件丢失的情况。瞬时读取失败不进入快照。
    root.files.delete(name);
    const st = readDirect(path);
    if (!st) return st;
    const stat = { mtimeMs: st.mtimeMs, size: st.size };
    if (root.files.size >= MAX_LOCAL_FILE_STATS_PER_DIR) {
      root.files.delete(root.files.keys().next().value);
    }
    root.files.set(name, { checkedAtMs: now, stat });
    return stat;
  }

  return {
    updateDirectories,
    read: (path) => read(path, false),
    readFresh: (path) => read(path, true),
    clear() {
      for (const root of roots.values()) stopWatching(root);
      roots.clear();
    },
  };
}
