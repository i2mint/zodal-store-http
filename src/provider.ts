/**
 * HTTP DataProvider for zodal — full REST CRUD against your own API server.
 *
 * This is how a *browser* talks to a backend through the zodal `DataProvider` interface:
 *
 *   getList  → GET    {baseUrl}
 *   getOne   → GET    {baseUrl}/{id}
 *   create   → POST   {baseUrl}
 *   update   → PATCH  {baseUrl}/{id}
 *   delete   → DELETE {baseUrl}/{id}
 *
 * REST conventions vary wildly, so nothing here is rigid: the query encoding
 * (`toQuery`) and the list-response shape (`parseList`) are both overridable, and the
 * defaults are documented below rather than guessed at.
 *
 * **Server capability is opt-in.** By default this provider assumes your endpoint just
 * returns the collection, and it evaluates filter / search / sort / pagination
 * client-side (through `applyQuery()` from `@zodal/store` — the same evaluator the
 * in-memory provider uses, not a re-implementation). Tell it what the
 * server really does with `capabilities`, and it delegates exactly that much and no more —
 * which is also what `getCapabilities()` reports, so the UI layer is never lied to.
 */

import type { FilterExpression } from '@zodal/core';
import type {
  DataProvider,
  GetListParams,
  GetListResult,
  ProviderCapabilities,
} from '@zodal/store';
import { applyQuery, type ApplyQueryOptions } from '@zodal/store';
import {
  httpRequest,
  joinUrl,
  readJson,
  HttpError,
  resolveFetch,
  withQuery,
  type FetchLike,
} from './http.js';
import { CLIENT_SIDE_DEFAULTS } from './capabilities.js';

/** How often a `PUT` update re-reads and re-merges after a 412, unless `conflictRetries` says otherwise. */
const DEFAULT_CONFLICT_RETRIES = 3;

/** Rows asked for per request when every row must be read, unless `scanPageSize` says otherwise (many servers refuse more). */
const DEFAULT_SCAN_PAGE_SIZE = 100;

/** A list response as `parseList` reads it: `total` is left out when the server does not say. */
export interface ParsedList<T> {
  data: T[];
  /** Every item that matches, not only this page's. */
  total?: number | undefined;
}

/** What a list endpoint may hand back, before `parseList` normalizes it. */
type ListPayload<T> = T[] | { data: T[]; total?: number };

export interface HttpProviderOptions<T> {
  /** Collection endpoint, e.g. `/api/kodokan/clips` or `https://api.example.com/projects`. */
  baseUrl: string;
  /** Field name used as the unique identifier. Default: `'id'`. */
  idField?: string;
  /**
   * `fetch` implementation. Default: `globalThis.fetch`.
   * Inject to mock in tests, or to wrap with retries / auth-token refresh / tracing.
   */
  fetch?: FetchLike;
  /**
   * Base `RequestInit` applied to every request — headers, `credentials`, `mode`, `signal`.
   * A cookie-authenticated backend (enlace, Django, Rails) wants `credentials: 'include'`.
   */
  init?: RequestInit;
  /** Fields to include in the client-side text-search fallback. Default: all string-valued fields. */
  searchFields?: string[];
  /**
   * The backend versions items with HTTP `ETag`s and honours `If-Match` (answering 412 when it
   * does not match): turns on `getVersioned` / `updateIfVersion` / `deleteIfVersion` and reports
   * `capabilities.versioned` (i2mint/zodal#118). Default: false, since a backend that ignores
   * `If-Match` would make every conditional write silently last-write-wins.
   */
  versioned?: boolean;
  /**
   * The HTTP method a write uses (`update`, `updateMany` and `updateIfVersion`). Default `'PATCH'`.
   * `'PUT'` is for a store that writes `/{key}` by replacing the item: since a partial `data` would
   * delete the other fields, each write then reads the item first and sends the merged whole
   * (`{ ...current, ...data }`), with `If-Match` whenever the read carried an ETag (so two clients
   * editing different fields cannot silently overwrite each other: the loser's PUT is answered 412,
   * and `update` then reads the item again and merges onto what the other writer stored, at most
   * `conflictRetries` times before it surfaces as a `WriteConflictError`; see `ifMatch` to turn
   * this off). That is one extra GET per write, and the result is read back with one more GET (the
   * reply of a PUT is not trusted to be the item, and the server may have set fields itself; if
   * that GET fails after the write went through, the merged item sent is returned; an abort rejects).
   */
  updateMethod?: 'PATCH' | 'PUT';
  /**
   * With `updateMethod: 'PUT'`: how many times `update` / `updateMany` re-read and re-merge after the
   * server answers 412 to its `If-Match` write (another client got in between). Default: 3.
   * Out of retries, the error is a `WriteConflictError`. If the re-read shows the
   * same ETag again (a server that refuses every `If-Match`, a cache, an undone change, a weak
   * ETag), the error is the server's own 412 (`HttpError`). With `0` nothing is re-read, so every 412 to an
   * `If-Match` is a `WriteConflictError`.
   * `updateIfVersion` never retries: its caller named the version, so a 412 is a conflict for them.
   */
  conflictRetries?: number;
  /**
   * With `updateMethod: 'PUT'`: whether `update` / `updateMany` send the ETag they read as
   * `If-Match`. `'auto'` (default) sends it, except that a weak tag (`W/"…"`) is skipped unless
   * `versioned` is set, since a weak tag can never match under strong comparison. `'never'` is the way
   * out for a server that sends an ETag it does not honour on PUT (a 412 on every write): writes are
   * then last-write-wins, as before. `updateIfVersion` always sends the version its caller names.
   */
  ifMatch?: 'auto' | 'never';
  /**
   * The version a failed conditional write says is current, from the 412 answer: for the `versioned`
   * methods, and for a `PUT` `update` that runs out of `conflictRetries`
   * (its body, e.g. enlace's `{ value, etag }`). Default: the body's `etag` string, else `undefined`.
   * It becomes `WriteConflictError.actual`.
   */
  conflictVersion?: (status: number, body: string) => string | undefined;
  /**
   * Encode the `getList` params the server has been declared capable of handling
   * (see `capabilities`) as a query string.
   *
   * The default emits — and *only* emits — parameters for the delegated concerns:
   *
   * | Concern    | Emitted as                                                       |
   * |------------|------------------------------------------------------------------|
   * | pagination | `page=2&pageSize=25` (1-based page)                               |
   * | sort       | `sort=-createdAt,name` (`-` prefix = descending, comma-separated) |
   * | search     | `q=throw`                                                         |
   * | filter     | `filter=<JSON-encoded FilterExpression>`                          |
   *
   * If your backend spells these differently (`_page`/`_limit`, `ordering`, `search`,
   * RSQL, whatever), pass your own `toQuery` — it is the whole extension point, and it
   * only ever receives params the server actually handles.
   */
  toQuery?: (params: GetListParams) => URLSearchParams;
  /**
   * Normalize the list response into `{ data, total }`. Leave `total` out when the server does
   * not send one: never report the page's length as the total, a caller would stop after one page.
   *
   * The default accepts either shape a REST endpoint usually returns:
   * - a **bare array** `[{...}, {...}]` — `total` comes from the `X-Total-Count` header
   *   when present;
   * - an **envelope** `{ data: [...], total: 123 }`.
   *
   * With `serverPagination` and no total, `getList` reports the count on the last page, and enough
   * for one more page when more may follow (so a pager offers it and a caller that reads until
   * `total` goes on). A full page costs nothing extra. A page shorter than asked is either the last
   * or the server's own page size: one extra request tells which. A page past the end costs a few,
   * to find the end. A server that repeats its last page past the end never shows one.
   *
   * Anything else (`{ items, count }`, JSON:API, a cursor envelope) is a one-liner here.
   */
  parseList?: (response: Response) => ParsedList<T> | Promise<ParsedList<T>>;
  /**
   * What the *server* does, so the provider can stop doing it client-side.
   *
   * Merged over the defaults, which assume a dumb endpoint: `serverSort`, `serverFilter`,
   * `serverSearch` and `serverPagination` all `false`. Set `serverFilter: true` and the
   * filter goes into the query string instead of being applied in JS; `serverFilter:
   * ['status', 'tag']` delegates only when every field in the filter is in that list, and
   * falls back to client-side otherwise.
   *
   * With `serverPagination: true`, a query whose filter, search or sort the server does *not*
   * take cannot use the server's pages (each would hold only its own matches): the provider then
   * reads every row, `scanPageSize` at a time, and filters, sorts and pages them itself. The
   * answer is right but costs the whole collection, so delegate what your app uses. Rows are told
   * apart by `idField`, which must be unique (by their whole content without it).
   */
  capabilities?: Partial<ProviderCapabilities>;
  /**
   * With `serverPagination`: rows asked for per request when a query needs every row (see
   * `capabilities`). Default: 100. A server that caps its pages lower is followed at its size; one
   * that refuses this size (400 or 422) is asked for the page size of the call instead.
   */
  scanPageSize?: number;
}

/** Collect every field named anywhere in a (possibly compound) filter expression. */
function _filterFields(filter: FilterExpression, into: Set<string> = new Set()): Set<string> {
  if ('and' in filter) {
    for (const sub of filter.and) _filterFields(sub, into);
  } else if ('or' in filter) {
    for (const sub of filter.or) _filterFields(sub, into);
  } else if ('not' in filter) {
    _filterFields(filter.not, into);
  } else {
    into.add(filter.field);
  }
  return into;
}

/**
 * Does a `boolean | string[]` capability cover these fields?
 * `true` = all fields; a list = only those fields; `false` = none.
 */
function _delegates(capability: boolean | string[], fields: Iterable<string>): boolean {
  if (capability === true) return true;
  if (Array.isArray(capability)) {
    return [...fields].every((field) => capability.includes(field));
  }
  return false;
}

/** The default query convention. See `HttpProviderOptions.toQuery` for the emitted shape. */
function _defaultToQuery(params: GetListParams): URLSearchParams {
  const query = new URLSearchParams();
  if (params.pagination) {
    query.set('page', String(params.pagination.page));
    query.set('pageSize', String(params.pagination.pageSize));
  }
  if (params.sort?.length) {
    query.set('sort', params.sort.map((s) => (s.desc ? `-${s.id}` : s.id)).join(','));
  }
  if (params.search) query.set('q', params.search);
  if (params.filter) query.set('filter', JSON.stringify(params.filter));
  return query;
}

/** The default `conflictVersion`: the `etag` string of a JSON 412 body, if there is one. */
function _bodyEtag(status: number, body: string): string | undefined {
  if (status !== 412 || !body) return undefined;
  try {
    const etag = (JSON.parse(body) as { etag?: unknown } | null)?.etag;
    return typeof etag === 'string' ? etag : undefined;
  } catch {
    return undefined;
  }
}

/** The default list-response convention. See `HttpProviderOptions.parseList`. */
async function _defaultParseList<T>(response: Response): Promise<ParsedList<T>> {
  const payload = await readJson<ListPayload<T>>(response);
  if (Array.isArray(payload)) {
    // An absent header is null, and Number(null) is 0: read it only when it says something.
    const header = response.headers.get('X-Total-Count')?.trim();
    return { data: payload, total: header ? Number(header) : undefined };
  }
  if (payload && Array.isArray(payload.data)) {
    return { data: payload.data, total: payload.total ?? undefined };
  }
  throw new Error(
    `Unrecognized list response from ${response.url || 'the server'}: expected an array or ` +
      `{ data, total }. Pass a \`parseList\` option to describe your API's shape.`,
  );
}

/** Is `err` the server's answer with one of these statuses? */
const _hasStatus = (err: unknown, ...statuses: number[]): boolean => err instanceof HttpError && statuses.includes(err.status);

/** Does the filter let every item through (`{ and: [] }`, what an "All" view may send)? */
const _isEmptyFilter = (filter: FilterExpression): boolean => 'and' in filter && filter.and.every(_isEmptyFilter);

/**
 * Run one request per id in parallel, skipping ids the server answers 404 for.
 *
 * The bulk half of the DataProvider contract: ids with no item are skipped, while any
 * other failure (403, 500, network) still rejects — with the first such error, in id
 * order, once every request has settled.
 */
async function _eachSkippingMissing<R>(ids: string[], op: (id: string) => Promise<R>): Promise<R[]> {
  const settled = await Promise.allSettled(ids.map(op));
  const done: R[] = [];
  for (const result of settled) {
    if (result.status === 'fulfilled') done.push(result.value);
    else if (!(result.reason instanceof HttpError && result.reason.status === 404)) {
      throw result.reason;
    }
  }
  return done;
}

/**
 * A conditional write lost (i2mint/zodal#118). Named `WriteConflict`, so `isWriteConflict` from
 * `@zodal/store` matches it; declared here because the `@zodal/store` on npm predates it.
 */
export class WriteConflictError extends Error {
  override name = 'WriteConflict';
  constructor(
    readonly id: string,
    readonly expected: string | number,
    /** The current version when the server said it, `undefined` when unknown or the item is gone. */
    readonly actual: string | number | undefined,
  ) {
    super(
      `Write conflict on ${JSON.stringify(id)}: version ${JSON.stringify(expected)} is no longer current` +
        (actual === undefined ? '' : ` (now ${JSON.stringify(actual)})`),
    );
  }
}

/** The versioned methods `createHttpProvider({ versioned: true })` adds. */
export interface HttpVersionedMethods<T> {
  getVersioned(id: string): Promise<{ item: T; version: string }>;
  updateIfVersion(id: string, data: Partial<T>, expected: string | number): Promise<{ item: T; version: string }>;
  deleteIfVersion(id: string, expected: string | number): Promise<void>;
}

export function createHttpProvider<T extends Record<string, any>>(
  options: HttpProviderOptions<T> & { versioned: true },
): DataProvider<T> & HttpVersionedMethods<T>;
export function createHttpProvider<T extends Record<string, any>>(options: HttpProviderOptions<T>): DataProvider<T>;
export function createHttpProvider<T extends Record<string, any>>(
  options: HttpProviderOptions<T>,
): DataProvider<T> {
  const { baseUrl, init, searchFields } = options;
  const idField = options.idField ?? 'id';
  const doFetch = resolveFetch(options.fetch);
  const toQuery = options.toQuery ?? _defaultToQuery;
  const parseList = options.parseList ?? _defaultParseList<T>;
  const capabilities: ProviderCapabilities = { ...CLIENT_SIDE_DEFAULTS, ...options.capabilities };

  const updateMethod = options.updateMethod ?? 'PATCH';
  const conflictRetries = options.conflictRetries ?? DEFAULT_CONFLICT_RETRIES;
  const ifMatchMode = options.ifMatch ?? 'auto';
  if (ifMatchMode !== 'auto' && ifMatchMode !== 'never') {
    throw new Error(`createHttpProvider: ifMatch must be 'auto' or 'never', got ${String(options.ifMatch)}`);
  }
  if (!Number.isInteger(conflictRetries) || conflictRetries < 0) {
    throw new Error(`createHttpProvider: conflictRetries must be a whole number >= 0, got ${String(options.conflictRetries)}`);
  }
  const scanPageSize = options.scanPageSize ?? DEFAULT_SCAN_PAGE_SIZE;
  if (!Number.isInteger(scanPageSize) || scanPageSize < 1) {
    throw new Error(`createHttpProvider: scanPageSize must be a whole number >= 1, got ${String(options.scanPageSize)}`);
  }
  const jsonHeaders = { 'Content-Type': 'application/json' };

  function itemUrl(id: string): string {
    return joinUrl(baseUrl, id);
  }

  /**
   * Split `getList` params into what the server handles (`delegated`, sent as the query
   * string) and the steps `applyQuery` must therefore `skip` client-side. The server pages only
   * when nothing is left to do after it: rows filtered or sorted here must all be here first.
   */
  function planQuery(params: GetListParams): {
    delegated: GetListParams;
    skip: NonNullable<ApplyQueryOptions['skip']>;
  } {
    const delegated: GetListParams = {};
    const skip = {
      filter:
        !!params.filter && _delegates(capabilities.serverFilter, _filterFields(params.filter)),
      sort:
        !!params.sort?.length &&
        _delegates(capabilities.serverSort, params.sort.map((s) => s.id)),
      search: capabilities.serverSearch,
      paginate: false,
    };
    skip.paginate =
      capabilities.serverPagination &&
      (skip.filter || !params.filter) &&
      (skip.sort || !params.sort?.length) &&
      (skip.search || !params.search);

    if (skip.filter) delegated.filter = params.filter;
    if (skip.sort) delegated.sort = params.sort;
    if (skip.search && params.search) delegated.search = params.search;
    if (skip.paginate && params.pagination) delegated.pagination = params.pagination;
    return { delegated, skip };
  }

  /** One list request; `total` is undefined when the server does not say (or says less than it sent). */
  async function fetchList(delegated: GetListParams): Promise<ParsedList<T>> {
    try {
      const response = await httpRequest(doFetch, { method: 'GET', url: withQuery(baseUrl, toQuery(delegated)), init });
      const { data, total } = await parseList(response);
      const count = typeof total === 'string' && (total as string).trim() ? Number(total) : total; // a SQL count, often
      return { data, total: typeof count === 'number' && count >= data.length ? count : undefined };
    } catch (err) {
      // Past the last page some servers answer "not found" rather than an empty page.
      if (_hasStatus(err, 404, 416) && (delegated.pagination?.page ?? 1) > 1) return { data: [] };
      throw err;
    }
  }

  /** What tells a row from another: its id, or all of it when it has none. */
  const keyOf = (row: T): unknown => row[idField] ?? JSON.stringify(row);

  /** The total to report for a page the server sent without one. See `HttpProviderOptions.parseList`. */
  async function totalFromPage(delegated: GetListParams, data: T[]): Promise<number> {
    const length = data.length;
    const { page, pageSize } = delegated.pagination ?? { page: 1, pageSize: length };
    const read = async (at: number, size: number) => (await fetchList({ ...delegated, pagination: { page: at, pageSize: size } })).data;
    const moreFollow = page * pageSize + 1;
    if (page === 1) {
      if (length === 0) return 0;
      if (delegated.pagination && length >= pageSize) return moreFollow;
      // Short: all there is, or the server's own page size. The next page at this size tells.
      const seen = new Set(data.map(keyOf));
      try {
        return (await read(2, length)).some((row) => !seen.has(keyOf(row))) ? moreFollow : length;
      } catch (err) {
        // It refuses that size, so it cannot be asked: a caller that stops early loses rows.
        if (_hasStatus(err, 400, 422)) return moreFollow;
        throw err;
      }
    }
    if (length >= pageSize) return moreFollow;
    // Short, or past the end: the first page says how long this server's pages are.
    const full = (await read(1, pageSize)).length;
    if (length > 0) return length < full ? (page - 1) * full + length : moreFollow;
    let last = { page: 1, length: full };
    for (let end = page; end - last.page > 1; ) {
      const middle = Math.floor((last.page + end) / 2);
      const found = (await read(middle, pageSize)).length;
      if (found) last = { page: middle, length: found };
      else end = middle;
    }
    return (last.page - 1) * full + last.length;
  }

  /**
   * Every row of a query a paginating server answers, page after page. The rules are those of
   * `walkPages` in `@zodal/store` (which the versions this package accepts do not export): the walk
   * ends at the server's total, on an empty page, or on pages with nothing new (at once with no
   * total, at the second in a row with one). A short page may be the server's own cap: the walk
   * goes on at that size, from the position read, and goes back when that brings nothing.
   */
  async function fetchAll(delegated: GetListParams, callerPageSize: number | undefined): Promise<T[]> {
    const rows: T[] = [];
    const seen = new Set<unknown>();
    let size = scanPageSize;
    let known: number | undefined;
    let stale = 0;
    let undo: { size: number; page: number } | undefined;
    let mayBeCapped = true;
    for (let page = 1; ; page++) {
      let answer: ParsedList<T>;
      try {
        answer = await fetchList({ ...delegated, pagination: { page, pageSize: size } });
      } catch (err) {
        if (!_hasStatus(err, 400, 422)) throw err;
        // A page size it refuses: back to the one it took, or to the one the app uses.
        if (undo) {
          ({ size, page } = undo);
          undo = undefined;
          mayBeCapped = false;
        } else if (page === 1 && callerPageSize !== undefined && callerPageSize < size) {
          size = callerPageSize;
          page = 0;
        } else throw err;
        continue;
      }
      const { data } = answer;
      // A `parseList` may still report the page's length for want of a total: not taken for one here.
      known = options.parseList && answer.total === data.length ? undefined : answer.total;
      const fresh = data.filter((row) => !seen.has(keyOf(row)));
      rows.push(...fresh);
      for (const row of fresh) seen.add(keyOf(row));
      if (known !== undefined && rows.length >= known) return rows;
      if (undo) {
        const back = undo;
        undo = undefined;
        if (data.length < size && !fresh.length) {
          ({ size, page } = back);
          mayBeCapped = false;
          continue;
        }
      }
      stale = fresh.length ? 0 : stale + 1;
      if (!data.length || stale >= (known === undefined ? 1 : 2)) break;
      if (mayBeCapped && data.length < size) {
        undo = { size, page };
        const position = (page - 1) * size + data.length;
        size = data.length;
        page = Math.floor(position / size); // the next page starts at or before the position read
      }
    }
    if (known !== undefined && rows.length < known) {
      console.warn(`[zodal] ${baseUrl}: read ${rows.length} rows of the ${known} the server counts; it repeats or hides some`);
    }
    return rows;
  }

  async function getOneItem(id: string): Promise<T> {
    const response = await httpRequest(doFetch, { method: 'GET', url: itemUrl(id), init });
    const item = await readJson<T>(response);
    if (item === undefined) {
      throw new Error(`GET ${itemUrl(id)} returned an empty body; expected the item.`);
    }
    return item;
  }

  /** `PUT` stores: the whole item to send for a partial `data`, and the ETag it was read at. */
  async function mergedForPut(id: string, data: Partial<T>, fresh = false): Promise<{ body: T; etag: string | null }> {
    // After a 412 the read must not come from a cache that still holds the tag that just failed.
    // The caller's own stricter mode stays.
    const isStricter = init?.cache === 'no-store' || init?.cache === 'reload';
    const response = await httpRequest(doFetch, { method: 'GET', url: itemUrl(id), init: fresh && !isStricter ? { ...init, cache: 'no-cache' } : init });
    const current = await readJson<T>(response);
    if (current === undefined) throw new Error(`GET ${itemUrl(id)} returned an empty body; expected the item.`);
    return { body: { ...current, ...data }, etag: response.headers.get('ETag') };
  }

  /** The ETag a `PUT` update sends as `If-Match`, or undefined. */
  function putTag(etag: string | null): string | undefined {
    if (ifMatchMode === 'never' || !etag) return undefined;
    return etag.startsWith('W/') && !options.versioned ? undefined : etag;
  }

  /**
   * `PUT` stores: read, merge, write with `If-Match`; on 412 with a tag sent, start over from a
   * fresh read, as long as that read shows the item moved on (with the same tag again, nothing says
   * a retry would go through: the 412 itself is thrown, listing what can cause it). A fresh read with
   * no usable tag ends in a conflict: writing without `If-Match` now would overwrite the writer the
   * 412 told us about.
   */
  async function putMerged(id: string, data: Partial<T>): Promise<T> {
    let failed: { tag: string; error: HttpError } | undefined;
    for (let attempt = 0; ; attempt++) {
      const { body, etag } = await mergedForPut(id, data, attempt > 0);
      const tag = putTag(etag);
      if (failed && tag === undefined) return conflictOr(failed.error, id, failed.tag);
      if (failed && failed.tag === tag) {
        failed.error.message += ` (a fresh read still shows the ETag ${tag}: a cache answered it, another change was undone meanwhile, the ETag is weak, or this server refuses every If-Match on PUT; only if the server itself does, pass ifMatch: 'never': the last write then wins)`;
        throw failed.error;
      }
      try {
        await httpRequest(doFetch, {
          method: 'PUT',
          url: itemUrl(id),
          init,
          body: JSON.stringify(body),
          headers: tag ? { ...jsonHeaders, 'If-Match': tag } : jsonHeaders,
        });
      } catch (err) {
        if (!(err instanceof HttpError && err.status === 412 && tag !== undefined)) throw err;
        if (attempt >= conflictRetries) return conflictOr(err, id, tag);
        failed = { tag, error: err };
        continue;
      }
      // The reply of a PUT is not trusted to be the item (it may be 204, or the body we sent).
      // The write is done, though: if the read-back fails, report what we sent rather than an error,
      // unless the caller aborted: they asked for no answer.
      return getOneItem(id).catch((err) => {
        if (init?.signal?.aborted) throw init.signal.reason ?? err;
        return body;
      });
    }
  }

  async function updateOne(id: string, data: Partial<T>): Promise<T> {
    if (updateMethod === 'PUT') return putMerged(id, data);
    const response = await httpRequest(doFetch, {
      method: updateMethod,
      url: itemUrl(id),
      init,
      body: JSON.stringify(data),
      headers: jsonHeaders,
    });
    // A 204 answer is legal; then the best we can honestly report is what we sent.
    return (await readJson<T>(response)) ?? ({ ...data, [idField]: id } as unknown as T);
  }

  async function deleteOne(id: string): Promise<void> {
    await httpRequest(doFetch, { method: 'DELETE', url: itemUrl(id), init });
  }

  /** The ETag a response carries; a versioned read without one is an error, not a guess. */
  function etagOf(response: Response, what: string): string {
    const etag = response.headers.get('ETag');
    if (!etag) throw new Error(`${what} returned no ETag; createHttpProvider({ versioned: true }) needs the backend to send one`);
    return etag;
  }

  /** 412 (If-Match failed) and 404/410 (gone) are a lost race; anything else is an error. */
  function conflictOr(err: unknown, id: string, expected: string | number): never {
    if (err instanceof HttpError && (err.status === 412 || err.status === 404 || err.status === 410)) {
      // A conflict stays a conflict whatever its body looks like; a `conflictVersion` of yours that throws is your bug and surfaces.
      const actual = options.conflictVersion ? options.conflictVersion(err.status, err.body) : _bodyEtag(err.status, err.body);
      throw new WriteConflictError(id, expected, actual);
    }
    throw err;
  }

  const versionedMethods: HttpVersionedMethods<T> = {
    async getVersioned(id) {
      const response = await httpRequest(doFetch, { method: 'GET', url: itemUrl(id), init });
      const version = etagOf(response, `GET ${itemUrl(id)}`);
      const item = await readJson<T>(response);
      if (item === undefined) throw new Error(`GET ${itemUrl(id)} returned an empty body; expected the item.`);
      return { item, version };
    },
    async updateIfVersion(id, data, expected) {
      let response: Response;
      let payload: unknown = data;
      if (updateMethod === 'PUT') {
        // Replace semantics: send the whole item, read at the version the caller expects.
        const read = await mergedForPut(id, data).catch((err) => conflictOr(err, id, expected));
        if (read.etag !== null && read.etag !== String(expected)) throw new WriteConflictError(id, expected, read.etag);
        payload = read.body;
      }
      try {
        response = await httpRequest(doFetch, {
          method: updateMethod,
          url: itemUrl(id),
          init,
          body: JSON.stringify(payload),
          headers: { ...jsonHeaders, 'If-Match': String(expected) },
        });
      } catch (err) {
        conflictOr(err, id, expected);
      }
      if (updateMethod === 'PUT') return versionedMethods.getVersioned(id);
      const item = await readJson<T>(response);
      const etag = response.headers.get('ETag');
      // Without the new item or ETag in the answer, read them back (one GET).
      if (item === undefined || !etag) return versionedMethods.getVersioned(id);
      return { item, version: etag };
    },
    async deleteIfVersion(id, expected) {
      try {
        await httpRequest(doFetch, { method: 'DELETE', url: itemUrl(id), init, headers: { 'If-Match': String(expected) } });
      } catch (err) {
        conflictOr(err, id, expected);
      }
    },
  };

  return {
    ...(options.versioned ? versionedMethods : {}),
    async getList(asked: GetListParams): Promise<GetListResult<T>> {
      const params = asked.filter && _isEmptyFilter(asked.filter) ? { ...asked, filter: undefined } : asked;
      const { delegated, skip } = planQuery(params);
      if (skip.paginate) {
        // The server did everything, and only it knows the true (pre-pagination) total.
        const { data, total } = await fetchList(delegated);
        return { data, total: total ?? (await totalFromPage(delegated, data)) };
      }
      // Whatever the server did not do, do here, over every row. Items are parsed fresh per response.
      const rows = capabilities.serverPagination ? await fetchAll(delegated, params.pagination?.pageSize) : (await fetchList(delegated)).data;
      const local = applyQuery(rows, params, { searchFields, skip });
      return { data: local.data, total: local.total };
    },

    getOne(id: string): Promise<T> {
      return getOneItem(id);
    },

    async create(data: Partial<T>): Promise<T> {
      // A client-chosen id that no item URL can name ('.', '..', '') is refused up front:
      // stored, it could never be read, updated or deleted again (zodal#131).
      const givenId = (data as Record<string, unknown>)[idField];
      if (givenId !== undefined && givenId !== null) itemUrl(String(givenId));
      const response = await httpRequest(doFetch, {
        method: 'POST',
        url: baseUrl,
        init,
        body: JSON.stringify(data),
        headers: jsonHeaders,
      });
      const created = await readJson<T>(response);
      if (created === undefined) {
        throw new Error(
          `POST ${baseUrl} returned an empty body. The provider needs the created item ` +
            `back (it cannot know the server-assigned ${idField}).`,
        );
      }
      return created;
    },

    update(id: string, data: Partial<T>): Promise<T> {
      return updateOne(id, data);
    },

    updateMany(ids: string[], data: Partial<T>): Promise<T[]> {
      return _eachSkippingMissing(ids, (id) => updateOne(id, data));
    },

    delete(id: string): Promise<void> {
      return deleteOne(id);
    },

    async deleteMany(ids: string[]): Promise<void> {
      await _eachSkippingMissing(ids, deleteOne);
    },

    getCapabilities(): ProviderCapabilities {
      // `versioned` is declared structurally: the @zodal/store on npm predates the field.
      return options.versioned ? ({ ...capabilities, versioned: true } as ProviderCapabilities) : { ...capabilities };
    },
  };
}
