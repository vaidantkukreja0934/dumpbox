// Reliable This-Device upload queue: a single synchronous source of truth
// (no React closure staleness), mirrored into React state by the caller.
export function createDeviceQueue() {
  let items = [];
  let seq = 0;
  const snapshot = () => items;
  return {
    add(files) {
      const added = (Array.from(files || []) || [])
        .filter(f => f && f.size != null)
        .map(f => ({ key: ++seq, name: f.name, size: f.size, file: f, status: 'queued', pct: 0, id: null, err: '' }));
      if (added.length) items = [...items, ...added];
      return snapshot();
    },
    patch(key, patch) {
      items = items.map(x => x.key === key ? { ...x, ...patch } : x);
      return snapshot();
    },
    next() {
      return items.find(x => x.status === 'queued') || null;
    },
    clear() {
      items = [];
      return snapshot();
    },
    snapshot
  };
}
