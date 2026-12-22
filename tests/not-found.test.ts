/**
 * "No item has this id" is told apart from every other failure (i2mint/zodal#168, #183): only the
 * server's 404 or 410 on the item's own URL is an error named `NotFound`.
 */
import { describe, it, expect } from 'vitest';
import * as store from '@zodal/store';
import { createHttpProvider, HttpError, HttpNotFoundError } from '../src/index.js';

type Row = { id: string; name?: string };
const isNotFound = (store as { isNotFound?: (e: unknown) => boolean }).isNotFound;
const answering = (respond: (url: string, init?: RequestInit) => Response, options: Record<string, unknown> = {}) =>
  createHttpProvider<Row>({ baseUrl: 'https://api.test/items', fetch: async (url: string, init?: RequestInit) => respond(url, init), ...options } as never);
const status = (code: number) => () => new Response('no', { status: code });
const caught = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as HttpNotFoundError);
const calls = (p: ReturnType<typeof answering>) => [() => p.getOne('x/1'), () => p.update('x/1', { name: 'a' }), () => p.delete('x/1')];

describe('a missing item', () => {
  for (const updateMethod of ['PATCH', 'PUT'] as const) {
    for (const code of [404, 410]) {
      it(`${code} on getOne, update (${updateMethod}) and delete rejects with NotFound, still an HttpError`, async () => {
        for (const call of calls(answering(status(code), { updateMethod }))) {
          const e = await caught(call());
          expect(e).toBeInstanceOf(HttpError);
          expect(e).toBeInstanceOf(HttpNotFoundError);
          expect(e).toMatchObject({ name: 'NotFound', id: 'x/1', status: code, body: 'no' });
          expect(e!.message).toMatch(new RegExp(`^Item not found: x/1 \\(HTTP ${code} .*https://api\\.test/items/x%2F1`));
          if (isNotFound) expect(isNotFound(e)).toBe(true);
        }
      });
    }
  }

  it('getVersioned rejects with NotFound; a conditional write on it is a lost race', async () => {
    const p = answering(status(404), { versioned: true }) as unknown as { getVersioned(id: string): Promise<unknown>; updateIfVersion(id: string, d: object, v: string): Promise<unknown>; deleteIfVersion(id: string, v: string): Promise<unknown> };
    expect(await caught(p.getVersioned('x'))).toMatchObject({ name: 'NotFound', id: 'x' });
    expect(await caught(p.updateIfVersion('x', {}, '"1"'))).toMatchObject({ name: 'WriteConflict' });
    expect(await caught(p.deleteIfVersion('x', '"1"'))).toMatchObject({ name: 'WriteConflict' });
  });

  it('an item deleted between the read and the write of a PUT update', async () => {
    const p = answering((_url, init) => (init?.method === 'PUT' ? new Response('no', { status: 404 }) : Response.json({ id: 'x' })), { updateMethod: 'PUT' });
    expect(await caught(p.update('x', { name: 'a' }))).toMatchObject({ name: 'NotFound', id: 'x', method: 'PUT' });
  });

  it('bulk calls skip it', async () => {
    const p = answering((url, init) => (url.endsWith('/gone') ? new Response(null, { status: 410 }) : init?.method === 'DELETE' ? new Response(null, { status: 204 }) : Response.json({ id: 'a' })));
    expect(await p.updateMany(['gone', 'a'], {})).toEqual([{ id: 'a' }]);
    await expect(p.deleteMany(['gone', 'a'])).resolves.toBeUndefined();
  });
});

describe('any other failure is not a missing item', () => {
  it('another status, a failed request, a 404 of the collection itself', async () => {
    for (const code of [400, 401, 403, 409, 429, 500, 503]) {
      for (const call of calls(answering(status(code)))) expect(await caught(call())).toMatchObject({ name: 'HttpError', status: code });
    }
    const down = answering(() => {
      throw new TypeError('fetch failed');
    });
    for (const call of calls(down)) expect(await caught(call())).toMatchObject({ name: 'TypeError' });
    const p = answering(status(404));
    expect(await caught(p.getList({}))).toMatchObject({ name: 'HttpError', status: 404 });
    expect(await caught(p.create({ id: 'a' }))).toMatchObject({ name: 'HttpError', status: 404 });
  });
});
