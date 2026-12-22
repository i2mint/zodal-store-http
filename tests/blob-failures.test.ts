import { describe, it, expect } from 'vitest';
import { createBifurcatedProvider, createInMemoryProvider } from '@zodal/store';
import { createHttpBlobProvider } from '../src/blob-provider.js';
import type { FetchLike } from '../src/http.js';
import { createMockBlobBackend } from './mock-backend.js';

type Doc = { id: string; name?: string; body?: unknown; thumb?: unknown };

/** The mock backend, answering `method` on URLs that end in `suffix` with `failure` while `isOn`. */
function failingOn(method: string, suffix: string, failure: number | Error) {
  const backend = createMockBlobBackend();
  const state = { isOn: true };
  const fetch: FetchLike = async (url, init) => {
    if (!state.isOn || init?.method !== method || !url.endsWith(suffix)) return backend.fetch(url, init);
    if (failure instanceof Error) throw failure;
    return new Response('nope', { status: failure });
  };
  return { fetch, state, backend };
}

const text = (bytes: unknown) => new TextDecoder().decode(bytes as Uint8Array);
const blobs = (fetch: FetchLike) => createHttpBlobProvider<Doc>({ baseUrl: '/blobs', contentFields: ['body', 'thumb'], fetch });
const beside = (content: unknown, idField = 'id') =>
  createBifurcatedProvider<any>({
    metadataProvider: createInMemoryProvider<any>([{ [idField]: '1', name: 'a' }], { idField }),
    contentProvider: content as never,
    contentFields: ['body', 'thumb'],
    idField,
  });

/** Only "nothing stored there" means "no content": any other failure let `ifAbsent` replace it (#23). */
describe('content that cannot be read or deleted is not missing', () => {
  it.each([503, 403, 401, 500, new TypeError('fetch failed')])('%s: getOne and a bifurcated provider reject, and nothing is replaced', async (failure) => {
    const { fetch, state } = failingOn('GET', '/body', failure);
    const expected = failure instanceof Error ? { message: 'fetch failed' } : { status: failure };
    const provider = blobs(fetch);
    const both = beside(provider);
    await provider.create({ id: '1', body: 'precious', thumb: 'small' });
    await expect(provider.getOne('1')).rejects.toMatchObject(expected);
    await expect(both.getContent!('1', 'body')).rejects.toMatchObject(expected);
    // Without `headContent`, a bifurcated provider reads the content to say whether it is there.
    const plain = beside({ ...provider, headContent: undefined });
    await expect(plain.setContent!('1', 'body', 'new', { ifAbsent: true })).rejects.toMatchObject(expected);
    const slug = beside({ ...provider, headContent: undefined }, 'slug'); // an `idField` this one does not know
    await expect(slug.setContent!('1', 'body', 'new', { ifAbsent: true })).rejects.toThrow();
    state.isOn = false;
    expect(text(await both.getContent!('1', 'body'))).toBe('precious');
  });

  it.each([404, 410])('%i leaves the field out, and is nothing to delete', async (status) => {
    const { fetch, state } = failingOn('GET', '/body', status);
    const provider = blobs(fetch);
    await provider.create({ id: '1', body: 'gone', thumb: 'small' });
    expect(Object.keys(await provider.getOne('1'))).toEqual(['id', 'thumb']);
    state.isOn = false;
    const gone = failingOn('DELETE', '/body', status);
    await blobs(gone.fetch).create({ id: '1', thumb: 'small' });
    await blobs(gone.fetch).delete('1');
    expect(gone.backend.blobs.size).toBe(0);
  });

  it('getList says whether an id is held, and lists nothing', async () => {
    const provider = blobs(createMockBlobBackend().fetch);
    const held = async (id: string) => (await provider.getList({ filter: { field: 'id', operator: 'eq', value: id } })).total;
    await provider.create({ id: '1', thumb: 'small' });
    expect([await held('1'), await held('2')]).toEqual([1, 0]);
    expect(await provider.getList({})).toEqual({ data: [], total: 0 });
    await expect(provider.getList({ filter: { field: 'name', operator: 'eq', value: '1' } })).rejects.toThrow(/no filter but/);
  });

  it.each([503, 403, 405, new TypeError('fetch failed')])('delete reports %s, after trying the other fields, and can be repeated', async (failure) => {
    const { fetch, state, backend } = failingOn('DELETE', '/body', failure);
    const provider = blobs(fetch);
    await provider.create({ id: '1', body: 'text', thumb: 'small' });
    await provider.create({ id: '2', thumb: 'small' });
    await expect(provider.delete('1')).rejects.toThrow();
    expect([...backend.blobs.keys()]).toEqual(['/blobs/1/body', '/blobs/2/thumb']);
    await expect(provider.deleteMany(['1', '2'])).rejects.toThrow();
    state.isOn = false;
    await provider.deleteMany(['1', '2']);
    expect(backend.blobs.size).toBe(0);
  });
});
