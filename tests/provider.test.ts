/**
 * Tests for `createHttpProvider` — REST CRUD, query conventions, client-side fallback,
 * server-side delegation, and error reporting.
 *
 * Every test injects a mock `fetch`. The mock backend is dumb by default (it ignores
 * query params), so the fallback tests are non-vacuous: they assert BOTH that the result
 * is correct AND that the query string carried no filter/sort/page — i.e. the provider,
 * not the server, did the work. The delegation tests assert the mirror image.
 */

import { describe, it, expect, vi } from 'vitest';
import { createHttpProvider } from '../src/provider.js';
import { HttpError } from '../src/http.js';
import { createMockBackend, type Item } from './mock-backend.js';

const SEED: Item[] = [
  { id: 'a', name: 'Zebra', priority: 1 },
  { id: 'b', name: 'Alpha', priority: 3 },
  { id: 'c', name: 'Mango', priority: 5 },
];

function makeProvider(backend: ReturnType<typeof createMockBackend>, overrides = {}) {
  return createHttpProvider<Item>({
    baseUrl: '/api/items',
    fetch: backend.fetch,
    ...overrides,
  });
}

describe('createHttpProvider — CRUD', () => {
  it('creates via POST and round-trips via GET', async () => {
    const backend = createMockBackend();
    const provider = makeProvider(backend);

    const created = await provider.create({ name: 'New', priority: 2 });
    expect(created.id).toBeTruthy();
    expect(backend.calls[0].method).toBe('POST');
    expect(backend.calls[0].url).toBe('/api/items');
    expect(JSON.parse(backend.calls[0].body!)).toEqual({ name: 'New', priority: 2 });

    const fetched = await provider.getOne(created.id);
    expect(fetched).toEqual({ id: created.id, name: 'New', priority: 2 });
    expect(backend.last().method).toBe('GET');
    expect(backend.last().url).toBe(`/api/items/${created.id}`);
  });

  it('updates via PATCH to /{id}', async () => {
    const backend = createMockBackend({ seed: SEED });
    const provider = makeProvider(backend);

    const updated = await provider.update('b', { priority: 9 });
    expect(updated).toEqual({ id: 'b', name: 'Alpha', priority: 9 });
    expect(backend.last().method).toBe('PATCH');
    expect(backend.last().url).toBe('/api/items/b');
    expect(backend.store.get('b')!.priority).toBe(9);
  });

  it('deletes via DELETE to /{id}', async () => {
    const backend = createMockBackend({ seed: SEED });
    const provider = makeProvider(backend);

    await provider.delete('a');
    expect(backend.last().method).toBe('DELETE');
    expect(backend.store.has('a')).toBe(false);
    await expect(provider.getOne('a')).rejects.toThrow(HttpError);
  });

  it('updateMany maps over the singles', async () => {
    const backend = createMockBackend({ seed: SEED });
    const provider = makeProvider(backend);

    const results = await provider.updateMany(['a', 'c'], { priority: 7 });
    expect(results.map((r) => r.id).sort()).toEqual(['a', 'c']);
    expect(backend.store.get('a')!.priority).toBe(7);
    expect(backend.store.get('c')!.priority).toBe(7);
    expect(backend.store.get('b')!.priority).toBe(3);
    expect(backend.calls.filter((c) => c.method === 'PATCH')).toHaveLength(2);
  });

  it('deleteMany maps over the singles', async () => {
    const backend = createMockBackend({ seed: SEED });
    const provider = makeProvider(backend);

    await provider.deleteMany(['a', 'b']);
    expect([...backend.store.keys()]).toEqual(['c']);
  });

  it('create with an existing id rejects with the server\'s 409', async () => {
    const backend = createMockBackend({ seed: SEED });
    const error = await makeProvider(backend)
      .create({ id: 'a', name: 'dup', priority: 0 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(409);
    expect(backend.store.get('a')!.name).toBe('Zebra');
  });

  it('updateMany and deleteMany skip ids the server answers 404 for', async () => {
    const backend = createMockBackend({ seed: SEED });
    const provider = makeProvider(backend);

    const updated = await provider.updateMany(['a', 'nope'], { priority: 7 });
    expect(updated.map((r) => r.id)).toEqual(['a']);
    await provider.deleteMany(['b', 'nope']);
    expect([...backend.store.keys()].sort()).toEqual(['a', 'c']);
  });

  it('updateMany and deleteMany still reject on any other error, after every request settles', async () => {
    const backend = createMockBackend({ seed: SEED });
    const failing: typeof backend.fetch = (input, init) =>
      input.endsWith('/c')
        ? Promise.resolve(new Response('boom', { status: 500, statusText: 'Server Error' }))
        : backend.fetch(input, init);
    const provider = makeProvider(backend, { fetch: failing });

    await expect(provider.updateMany(['a', 'c', 'nope'], { priority: 7 })).rejects.toMatchObject({
      status: 500,
    });
    expect(backend.store.get('a')!.priority).toBe(7); // the parallel sibling still ran
    await expect(provider.deleteMany(['c', 'b'])).rejects.toBeInstanceOf(HttpError);
    expect(backend.store.has('b')).toBe(false);
  });

  it('percent-encodes ids in the URL', async () => {
    const backend = createMockBackend({ seed: [{ id: 'osoto gari/1', name: 'x', priority: 1 }] });
    const provider = makeProvider(backend);

    const item = await provider.getOne('osoto gari/1');
    expect(item.name).toBe('x');
    expect(backend.last().url).toBe('/api/items/osoto%20gari%2F1');
  });

  it('falls back to the sent payload when the server answers 204 on update', async () => {
    const backend = createMockBackend({ seed: SEED, noContentOnWrite: true });
    const provider = makeProvider(backend);

    const updated = await provider.update('b', { priority: 9 });
    expect(updated).toEqual({ id: 'b', priority: 9 });
  });

  it('throws an informative error when create gets an empty body', async () => {
    const backend = createMockBackend({ noContentOnWrite: true });
    const provider = makeProvider(backend);

    await expect(provider.create({ name: 'x' })).rejects.toThrow(/empty body/i);
  });
});

describe('createHttpProvider — list shapes', () => {
  it('accepts a bare array', async () => {
    const backend = createMockBackend({ seed: SEED, shape: 'array' });
    const { data, total } = await makeProvider(backend).getList({});
    expect(data.map((d) => d.id)).toEqual(['a', 'b', 'c']);
    expect(total).toBe(3);
  });

  it('accepts a { data, total } envelope', async () => {
    const backend = createMockBackend({ seed: SEED, shape: 'envelope' });
    const { data, total } = await makeProvider(backend).getList({});
    expect(data).toHaveLength(3);
    expect(total).toBe(3);
  });

  it('honors X-Total-Count on a bare array when the server paginates', async () => {
    const backend = createMockBackend({
      seed: SEED,
      shape: 'array',
      totalHeader: 120,
      honor: { pagination: true },
    });
    const provider = makeProvider(backend, {
      capabilities: { serverPagination: true },
    });

    const { data, total } = await provider.getList({ pagination: { page: 1, pageSize: 2 } });
    expect(data).toHaveLength(2);
    expect(total).toBe(120);
  });

  it('uses a custom parseList for a foreign envelope', async () => {
    const backend = createMockBackend({ seed: SEED, shape: 'custom' });
    const provider = makeProvider(backend, {
      parseList: async (response: Response) => {
        const body = (await response.json()) as { items: Item[]; count: number };
        return { data: body.items, total: body.count };
      },
    });

    const { data, total } = await provider.getList({});
    expect(data.map((d) => d.name)).toEqual(['Zebra', 'Alpha', 'Mango']);
    expect(total).toBe(3);
  });

  it('throws an informative error on an unrecognized list shape', async () => {
    const backend = createMockBackend({ seed: SEED, shape: 'custom' });
    await expect(makeProvider(backend).getList({})).rejects.toThrow(/Unrecognized list response/);
  });
});

describe('createHttpProvider — client-side fallback (the default)', () => {
  it('filters client-side and sends NO filter param', async () => {
    const backend = createMockBackend({ seed: SEED });
    const provider = makeProvider(backend);

    const { data, total } = await provider.getList({
      filter: { field: 'priority', operator: 'gte', value: 3 },
    });

    expect(data.map((d) => d.id)).toEqual(['b', 'c']);
    expect(total).toBe(2);
    // Non-vacuous: the server was never told about the filter, so the provider did it.
    expect(backend.last().url).toBe('/api/items');
    expect(backend.last().url).not.toContain('filter');
  });

  it('evaluates compound filters (and/or/not) via filterToFunction', async () => {
    const backend = createMockBackend({ seed: SEED });
    const provider = makeProvider(backend);

    const { data } = await provider.getList({
      filter: {
        and: [
          { field: 'priority', operator: 'gte', value: 2 },
          { not: { field: 'name', operator: 'eq', value: 'Mango' } },
        ],
      },
    });
    expect(data.map((d) => d.id)).toEqual(['b']);
  });

  it('searches client-side over string fields', async () => {
    const backend = createMockBackend({ seed: SEED });
    const provider = makeProvider(backend);

    const { data } = await provider.getList({ search: 'ang' });
    expect(data.map((d) => d.id)).toEqual(['c']);
    expect(backend.last().url).not.toContain('q=');
  });

  it('restricts client-side search to searchFields', async () => {
    const backend = createMockBackend({ seed: SEED });
    const provider = makeProvider(backend, { searchFields: ['id'] });

    const { data } = await provider.getList({ search: 'ang' });
    expect(data).toHaveLength(0);
  });

  it('sorts client-side', async () => {
    const backend = createMockBackend({ seed: SEED });
    const { data } = await makeProvider(backend).getList({
      sort: [{ id: 'name', desc: false }],
    });
    expect(data.map((d) => d.name)).toEqual(['Alpha', 'Mango', 'Zebra']);
    expect(backend.last().url).not.toContain('sort');
  });

  it('paginates client-side, reporting the pre-pagination total', async () => {
    const backend = createMockBackend({ seed: SEED });
    const { data, total } = await makeProvider(backend).getList({
      sort: [{ id: 'name', desc: false }],
      pagination: { page: 2, pageSize: 2 },
    });
    expect(data.map((d) => d.name)).toEqual(['Zebra']);
    expect(total).toBe(3);
    expect(backend.last().url).not.toContain('page');
  });

  it('combines a client-side filter with client-side pagination', async () => {
    const backend = createMockBackend({ seed: SEED });
    const { data, total } = await makeProvider(backend).getList({
      filter: { field: 'priority', operator: 'gte', value: 3 },
      pagination: { page: 1, pageSize: 1 },
    });
    expect(data.map((d) => d.id)).toEqual(['b']);
    expect(total).toBe(2); // total is the filtered count, not the page size
  });
});

describe('createHttpProvider — server-side delegation', () => {
  it('sends the default query convention and does NOT re-filter client-side', async () => {
    // The backend deliberately answers with an item that does NOT match the filter.
    // If the provider filtered client-side too, it would be dropped.
    const backend = createMockBackend({ seed: SEED, honor: {} });
    const provider = makeProvider(backend, { capabilities: { serverFilter: true } });

    const { data } = await provider.getList({
      filter: { field: 'priority', operator: 'gte', value: 3 },
    });

    expect(backend.last().url).toBe(
      `/api/items?filter=${encodeURIComponent('{"field":"priority","operator":"gte","value":3}')}`,
    );
    // Server said "here's everything" — provider trusts it, proving no double-filtering.
    expect(data.map((d) => d.id)).toEqual(['a', 'b', 'c']);
  });

  it('emits sort as a comma-separated list with - for descending', async () => {
    const backend = createMockBackend({ seed: SEED, honor: { sort: true } });
    const provider = makeProvider(backend, { capabilities: { serverSort: true } });

    const { data } = await provider.getList({
      sort: [{ id: 'name', desc: true }, { id: 'priority', desc: false }],
    });
    expect(backend.last().url).toContain('sort=-name%2Cpriority');
    expect(data.map((d) => d.name)).toEqual(['Zebra', 'Mango', 'Alpha']);
  });

  it('emits page/pageSize when pagination is delegated', async () => {
    const backend = createMockBackend({ seed: SEED, honor: { pagination: true } });
    const provider = makeProvider(backend, { capabilities: { serverPagination: true } });

    const { data } = await provider.getList({ pagination: { page: 2, pageSize: 2 } });
    expect(backend.urls()[0]).toContain('page=2');
    expect(backend.urls()[0]).toContain('pageSize=2');
    expect(data.map((d) => d.id)).toEqual(['c']);
  });

  it('delegates a field-scoped serverFilter only when every filtered field is covered', async () => {
    const backend = createMockBackend({ seed: SEED, honor: { filter: true } });
    const provider = makeProvider(backend, { capabilities: { serverFilter: ['priority'] } });

    // 'priority' is covered → delegated
    await provider.getList({ filter: { field: 'priority', operator: 'gte', value: 3 } });
    expect(backend.last().url).toContain('filter=');

    // 'name' is not → client-side fallback, no filter param
    const { data } = await provider.getList({
      filter: { field: 'name', operator: 'eq', value: 'Alpha' },
    });
    expect(backend.last().url).toBe('/api/items');
    expect(data.map((d) => d.id)).toEqual(['b']);
  });

  it('uses a custom toQuery when the backend spells things differently', async () => {
    const backend = createMockBackend({ seed: SEED });
    const provider = makeProvider(backend, {
      capabilities: { serverPagination: true },
      toQuery: (params: { pagination?: { page: number; pageSize: number } }) => {
        const q = new URLSearchParams();
        if (params.pagination) {
          q.set('_page', String(params.pagination.page));
          q.set('_limit', String(params.pagination.pageSize));
        }
        return q;
      },
    });

    await provider.getList({ pagination: { page: 3, pageSize: 10 } });
    expect(backend.urls()[0]).toBe('/api/items?_page=3&_limit=10');
  });
});

describe('createHttpProvider — a paginating server (#16, #17)', () => {
  type Page = { page: number; pageSize: number };
  type Answer = { rows: Item[]; status?: number };
  const many = (n: number): Item[] => Array.from({ length: n }, (_, i) => ({ id: `i${i}`, name: i % 10 ? 'plain' : 'rare', priority: i }));
  const slice = (rows: Item[], start: number, count: number): Answer => ({ rows: rows.slice(start, start + count) });
  /** How servers page: from the rows and what was asked, what they answer. */
  const SERVERS: Record<string, (rows: Item[], p: Page) => Answer> = {
    'as asked': (rows, { page, pageSize }) => slice(rows, (page - 1) * pageSize, pageSize),
    'at most 7, offset by its own size': (rows, { page, pageSize }) => slice(rows, (page - 1) * Math.min(pageSize, 7), Math.min(pageSize, 7)),
    'at most 7, offset by the size asked': (rows, { page, pageSize }) => slice(rows, (page - 1) * pageSize, Math.min(pageSize, 7)),
    'always 10': (rows, { page }) => slice(rows, (page - 1) * 10, 10),
    '404 past the end': (rows, { page, pageSize }) => ((page - 1) * pageSize >= rows.length && page > 1 ? { rows: [], status: 404 } : slice(rows, (page - 1) * pageSize, pageSize)),
    '400 past the end': (rows, { page, pageSize }) => ((page - 1) * pageSize >= rows.length && page > 1 ? { rows: [], status: 400 } : slice(rows, (page - 1) * pageSize, pageSize)),
    'refuses a size it does not list': (rows, { page, pageSize }) => ([5, 10, 50].includes(pageSize) ? slice(rows, (page - 1) * pageSize, pageSize) : { rows: [], status: 422 }),
  };
  function serve(rows: Item[], server: (rows: Item[], p: Page) => Answer, { withTotal = false, parseList }: { withTotal?: boolean; parseList?: (r: Response) => never } = {}) {
    const calls: string[] = [];
    const fetch = async (url: string) => {
      if (calls.push(url) > 200) throw new Error('endless');
      const q = new URL(url, 'http://h').searchParams;
      const { rows: out, status = 200 } = server(rows, { page: Number(q.get('page') ?? 1), pageSize: Number(q.get('pageSize') ?? 10) });
      return new Response(JSON.stringify(withTotal ? { data: out, total: rows.length } : out), { status });
    };
    return { calls, provider: createHttpProvider<Item>({ baseUrl: '/s', fetch, capabilities: { serverPagination: true }, ...(parseList ? { parseList } : {}) }) };
  }
  const at = (page: number, pageSize: number) => ({ pagination: { page, pageSize } });
  const rare = { filter: { field: 'name', operator: 'eq', value: 'rare' } } as const;

  describe.each(Object.entries(SERVERS))('a server that pages: %s', (_name, server) => {
    it.each([0, 5, 10, 14, 35, 50, 107])('%i rows: a local filter, search or sort sees every row', async (n) => {
      for (const withTotal of [false, true]) {
        const { provider } = serve(many(n), server, { withTotal });
        const expected = many(n).filter((r) => r.name === 'rare').map((r) => r.id);
        const all = await provider.getList({ ...rare, ...at(1, 10) });
        expect([all.data.map((r) => r.id), all.total]).toEqual([expected.slice(0, 10), expected.length]);
        const top = await provider.getList({ sort: [{ id: 'priority', desc: true }], ...at(2, 5) });
        expect([top.data.map((r) => r.priority), top.total]).toEqual([many(n).map((r) => r.priority).reverse().slice(5, 10), n]);
      }
    });

    it.each([0, 5, 10, 14, 35, 50])('%i rows, no total: a caller that reads until `total` gets them all, and stops', async (n) => {
      const { provider } = serve(many(n), server);
      const pageSize = server === SERVERS['at most 7, offset by the size asked'] ? 7 : 10; // asked for more, it skips rows whoever walks
      const got: string[] = [];
      let page = 1;
      for (let total = 1; got.length < total; page++) {
        const answer = await provider.getList(at(page, pageSize));
        got.push(...answer.data.map((r) => r.id));
        total = answer.total;
        expect(page).toBeLessThan(20);
      }
      expect(got).toEqual(many(n).map((r) => r.id));
      expect((await provider.getList(at(page + 5, pageSize))).total).toBe(n); // past the end: the count
    });
  });

  it('a full page says one more page may follow, at no extra cost; the last one gives the count', async () => {
    const { provider, calls } = serve(many(30), SERVERS['as asked']!);
    expect((await provider.getList(at(1, 10))).total).toBe(11);
    expect(calls).toHaveLength(1);
    expect((await provider.getList(at(4, 9))).total).toBe(30);
    expect(calls).toHaveLength(4); // the page after it, and the first one
  });

  it('a short first page offers the next one to a pager when the server has more', async () => {
    for (const name of ['at most 7, offset by its own size', 'at most 7, offset by the size asked', 'always 10']) {
      expect((await serve(many(30), SERVERS[name]!).provider.getList(at(1, 25))).total, name).toBe(26);
      expect((await serve(many(5), SERVERS[name]!).provider.getList(at(1, 25))).total, name).toBe(5);
      const all = await serve(many(30), SERVERS[name]!).provider.getList({});
      expect(all.total, name).toBeGreaterThan(all.data.length);
    }
  });

  it('a total the server sends is used: as a number or as text, but not one smaller than the page', async () => {
    const answer = (total: unknown) =>
      createHttpProvider<Item>({ baseUrl: '/s', capabilities: { serverPagination: true }, fetch: async () => new Response(JSON.stringify({ data: many(10), total })) }).getList(at(2, 10));
    expect((await answer(30)).total).toBe(30);
    expect((await answer('30')).total).toBe(30);
    expect((await answer(0)).total).toBe(21);
  });

  it('an extra request that fails for now (429, 5xx) keeps the page, and says more may follow; a refused one (401) fails', async () => {
    const page1 = (status: number) =>
      createHttpProvider<Item>({
        baseUrl: '/s',
        capabilities: { serverPagination: true },
        fetch: async (url) => (url.includes('page=2') ? new Response('no', { status }) : new Response(JSON.stringify(many(3)))),
      }).getList(at(1, 10));
    for (const status of [429, 500, 503]) expect(await page1(status)).toEqual({ data: many(3), total: 11 });
    await expect(page1(401)).rejects.toMatchObject({ status: 401 });
  });

  it('a blank 200 is no list, whatever pages; `null` and 204 are empty ones', async () => {
    const list = (res: () => Response) => createHttpProvider<Item>({ baseUrl: '/s', fetch: async () => res() }).getList({});
    await expect(list(() => new Response(''))).rejects.toThrow(/Unrecognized list response/);
    for (const empty of [() => new Response('null'), () => new Response(null, { status: 204 })]) expect((await list(empty)).data).toEqual([]);
  });

  it('a count that the rows disprove, or the length of a full page, does not end a scan', async () => {
    const hasMore = (async (r: Response) => { const data = await r.json(); return { data, total: data.length + (data.length === 100 ? 1 : 0) }; }) as never;
    const sort = [{ id: 'priority', desc: true }];
    expect((await serve(many(350), SERVERS['as asked']!, { parseList: hasMore }).provider.getList({ sort })).total).toBe(350);
    const fetch = async (url: string) => {
      const { rows } = SERVERS['as asked']!(many(250), { page: Number(/page=(\d+)/.exec(url)![1]), pageSize: 100 });
      return new Response(JSON.stringify({ data: rows, total: rows.length }));
    };
    const provider = createHttpProvider<Item>({ baseUrl: '/s', fetch, capabilities: { serverPagination: true } });
    expect((await provider.getList({ sort })).total).toBe(250);
  });

  it('an extra request that brings no answer does not cost the page', async () => {
    const page3 = (fail: (page: string) => Promise<Response> | Response) =>
      createHttpProvider<Item>({ baseUrl: '/s', capabilities: { serverPagination: true }, fetch: async (url) => {
        const page = /page=(\d+)/.exec(url)![1]!;
        return page === '3' ? new Response(JSON.stringify(many(5))) : fail(page);
      } }).getList(at(3, 10));
    expect((await page3(() => Promise.reject(new TypeError('fetch failed')))).total).toBe(31);
    expect((await page3(() => new Response('{"error":"no such page"}'))).total).toBe(31);
    expect((await page3((p) => (p === '4' ? new Response('[]') : new Response('slow', { status: 429 })))).total).toBe(25);
  });

  it('tells rows apart by the content of an object id, and keeps what repeats within one page', async () => {
    const oid = many(30).map((r) => ({ ...r, id: { $oid: r.id } }) as never);
    const { provider, calls } = serve(oid, (all) => ({ rows: all }));
    expect((await provider.getList({ sort: [{ id: 'priority', desc: true }] })).data).toHaveLength(30);
    expect(calls.length).toBeLessThan(5);
    const twice = [many(1)[0]!, many(1)[0]!];
    expect((await serve(twice, SERVERS['as asked']!).provider.getList({ sort: [{ id: 'priority', desc: true }] })).data).toHaveLength(2);
  });

  it('a scan counts distinct rows against the total, and takes a page of any length', async () => {
    const joined = many(200).flatMap((r, i) => (i % 2 ? [r] : [r, r])); // 200 ids in 300 rows
    const fetch = async (url: string) => {
      const { rows } = SERVERS['as asked']!(joined, { page: Number(/page=(\d+)/.exec(url)![1]), pageSize: 100 });
      return new Response(JSON.stringify(rows), { headers: { 'X-Total-Count': '200' } });
    };
    const { data } = await createHttpProvider<Item>({ baseUrl: '/s', fetch, capabilities: { serverPagination: true } }).getList({ sort: [{ id: 'priority', desc: true }] });
    expect(new Set(data.map((r) => r.id)).size).toBe(200);
    const huge = Array.from({ length: 200_000 }, (_, i) => ({ id: `i${i}` }) as never);
    const parseList = (async () => ({ data: huge, total: 200_000 })) as never;
    const big = createHttpProvider<Item>({ baseUrl: '/s', parseList, fetch: async () => new Response('[]'), capabilities: { serverPagination: true } });
    expect((await big.getList({ search: 'i1', pagination: { page: 1, pageSize: 1 } })).data).toHaveLength(1);
  });

  it('a full first page that was all, as its total says, needs no page 2', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const status of [400, 500]) {
        const fetch = async (url: string) => (url.includes('page=1&') ? new Response(JSON.stringify({ data: many(100), total: 100 })) : new Response('no', { status }));
        const provider = createHttpProvider<Item>({ baseUrl: '/s', fetch, capabilities: { serverPagination: true } });
        expect((await provider.getList({ sort: [{ id: 'priority', desc: true }] })).total).toBe(100);
      }
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('a failure while looking for the end is a failure, not an empty page', async () => {
    const fetch = async (url: string) => {
      const page = Number(/page=(\d+)/.exec(url)![1]);
      return page === 6 ? new Response('slow', { status: 429 }) : new Response(JSON.stringify(SERVERS['as asked']!(many(80), { page, pageSize: 10 }).rows));
    };
    const provider = createHttpProvider<Item>({ baseUrl: '/s', fetch, capabilities: { serverPagination: true } });
    await expect(provider.getList(at(12, 10))).rejects.toMatchObject({ status: 429 });
  });

  it('a request the server refuses at every size surfaces its refusal', async () => {
    const fetch = async () => new Response('{"error":"unknown field foo"}', { status: 400 });
    const toQuery = (p: { pagination?: { page: number } }) => new URLSearchParams({ page: String(p.pagination!.page) });
    const provider = createHttpProvider<Item>({ baseUrl: '/s', fetch, toQuery, capabilities: { serverPagination: true } });
    await expect(provider.getList({ sort: [{ id: 'priority', desc: true }] })).rejects.toThrow(/unknown field foo/);
    // Any other failure of the last try is its own.
    for (const status of [401, 403, 500]) {
      const sized = createHttpProvider<Item>({ baseUrl: '/s', capabilities: { serverPagination: true }, fetch: async (url) => new Response('no', { status: url.includes('pageSize') ? 400 : status }) });
      await expect(sized.getList({ sort: [{ id: 'priority', desc: true }] })).rejects.toMatchObject({ status });
    }
  });

  it.each(['null', '{"data":null}'])('an empty page written as %j ends the list', async (body) => {
    const fetch = async (url: string) => new Response(/page=1&/.test(url) ? JSON.stringify(many(3)) : body);
    const provider = createHttpProvider<Item>({ baseUrl: '/s', fetch, capabilities: { serverPagination: true } });
    expect(await provider.getList(at(1, 10))).toEqual({ data: many(3), total: 3 });
    expect((await provider.getList({ search: 'plain', ...at(1, 10) })).total).toBe(2);
  });

  it('a scan falls back from a page size the server refuses: to the one asked, then to none', async () => {
    const atMost50 = (rows: Item[], { page, pageSize }: Page): Answer => (pageSize > 50 ? { rows: [], status: 400 } : slice(rows, (page - 1) * pageSize, pageSize));
    const only200 = (rows: Item[], { page, pageSize }: Page): Answer => (pageSize === 200 ? slice(rows, (page - 1) * pageSize, pageSize) : { rows: [], status: 422 });
    const sort = [{ id: 'priority', desc: true }];
    expect((await serve(many(35), atMost50).provider.getList({ sort })).data).toHaveLength(35);
    expect((await serve(many(120), only200).provider.getList({ sort, ...at(1, 200) })).data).toHaveLength(120);
  });

  it('a page not found in the middle does not hide the total the server sent', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const gone2 = (rows: Item[], p: Page): Answer => (p.page === 2 ? { rows: [], status: 404 } : SERVERS['as asked']!(rows, p));
      const { provider } = serve(many(250), gone2, { withTotal: true });
      expect((await provider.getList(at(2, 25))).total).toBe(250);
      await provider.getList({ sort: [{ id: 'priority', desc: true }] });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('of the 250'));
    } finally {
      warn.mockRestore();
    }
  });

  it('a refused page that the server counts rows for is a failure, not the end', async () => {
    const window50 = (rows: Item[], p: Page): Answer => (p.page * p.pageSize > 50 ? { rows: [], status: 400 } : SERVERS['as asked']!(rows, p));
    const { provider } = serve(many(200), window50, { withTotal: true });
    await expect(provider.getList(at(6, 10))).rejects.toMatchObject({ status: 400 });
    await expect(serve(many(20), SERVERS['400 past the end']!, { withTotal: true }).provider.getList(at(9, 10))).rejects.toMatchObject({ status: 400 });
    expect(await serve(many(20), SERVERS['400 past the end']!, { withTotal: true }).provider.getList(at(3, 10))).toEqual({ data: [], total: 20 });
    await expect(serve(many(200), window50).provider.getList(at(1, 60))).rejects.toMatchObject({ status: 400 });
    // Without a total it cannot be told from the end: it says so.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const silent = serve(many(200), window50);
      expect((await silent.provider.getList(at(6, 10))).data).toEqual([]);
      expect(warn).toHaveBeenLastCalledWith(expect.stringMatching(/page 6 was refused.*HTTP 400/));
      const scan = createHttpProvider<Item>({ baseUrl: '/s', scanPageSize: 25, capabilities: { serverPagination: true }, fetch: async (url) => {
        const q = new URL(url, 'http://h').searchParams;
        const { rows, status = 200 } = window50(many(200), { page: Number(q.get('page')), pageSize: Number(q.get('pageSize')) });
        return new Response(JSON.stringify(rows), { status });
      } });
      expect((await scan.getList({ sort: [{ id: 'priority', desc: true }] })).data).toHaveLength(50);
      expect(warn).toHaveBeenLastCalledWith(expect.stringMatching(/page 3 was refused/));
    } finally {
      warn.mockRestore();
    }
  });

  it('rows left out after paging do not make a scan skip pages', async () => {
    const shown = (r: Item) => (Number(r.id.slice(1)) * 7919) % 100 >= 30;
    for (const fixed of [20, undefined]) {
      const hides = (rows: Item[], { page, pageSize }: Page): Answer => ({ rows: rows.slice((page - 1) * (fixed ?? pageSize), page * (fixed ?? pageSize)).filter(shown) });
      const { data } = await serve(many(900), hides).provider.getList({ sort: [{ id: 'priority', desc: false }] });
      expect(data).toHaveLength(many(900).filter(shown).length);
    }
  });

  it('a page longer than asked is not the last one', async () => {
    const { provider } = serve(many(50), (rows, { page }) => slice(rows, (page - 1) * 20, 20));
    const got = new Set<string>();
    for (let page = 1, total = 1; got.size < total; page++) {
      const answer = await provider.getList(at(page, 10));
      for (const r of answer.data) got.add(r.id);
      total = answer.total;
    }
    expect(got.size).toBe(50);
  });

  it('reads X-Total-Count for an envelope without a total too', async () => {
    const fetch = async () => new Response(JSON.stringify({ data: many(10) }), { headers: { 'X-Total-Count': '30' } });
    expect((await createHttpProvider<Item>({ baseUrl: '/s', fetch, capabilities: { serverPagination: true } }).getList(at(1, 10))).total).toBe(30);
  });

  it('ends on a server that repeats itself, with ids or without', async () => {
    const rows = many(5).map(({ id: _id, ...rest }) => rest as Item);
    for (const data of [many(5), rows]) {
      const { provider, calls } = serve(data, (all) => ({ rows: all }));
      expect((await provider.getList({ search: 'plain', ...at(1, 2) })).total).toBe(4);
      expect(calls).toHaveLength(3);
      const clamped = serve(data, (all, { page, pageSize }) => slice(all, (Math.min(page, Math.ceil(all.length / pageSize)) - 1) * pageSize, pageSize));
      expect((await clamped.provider.getList({ search: 'plain', ...at(1, 2) })).total).toBe(4);
    }
  });

  it('a parseList that reports the length of the page as the total loses no row to a local sort', async () => {
    const parseList = (async (r: Response) => { const data = await r.json(); return { data, total: data.length }; }) as never;
    const { provider } = serve(many(250), SERVERS['as asked']!, { parseList });
    const page5 = await provider.getList({ sort: [{ id: 'priority', desc: false }], ...at(5, 25) });
    expect([page5.data[0]!.id, page5.total]).toEqual(['i100', 250]);
  });

  it('says so when the server counts more rows than it gives', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const fetch = async (url: string) => new Response(JSON.stringify({ data: url.includes('page=1&') ? many(4) : [], total: 9 }));
      const provider = createHttpProvider<Item>({ baseUrl: '/s', fetch, capabilities: { serverPagination: true } });
      expect((await provider.getList({ search: 'i' })).data).toHaveLength(4);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('4 rows of the 9'));
    } finally {
      warn.mockRestore();
    }
  });

  it('sends the server what it does take while reading every row for the rest; an empty filter is none', async () => {
    const backend = createMockBackend({ seed: many(45), shape: 'envelope', honor: { pagination: true, filter: true } });
    const p = makeProvider(backend, { capabilities: { serverPagination: true, serverFilter: true } });
    const { data, total } = await p.getList({ ...rare, sort: [{ id: 'priority', desc: true }], ...at(1, 2) });
    expect([data.map((d) => d.id), total]).toEqual([['i40', 'i30'], 5]);
    expect(backend.calls).toHaveLength(1);
    expect(backend.last().url).toContain('filter=');
    const all = serve(many(250), SERVERS['as asked']!, { withTotal: true });
    expect((await all.provider.getList({ filter: { and: [] }, ...at(1, 10) })).total).toBe(250);
    expect(all.calls).toEqual(['/s?page=1&pageSize=10']);
  });

  it('refuses a scanPageSize that is not a whole number >= 1', () => {
    for (const bad of [0, 1.5, NaN]) expect(() => createHttpProvider({ baseUrl: '/s', scanPageSize: bad })).toThrow(/scanPageSize/);
  });
});

describe('createHttpProvider — errors and options', () => {
  it('throws HttpError with status, method and url on a non-2xx', async () => {
    const backend = createMockBackend({ seed: SEED });
    const provider = makeProvider(backend);

    const error = await provider.getOne('nope').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    const httpError = error as HttpError;
    expect(httpError.status).toBe(404);
    expect(httpError.method).toBe('GET');
    expect(httpError.url).toBe('/api/items/nope');
    expect(httpError.message).toContain('404');
    expect(httpError.message).toContain('/api/items/nope');
    expect(httpError.body).toContain('not found');
  });

  it('applies `init` (credentials + headers) to every request', async () => {
    const backend = createMockBackend({ seed: SEED });
    const provider = makeProvider(backend, {
      init: { credentials: 'include', headers: { Authorization: 'Bearer t0ken' } },
    });

    await provider.getList({});
    await provider.update('a', { priority: 2 });

    for (const call of backend.calls) {
      expect(call.credentials).toBe('include');
      expect(call.headers.authorization).toBe('Bearer t0ken');
    }
    // ...and the per-request Content-Type still lands on the write.
    expect(backend.last().headers['content-type']).toBe('application/json');
  });

  it('uses idField when synthesizing the item a 204 write did not return', async () => {
    const backend = createMockBackend({ seed: SEED, noContentOnWrite: true });
    const provider = makeProvider(backend, { idField: 'slug' });

    const updated = await provider.update('b', { priority: 4 });
    expect(backend.last().url).toBe('/api/items/b');
    expect(updated as unknown as Record<string, unknown>).toEqual({ slug: 'b', priority: 4 });
  });

  it('reports capabilities honestly — client-side by default, merged when overridden', async () => {
    const backend = createMockBackend();

    const dumb = makeProvider(backend).getCapabilities!();
    expect(dumb.serverFilter).toBe(false);
    expect(dumb.serverSort).toBe(false);
    expect(dumb.serverSearch).toBe(false);
    expect(dumb.serverPagination).toBe(false);
    expect(dumb.canCreate).toBe(true);

    const smart = makeProvider(backend, {
      capabilities: { serverFilter: true, serverPagination: true, canUpsert: true },
    }).getCapabilities!();
    expect(smart.serverFilter).toBe(true);
    expect(smart.serverPagination).toBe(true);
    expect(smart.canUpsert).toBe(true);
    expect(smart.serverSearch).toBe(false); // untouched defaults survive the merge
  });
});
