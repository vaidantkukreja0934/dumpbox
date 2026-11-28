import { describe, it, expect } from 'vitest';
import { createDeviceQueue } from '../src/device-queue.js';

const file = (name, size) => ({ name, size, lastModified: 1 });

describe('This-Device upload queue', () => {
  it('accepts only files with a size and queues them in selection order', () => {
    const q = createDeviceQueue();
    const items = q.add([file('a.txt', 10), file('b.txt', 20), null, { name: 'no-size' }]);
    expect(items).toHaveLength(2);
    expect(items.map(i => i.name)).toEqual(['a.txt', 'b.txt']);
    expect(items.every(i => i.status === 'queued' && i.pct === 0 && i.id === null && i.err === '')).toBe(true);
    expect(items[0].key).toBeLessThan(items[1].key);
  });

  it('promotes exactly the oldest queued item and does not double-pick', () => {
    const q = createDeviceQueue();
    q.add([file('a', 1), file('b', 1)]);
    expect(q.next().name).toBe('a');
    q.patch(q.next().key, { status: 'uploading' });
    expect(q.next().name).toBe('b');
    expect(q.next().key).not.toBe(q.snapshot()[0].key);
  });

  it('advances after success and leaves later files queued', () => {
    const q = createDeviceQueue();
    q.add([file('a', 1), file('b', 1), file('c', 1)]);
    q.patch(q.next().key, { status: 'done', pct: 100, id: 41 });
    expect(q.snapshot()[0].status).toBe('done');
    expect(q.next().name).toBe('b');
    q.patch(q.next().key, { status: 'done', pct: 100, id: 42 });
    expect(q.next().name).toBe('c');
    expect(q.snapshot().filter(i => i.status === 'queued')).toHaveLength(1);
  });

  it('retry returns an item to the queued pool', () => {
    const q = createDeviceQueue();
    q.add([file('a', 1)]);
    const key = q.next().key;
    q.patch(key, { status: 'error', err: 'Network error' });
    expect(q.next()).toBeNull();
    q.patch(key, { status: 'queued' });
    expect(q.next().key).toBe(key);
  });

  it('cancellation marks the item and never reports it done', () => {
    const q = createDeviceQueue();
    q.add([file('a', 1)]);
    const key = q.next().key;
    q.patch(key, { status: 'cancelled' });
    const item = q.snapshot().find(i => i.key === key);
    expect(item.status).toBe('cancelled');
    expect(item.id).toBeNull();
    expect(q.next()).toBeNull();
  });

  it('failure does not block the remaining eligible files', () => {
    const q = createDeviceQueue();
    q.add([file('a', 1), file('b', 1), file('c', 1)]);
    q.patch(q.next().key, { status: 'error', err: 'expired' });
    expect(q.next().name).toBe('b');
    q.patch(q.next().key, { status: 'done', pct: 100, id: 7 });
    expect(q.next().name).toBe('c');
  });

  it('clear wipes the queue and a fresh add starts from scratch', () => {
    const q = createDeviceQueue();
    q.add([file('a', 1), file('b', 1)]);
    expect(q.clear()).toHaveLength(0);
    const items = q.add([file('c', 1)]);
    expect(items).toHaveLength(1);
    expect(items[0].name).toBe('c');
  });
});
