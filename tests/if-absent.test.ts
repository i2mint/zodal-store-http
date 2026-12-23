/** What `ifAbsent` takes for "stored already", with what is stored after it (zodal-store-http#25). */
import { describe, expect, it } from 'vitest';
import { createHttpBlobProvider } from '../src/blob-provider.js';
import type { FetchLike } from '../src/http.js';
import { createMockBlobBackend } from './mock-backend.js';

type Img = { id: string; img?: unknown };
/** The mock backend, where `answer` may answer a request in its place. */
function make(seed: Record<string, string>, answer: (method: string, url: string) => Response | Error | undefined, extra: Record<string, unknown> = {}) {
  const backend = createMockBlobBackend(seed);
  const fetch: FetchLike = async (url, init) => {
    const given = answer(init?.method ?? 'GET', url);
    if (given instanceof Error) throw given;
    return given ?? backend.fetch(url, init);
  };
  const provider = createHttpBlobProvider<Img>({ baseUrl: '/api/img', contentFields: ['img'], fetch, uploadFetch: fetch, ...extra });
  const held = () => Object.fromEntries([...backend.blobs].map(([url, bytes]) => [url, new TextDecoder().decode(bytes)]));
  return { provider, backend, held };
}
const status = (code: number) => new Response(code === 204 ? null : 'answer', { status: code });
const ifAbsent = { ifAbsent: true };

describe('a 409 to a write with ifAbsent', () => {
  it('rejects when nothing is there: a WebDAV folder that does not exist', async () => {
    const { provider, held } = make({}, (method) => (method === 'PUT' ? status(409) : undefined));
    await expect(provider.setContent('a', 'img', 'new', ifAbsent)).rejects.toMatchObject({ status: 409 });
    expect(held()).toEqual({});
  });

  it.each([true, false])('gives the reference when another write has stored it meanwhile (conditionalWrites: %s)', async (conditionalWrites) => {
    const { provider, backend, held } = make({}, (method) => {
      if (method !== 'PUT') return undefined;
      backend.blobs.set('/api/img/a', new TextEncoder().encode('theirs'));
      return status(409);
    }, { conditionalWrites });
    expect(await provider.setContent('a', 'img', 'mine', ifAbsent)).toEqual({ _tag: 'ContentRef', field: 'img', itemId: 'a', url: '/api/img/a' });
    expect(held()).toEqual({ '/api/img/a': 'theirs' });
  });

  it('asks for the first byte where a HEAD is refused, as by a presigned GET', async () => {
    const presigned = (seed: Record<string, string>, get?: number) =>
      make(seed, (method, url) => {
        if (method === 'PUT') return status(409);
        if (method === 'HEAD') return status(403);
        return get !== undefined && url.startsWith('https://s3') ? status(get) : undefined;
      }, { conditionalWrites: true, urlFor: (id: string) => `https://s3/${id}?sig=1`, uploadUrlFor: (id: string) => ({ url: `https://s3/${id}?put=1` }) });
    const there = presigned({ 'https://s3/a?sig=1': 'theirs' });
    expect(await there.provider.setContent('a', 'img', 'mine', ifAbsent)).toMatchObject({ itemId: 'a', url: 'https://s3/a?sig=1' });
    expect(there.backend.callsOfMethod('GET')[0]!.headers.range).toBe('bytes=0-0');
    expect(await presigned({}, 416).provider.setContent('a', 'img', 'mine', ifAbsent)).toMatchObject({ itemId: 'a' }); // there, and empty
    for (const nothing of [undefined, 403, 503]) {
      await expect(presigned({}, nothing).provider.setContent('a', 'img', 'mine', ifAbsent)).rejects.toMatchObject({ status: 409 });
    }
  });

  it('takes a first byte from a fetch whose body cannot be cancelled, and passes an abort on', async () => {
    const body = { ok: true, status: 200, headers: new Headers(), body: {} } as unknown as Response;
    const plain = make({}, (method) => (method === 'PUT' ? status(409) : method === 'HEAD' ? status(403) : body));
    // Without conditionalWrites the first look, a HEAD, rejects already.
    await expect(plain.provider.setContent('a', 'img', 'mine', ifAbsent)).rejects.toMatchObject({ status: 403 });
    const sure = make({}, (method) => (method === 'PUT' ? status(409) : method === 'HEAD' ? status(403) : body), { conditionalWrites: true });
    expect(await sure.provider.setContent('a', 'img', 'mine', ifAbsent)).toMatchObject({ itemId: 'a' });

    // A `fetch` that logs a clone it never reads: cancelling the other half does not settle.
    const logged = () => { const answer = new Response('stored'); answer.clone(); return answer; };
    const slow = make({}, (method) => (method === 'PUT' ? status(409) : method === 'HEAD' ? status(403) : logged()), { conditionalWrites: true });
    expect(await slow.provider.setContent('a', 'img', 'mine', ifAbsent)).toMatchObject({ itemId: 'a' });

    const stop = new AbortController();
    const abort = Object.assign(new Error('stopped'), { name: 'AbortError' });
    const stopped = make({}, (method) => {
      if (method === 'PUT') return status(409);
      stop.abort();
      return abort;
    }, { conditionalWrites: true, init: { signal: stop.signal } });
    await expect(stopped.provider.setContent('a', 'img', 'mine', ifAbsent)).rejects.toBe(abort);
  });

  it('is an error without ifAbsent', async () => {
    const { provider } = make({ '/api/img/a': 'theirs' }, (method) => (method === 'PUT' ? status(409) : undefined));
    await expect(provider.setContent('a', 'img', 'mine')).rejects.toMatchObject({ status: 409 });
  });
});

describe('a CDN that does not have an upload yet', () => {
  it('conditionalWrites leaves the answer to the target of the write', async () => {
    const { provider, backend, held } = make({ '/api/img/a': 'first' }, () => undefined, { publicBaseUrl: 'https://cdn.example', conditionalWrites: true });
    expect(await provider.setContent('a', 'img', 'second', ifAbsent)).toMatchObject({ url: 'https://cdn.example/a' });
    expect(held()).toEqual({ '/api/img/a': 'first' });
    expect(backend.callsOfMethod('HEAD')).toEqual([]);
  });
});

it('create without an id stores nothing', async () => {
  const { provider, held } = make({}, () => undefined);
  await expect(provider.create({ img: 'text' })).rejects.toThrow(/without an id/);
  expect(held()).toEqual({});
});
