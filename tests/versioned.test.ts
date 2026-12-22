/** ETag / If-Match conditional writes (i2mint/zodal#118). */
import { describe, it, expect } from 'vitest';
import { createHttpProvider, WriteConflictError } from '../src/index.js';

/** A REST backend that versions items with ETags and honours If-Match. */
function etagBackend(seed: Record<string, Record<string, unknown>>) {
  const items = new Map(Object.entries(seed).map(([k, v]) => [k, { ...v }]));
  const versions = new Map([...items.keys()].map((k) => [k, 1]));
  const etag = (id: string) => `"v${versions.get(id)}"`;
  const calls: { method: string; ifMatch: string | null }[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    calls.push({ method, ifMatch: headers.get('If-Match') });
    const id = decodeURIComponent(url.split('/').pop()!);
    if (!items.has(id)) return new Response('gone', { status: 404, statusText: 'Not Found' });
    const ifMatch = headers.get('If-Match');
    if (ifMatch && ifMatch !== etag(id)) return new Response('stale', { status: 412, statusText: 'Precondition Failed' });
    if (method === 'GET') return new Response(JSON.stringify(items.get(id)), { status: 200, headers: { ETag: etag(id) } });
    if (method === 'PATCH') {
      items.set(id, { ...items.get(id)!, ...JSON.parse(String(init!.body)) });
      versions.set(id, versions.get(id)! + 1);
      return new Response(JSON.stringify(items.get(id)), { status: 200, headers: { ETag: etag(id) } });
    }
    if (method === 'DELETE') {
      items.delete(id);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 405 });
  };
  return { fetch, items, calls };
}

describe('createHttpProvider({ versioned: true })', () => {
  it('reads ETags, writes with If-Match, and turns 412 into a WriteConflict', async () => {
    const backend = etagBackend({ doc: { id: 'doc', lock: null } });
    const p = createHttpProvider<{ id: string; lock: string | null }>({ baseUrl: '/api/docs', fetch: backend.fetch, versioned: true });
    expect((p.getCapabilities!() as any).versioned).toBe(true);
    const a = await p.getVersioned('doc');
    const b = await p.getVersioned('doc');
    expect(a.version).toBe('"v1"');
    const won = await p.updateIfVersion('doc', { lock: 'alice' }, a.version);
    expect(won).toEqual({ item: { id: 'doc', lock: 'alice' }, version: '"v2"' });
    const lost = await p.updateIfVersion('doc', { lock: 'bob' }, b.version).catch((e) => e);
    expect(lost).toBeInstanceOf(WriteConflictError);
    expect(lost.name).toBe('WriteConflict');
    expect(backend.items.get('doc')!.lock).toBe('alice');
    expect(backend.calls.filter((c) => c.method === 'PATCH').map((c) => c.ifMatch)).toEqual(['"v1"', '"v1"']);
    await expect(p.deleteIfVersion('doc', a.version)).rejects.toBeInstanceOf(WriteConflictError);
    await p.deleteIfVersion('doc', won.version);
    await expect(p.updateIfVersion('doc', { lock: 'x' }, won.version)).rejects.toBeInstanceOf(WriteConflictError);
  });
  it('is off by default (no methods, no capability) and refuses a backend without ETags', async () => {
    const plain = createHttpProvider({ baseUrl: '/x', fetch: async () => new Response('{"id":"1"}', { status: 200 }) });
    expect((plain as any).getVersioned).toBeUndefined();
    expect((plain.getCapabilities!() as any).versioned).toBeUndefined();
    const noEtag = createHttpProvider({ baseUrl: '/x', versioned: true, fetch: async () => new Response('{"id":"1"}', { status: 200 }) });
    await expect(noEtag.getVersioned('1')).rejects.toThrow(/no ETag/);
  });
});

describe('versioned writes, configured for a PUT store', () => {
  const put = (status: number, body: string, headers: Record<string, string> = {}) => {
    const calls: { method: string; ifMatch: string | null }[] = [];
    const fetch = async (_url: string, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      calls.push({ method: init?.method ?? 'GET', ifMatch: h.get('If-Match') });
      return new Response(body, { status, headers });
    };
    return { fetch, calls };
  };
  it('updateMethod: PUT reads, merges and sends the whole item: no field is lost, also in updateMany', async () => {
    const store = new Map<string, { id: string; a: number; b: number }>([['k', { id: 'k', a: 1, b: 1 }], ['j', { id: 'j', a: 1, b: 1 }]]);
    const calls: { method: string; ifMatch: string | null; body?: unknown }[] = [];
    const fetch = async (url: string, init?: RequestInit) => {
      const id = decodeURIComponent(url.split('/').pop()!);
      const method = init?.method ?? 'GET';
      const ifMatch = new Headers(init?.headers).get('If-Match');
      calls.push({ method, ifMatch, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
      if (method === 'PUT') { store.set(id, JSON.parse(String(init!.body))); return new Response(null, { status: 204, headers: { ETag: '"e2"' } }); }
      return new Response(JSON.stringify(store.get(id)), { status: 200, headers: { ETag: '"e1"' } });
    };
    const p = createHttpProvider<{ id: string; a: number; b: number }>({ baseUrl: '/store', fetch, versioned: true, updateMethod: 'PUT' });
    expect(await p.updateIfVersion('k', { a: 2 }, '"e1"')).toEqual({ item: { id: 'k', a: 2, b: 1 }, version: '"e1"' });
    await p.updateMany(['k', 'j'], { b: 9 });
    expect([...store.values()]).toEqual([{ id: 'k', a: 2, b: 9 }, { id: 'j', a: 1, b: 9 }]);
    expect(calls.filter((c) => c.method === 'PUT').map((c) => c.ifMatch)).toEqual(['"e1"', '"e1"', '"e1"']);
  });
  it('under PUT, a version that is no longer current is a conflict before anything is written', async () => {
    const calls: string[] = [];
    const fetch = async (_u: string, init?: RequestInit) => {
      calls.push(init?.method ?? 'GET');
      return new Response('{"id":"k","a":1}', { status: 200, headers: { ETag: '"e5"' } });
    };
    const p = createHttpProvider<{ id: string; a: number }>({ baseUrl: '/store', fetch, versioned: true, updateMethod: 'PUT' });
    const lost = await p.updateIfVersion('k', { a: 2 }, '"e1"').catch((e) => e);
    expect(lost).toBeInstanceOf(WriteConflictError);
    expect(lost.actual).toBe('"e5"');
    expect(calls).toEqual(['GET']);
  });
  it('a 412 body carrying the current etag becomes WriteConflictError.actual', async () => {
    const p = createHttpProvider({ baseUrl: '/store', fetch: put(412, JSON.stringify({ value: { id: 'k' }, etag: '"e9"' })).fetch, versioned: true });
    const lost = await p.updateIfVersion('k', {}, '"e1"').catch((e) => e);
    expect(lost).toBeInstanceOf(WriteConflictError);
    expect(lost.actual).toBe('"e9"');
  });
  it('an unreadable 412 body is still a conflict, and conflictVersion can read any shape', async () => {
    const html = createHttpProvider({ baseUrl: '/s', fetch: put(412, '<html>nope</html>').fetch, versioned: true });
    const lost = await html.updateIfVersion('k', {}, '1').catch((e) => e);
    expect(lost).toBeInstanceOf(WriteConflictError);
    expect(lost.actual).toBeUndefined();
    const custom = createHttpProvider({ baseUrl: '/s', fetch: put(412, 'current=7').fetch, versioned: true, conflictVersion: (_s, body) => body.split('=')[1] });
    expect(((await custom.deleteIfVersion('k', '1').catch((e) => e)) as WriteConflictError).actual).toBe('7');
    const bad = createHttpProvider({ baseUrl: '/s', fetch: put(412, 'x').fetch, versioned: true, conflictVersion: () => { throw new Error('mine'); } });
    await expect(bad.deleteIfVersion('k', '1')).rejects.toThrow('mine');
    for (const body of ['null', '[1]', '"s"', '{"etag":5}']) {
      const q = createHttpProvider({ baseUrl: '/s', fetch: put(412, body).fetch, versioned: true });
      expect(((await q.deleteIfVersion('k', '1').catch((e) => e)) as WriteConflictError).actual).toBeUndefined();
    }
  });
});

describe('PUT update without `versioned`: no lost update between two writers', () => {
  type Row = { id: string; a: number; b: number; updatedAt: number };
  /** An ETag store with PUT replace semantics; `beforePut` runs between a client's read and its write. */
  function etagStore(beforePut?: () => void) {
    let row: Row = { id: 'k', a: 1, b: 1, updatedAt: 0 };
    let rev = 1;
    const calls: { method: string; ifMatch: string | null }[] = [];
    const fetch = async (_url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const ifMatch = new Headers(init?.headers).get('If-Match');
      calls.push({ method, ifMatch });
      if (method === 'PUT') {
        beforePut?.();
        if (ifMatch !== null && ifMatch !== `"r${rev}"`) return new Response('stale', { status: 412 });
        row = { ...JSON.parse(String(init!.body)), updatedAt: ++rev * 10 };
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify(row), { status: 200, headers: { ETag: `"r${rev}"` } });
    };
    return { fetch, calls, read: () => row, write: (r: Partial<Row>) => { row = { ...row, ...r }; rev++; } };
  }

  it('sends If-Match whenever the read carried an ETag, versioned or not', async () => {
    const s = etagStore();
    const p = createHttpProvider<Row>({ baseUrl: '/s', fetch: s.fetch, updateMethod: 'PUT' });
    await p.update('k', { a: 2 });
    expect(s.calls.filter((c) => c.method === 'PUT').map((c) => c.ifMatch)).toEqual(['"r1"']);
  });

  it('two writers on different fields keep both edits: the loser re-reads and re-merges', async () => {
    let once = true;
    const s = etagStore(() => { if (once) { once = false; s.write({ b: 7 }); } }); // the other writer lands first
    const p = createHttpProvider<Row>({ baseUrl: '/s', fetch: s.fetch, updateMethod: 'PUT' });
    await p.update('k', { a: 2 });
    expect(s.read()).toMatchObject({ a: 2, b: 7 });
    expect(s.calls.filter((c) => c.method === 'PUT')).toHaveLength(2);
  });

  it('returns the item read back, with the fields the server set itself', async () => {
    const s = etagStore();
    const p = createHttpProvider<Row>({ baseUrl: '/s', fetch: s.fetch, updateMethod: 'PUT' });
    expect((await p.update('k', { a: 2 })).updatedAt).toBe(20);
  });

  it('gives up after conflictRetries and surfaces the 412', async () => {
    const s = etagStore(() => s.write({ b: Math.random() })); // someone always gets in first
    const p = createHttpProvider<Row>({ baseUrl: '/s', fetch: s.fetch, updateMethod: 'PUT', conflictRetries: 1 });
    const lost = await p.update('k', { a: 2 }).catch((e) => e);
    expect(lost).toBeInstanceOf(WriteConflictError); // what isWriteConflict from @zodal/store matches
    expect(s.calls.filter((c) => c.method === 'PUT')).toHaveLength(2);
  });

  it('retries three times by default (four PUTs), and updateMany re-merges each item', async () => {
    const s = etagStore(() => s.write({ b: Math.random() }));
    const p = createHttpProvider<Row>({ baseUrl: '/s', fetch: s.fetch, updateMethod: 'PUT' });
    await expect(p.update('k', { a: 2 })).rejects.toBeInstanceOf(WriteConflictError);
    expect(s.calls.filter((c) => c.method === 'PUT')).toHaveLength(4);
    let once = true;
    const s2 = etagStore(() => { if (once) { once = false; s2.write({ b: 5 }); } });
    const p2 = createHttpProvider<Row>({ baseUrl: '/s', fetch: s2.fetch, updateMethod: 'PUT' });
    await p2.updateMany(['k'], { a: 3 });
    expect(s2.read()).toMatchObject({ a: 3, b: 5 });
  });

  it('a weak ETag is not sent as If-Match (it could never match), so the write goes through', async () => {
    const calls: (string | null)[] = [];
    const fetch = async (_u: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        const m = new Headers(init.headers).get('If-Match');
        calls.push(m);
        return m ? new Response('no', { status: 412 }) : new Response(null, { status: 204 });
      }
      return new Response('{"id":"k","a":1,"b":1,"updatedAt":0}', { status: 200, headers: { ETag: 'W/"x"' } });
    };
    await createHttpProvider<Row>({ baseUrl: '/s', fetch, updateMethod: 'PUT' }).update('k', { a: 2 });
    expect(calls).toEqual([null]);
  });

  it('a 412 with no If-Match sent is not a race: no retry', async () => {
    let puts = 0;
    const fetch = async (_u: string, init?: RequestInit) => {
      if (init?.method === 'PUT') { puts++; return new Response('precondition', { status: 412 }); }
      return new Response('{"id":"k","a":1,"b":1,"updatedAt":0}', { status: 200 });
    };
    const err = await createHttpProvider<Row>({ baseUrl: '/s', fetch, updateMethod: 'PUT' }).update('k', { a: 2 }).catch((e) => e);
    expect(err.status).toBe(412);
    expect(puts).toBe(1);
  });

  it('the same ETag after a 412: stops at once, with the 412 itself', async () => {
    let puts = 0;
    const fetch = async (_u: string, init?: RequestInit) => {
      if (init?.method === 'PUT') { puts++; return new Response('no', { status: 412 }); }
      return new Response('{"id":"k","a":1,"b":1,"updatedAt":0}', { status: 200, headers: { ETag: '"same"' } });
    };
    const err = await createHttpProvider<Row>({ baseUrl: '/s', fetch, updateMethod: 'PUT' }).update('k', { a: 2 }).catch((e) => e);
    // Not known to be a lost race, so not a WriteConflictError: the server's own 412 comes through.
    expect(err).not.toBeInstanceOf(WriteConflictError);
    expect(err.status).toBe(412);
    expect(err.message).toContain("ifMatch: 'never'");
    expect(puts).toBe(1);
  });

  it('ifMatch: never is the way out for a server that sends a tag it does not honour on PUT', async () => {
    const calls: (string | null)[] = [];
    const fetch = async (_u: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        const m = new Headers(init.headers).get('If-Match');
        calls.push(m);
        return m ? new Response('no', { status: 412 }) : new Response(null, { status: 204 });
      }
      return new Response('{"id":"k","a":1,"b":1,"updatedAt":0}', { status: 200, headers: { ETag: '"a-gzip"' } });
    };
    await expect(createHttpProvider<Row>({ baseUrl: '/s', fetch, updateMethod: 'PUT' }).update('k', { a: 2 })).rejects.toMatchObject({ status: 412 });
    await createHttpProvider<Row>({ baseUrl: '/s', fetch, updateMethod: 'PUT', ifMatch: 'never' }).update('k', { a: 2 });
    expect(calls.at(-1)).toBeNull();
    expect(() => createHttpProvider({ baseUrl: '/s', ifMatch: 'always' as never })).toThrow(/ifMatch/);
  });

  it('with versioned, a weak tag is sent as read (the caller said the server honours If-Match)', async () => {
    const calls: (string | null)[] = [];
    const fetch = async (_u: string, init?: RequestInit) => {
      if (init?.method === 'PUT') { calls.push(new Headers(init.headers).get('If-Match')); return new Response(null, { status: 204 }); }
      return new Response('{"id":"k","a":1,"b":1,"updatedAt":0}', { status: 200, headers: { ETag: 'W/"x"' } });
    };
    await createHttpProvider<Row>({ baseUrl: '/s', fetch, updateMethod: 'PUT', versioned: true }).update('k', { a: 2 });
    expect(calls).toEqual(['W/"x"']);
  });

  it('the read after a 412 bypasses the HTTP cache', async () => {
    const caches: (string | undefined)[] = [];
    let once = true;
    const s = etagStore(() => { if (once) { once = false; s.write({ b: 7 }); } });
    const fetch = async (u: string, init?: RequestInit) => { if ((init?.method ?? 'GET') === 'GET') caches.push(init?.cache); return s.fetch(u, init); };
    await createHttpProvider<Row>({ baseUrl: '/s', fetch, updateMethod: 'PUT' }).update('k', { a: 2 });
    expect(caches.slice(0, 2)).toEqual([undefined, 'no-cache']);
  });

  it('a caller\'s stricter cache mode is kept for that read', async () => {
    for (const cache of ['no-store', 'reload'] as const) {
      const caches: (string | undefined)[] = [];
      let once = true;
      const s = etagStore(() => { if (once) { once = false; s.write({ b: 7 }); } });
      const fetch = async (u: string, init?: RequestInit) => { if ((init?.method ?? 'GET') === 'GET') caches.push(init?.cache); return s.fetch(u, init); };
      await createHttpProvider<Row>({ baseUrl: '/s', fetch, updateMethod: 'PUT', init: { cache } }).update('k', { a: 2 });
      expect(caches).toEqual([cache, cache, cache]);
    }
  });

  it('never writes without If-Match after a 412: a re-read with no usable ETag is a conflict', async () => {
    for (const second of [undefined, 'W/"r2"']) {
      const puts: (string | null)[] = [];
      const fetch = async (_u: string, init?: RequestInit) => {
        if (init?.method === 'PUT') {
          const m = new Headers(init.headers).get('If-Match');
          puts.push(m);
          return new Response(null, { status: m ? 412 : 204 });
        }
        const etag = puts.length ? second : '"r1"';
        return new Response('{"id":"k","a":1,"b":1,"updatedAt":0}', { status: 200, headers: etag ? { ETag: etag } : {} });
      };
      const err = await createHttpProvider<Row>({ baseUrl: '/s', fetch, updateMethod: 'PUT' }).update('k', { a: 2 }).catch((e) => e);
      expect(err).toBeInstanceOf(WriteConflictError);
      expect(err.expected).toBe('"r1"');
      expect(puts).toEqual(['"r1"']);
    }
  });

  it('an abort by the caller during the read-back rejects with its reason; one of the fetch\'s own does not', async () => {
    const run = (readBack: (stop: AbortController) => Response) => {
      const stop = new AbortController();
      let puts = 0;
      const fetch = async (_u: string, init?: RequestInit) => {
        if (init?.method === 'PUT') { puts++; return new Response(null, { status: 204 }); }
        return puts ? readBack(stop) : new Response('{"id":"k","a":1,"b":1,"updatedAt":0}', { status: 200 });
      };
      return createHttpProvider<Row>({ baseUrl: '/s', fetch, updateMethod: 'PUT', init: { signal: stop.signal } }).update('k', { a: 2 });
    };
    const reason = new Error('left the page');
    await expect(run((stop) => { stop.abort(reason); throw reason; })).rejects.toBe(reason);
    const cutOff = (stop: AbortController) => new Response(new ReadableStream({ pull(c) { stop.abort(reason); c.error(reason); } }), { status: 200 });
    await expect(run(cutOff)).rejects.toBe(reason);
    await expect(run(() => { throw new DOMException('timed out', 'AbortError'); })).resolves.toMatchObject({ a: 2, b: 1 });
  });

  it('a signal without `throwIfAborted` or `reason` (an older browser, a polyfill) works the same', async () => {
    const run = (aborted: boolean) => {
      const signal = { aborted: false } as unknown as AbortSignal;
      let puts = 0;
      const fetch = async (_u: string, init?: RequestInit) => {
        if (init?.method === 'PUT') { puts++; return new Response(null, { status: 204 }); }
        if (!puts) return new Response('{"id":"k","a":1,"b":1,"updatedAt":0}', { status: 200 });
        (signal as { aborted: boolean }).aborted = aborted;
        throw new DOMException('stopped', 'AbortError');
      };
      return createHttpProvider<Row>({ baseUrl: '/s', fetch, updateMethod: 'PUT', init: { signal } }).update('k', { a: 2 });
    };
    await expect(run(false)).resolves.toMatchObject({ a: 2, b: 1 });
    await expect(run(true)).rejects.toMatchObject({ name: 'AbortError', message: 'stopped' });
  });

  it('when the read-back fails for any reason after the write went through, the merged item sent is returned', async () => {
    for (const failure of [() => new Response('gone', { status: 404 }), () => { throw new TypeError('network down'); }]) {
      let puts = 0;
      const fetch = async (_u: string, init?: RequestInit) => {
        if (init?.method === 'PUT') { puts++; return new Response(null, { status: 204 }); }
        return puts ? failure() : new Response('{"id":"k","a":1,"b":1,"updatedAt":0}', { status: 200 });
      };
      const out = await createHttpProvider<Row>({ baseUrl: '/s', fetch, updateMethod: 'PUT' }).update('k', { a: 2 });
      expect(out).toMatchObject({ a: 2, b: 1 });
    }
  });

  it('refuses a conflictRetries that is not a whole number >= 0', () => {
    for (const bad of [-1, 1.5, NaN, Infinity]) {
      expect(() => createHttpProvider({ baseUrl: '/s', conflictRetries: bad, updateMethod: 'PUT' })).toThrow(/conflictRetries/);
    }
  });

  it('a store without ETags still works (no If-Match, last write wins as before)', async () => {
    const calls: (string | null)[] = [];
    const fetch = async (_u: string, init?: RequestInit) => {
      if (init?.method === 'PUT') { calls.push(new Headers(init.headers).get('If-Match')); return new Response(null, { status: 204 }); }
      return new Response('{"id":"k","a":1,"b":1,"updatedAt":0}', { status: 200 });
    };
    const p = createHttpProvider<Row>({ baseUrl: '/s', fetch, updateMethod: 'PUT' });
    await p.update('k', { a: 2 });
    expect(calls).toEqual([null]);
  });
});
