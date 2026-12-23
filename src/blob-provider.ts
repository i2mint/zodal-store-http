/**
 * HTTP Blob Provider: content-only storage served over HTTP — the URL half of zodal.
 *
 * Your backend already serves the bytes (`GET /api/kodokan/clips/osoto-gari.mp4`). This
 * provider makes that endpoint a `DataProvider` content half, so a collection can address
 * its media through zodal instead of through hand-built URL strings scattered across
 * components.
 *
 * **`getUrl()` is the point.** It returns a plain URL string a browser can put straight
 * into `<video src>` — so HTTP range requests survive, and the video streams and seeks
 * instead of being downloaded whole into memory (which is what `getContent()` would do).
 *
 * It is also the seam that survives a storage migration. Today `getUrl('osoto-gari.mp4',
 * 'clip')` answers `/api/kodokan/clips/osoto-gari.mp4`; swap this provider for
 * `createS3BlobProvider({ publicBaseUrl })` and the same call answers
 * `https://bucket.s3.../osoto-gari.mp4`. The components never learn that the bytes moved.
 *
 * Reads may be redirected away from the backend (`publicBaseUrl` / `urlFor` — a CDN, a
 * bucket, a presigner). **Writes always go to `baseUrl`**: you cannot `PUT` to a CDN.
 *
 * @example
 * ```typescript
 * import { createBifurcatedProvider } from '@zodal/store';
 * import { createHttpProvider, createHttpBlobProvider } from '@zodal/store-http';
 *
 * const provider = createBifurcatedProvider({
 *   metadataProvider: createHttpProvider({ baseUrl: '/api/kodokan/techniques' }),
 *   contentProvider: createHttpBlobProvider({
 *     baseUrl: '/api/kodokan/clips',
 *     contentFields: ['clip'],
 *     init: { credentials: 'include' },
 *   }),
 *   contentFields: ['clip'],
 * });
 *
 * videoEl.src = (await provider.getUrl!('osoto-gari.mp4', 'clip'))!;
 * ```
 */

import type { ContentRef } from '@zodal/core';
import type {
  DataProvider,
  GetListParams,
  GetListResult,
  ProviderCapabilities,
} from '@zodal/store';
import {
  HttpError,
  httpRequest,
  joinUrl,
  resolveFetch,
  toRequestBody,
  type FetchLike,
} from './http.js';

export interface HttpBlobProviderOptions {
  /**
   * The content endpoint base — where your backend serves (and accepts) the bytes.
   * E.g. `/api/kodokan/clips`.
   */
  baseUrl: string;
  /** Content field names this provider manages. */
  contentFields: string[];
  /** Field used as unique identifier. Default: `'id'`. */
  idField?: string;
  /**
   * `fetch` implementation. Default: `globalThis.fetch`. Inject to mock or wrap. A wrapper must return
   * the response whatever its status, as `fetch` does: this provider reads a 404 as "nothing stored",
   * and an error thrown in its place as a failure.
   */
  fetch?: FetchLike;
  /** Base `RequestInit` for every request — headers, `credentials: 'include'`, `signal`. */
  init?: RequestInit;
  /**
   * Serve reads from somewhere other than `baseUrl` — a CDN origin, a public bucket.
   *
   * `getUrl()` (and therefore `getContent()`) then resolves against this instead:
   * `${publicBaseUrl}/{contentPath}`. Writes still go to `baseUrl`.
   */
  publicBaseUrl?: string;
  /**
   * Full control over read-URL resolution. May be async — presigning is a round-trip.
   * Takes precedence over `publicBaseUrl`.
   */
  urlFor?: (id: string, field: string) => string | Promise<string>;
  /** HTTP method used to write content. Default: `'PUT'`. */
  writeMethod?: 'PUT' | 'POST';
  /**
   * Override the `Content-Type` sent when writing. Return `undefined` to keep the
   * inferred one (`application/octet-stream` for bytes, `text/plain` for strings,
   * `application/json` otherwise). Useful when the id carries the real type:
   * `contentTypeFor: (id) => (id.endsWith('.mp4') ? 'video/mp4' : undefined)`.
   */
  contentTypeFor?: (id: string, field: string, content: unknown) => string | undefined;
  /**
   * Upload somewhere other than `baseUrl`, without the browser holding storage credentials:
   * your backend mints a short-lived URL (an S3/R2/GCS presigned PUT) and this provider sends
   * the bytes there. Called once per write with the content's MIME type and size. The request
   * carries only the headers returned here (plus `Content-Type`), never `init`'s headers or
   * cookies, which belong to your backend. Reads still follow `urlFor`/`publicBaseUrl`; deletes
   * still go to `baseUrl`.
   */
  uploadUrlFor?: (
    id: string,
    field: string,
    info: { mimeType: string; size?: number },
  ) => Promise<UploadTarget> | UploadTarget;
  /**
   * Check content before any upload (size and type limits); throw to refuse the write.
   * A convenience for the user, not a defence: the server must validate what it accepts.
   */
  validateContent?: (content: unknown, info: { id: string; field: string; mimeType: string; size?: number }) => void | Promise<void>;
  /**
   * The `fetch` used for `uploadUrlFor` uploads. Default: `globalThis.fetch`, deliberately not the
   * `fetch` option: a wrapper that adds your backend's `Authorization` must not send it to the
   * storage host (S3 also rejects a request carrying two auth mechanisms).
   */
  uploadFetch?: FetchLike;
  /**
   * Whether the write target honours `If-None-Match: *` (S3, R2 and GCS presigned PUTs do; a
   * plain REST backend may not). `true` makes `ifAbsent` atomic and reports
   * `contentIfAbsent: 'atomic'`; the default `false` also checks with a HEAD first and reports
   * `'best-effort'`, since a backend that ignores the header would overwrite.
   */
  conditionalWrites?: boolean;
}

/** Where one upload goes (from `uploadUrlFor`). */
export interface UploadTarget {
  url: string;
  /** Default: the provider's `writeMethod`. */
  method?: 'PUT' | 'POST';
  /** Headers the presigned URL requires (they are part of its signature). */
  headers?: Record<string, string>;
}

/**
 * Per-write options; the same shape as `ContentWriteInit` in `@zodal/store` (i2mint/zodal#129),
 * declared here so this package works with `@zodal/store` 0.2.0.
 */
export interface ContentWriteOptions {
  /** The content's MIME type; wins over `contentTypeFor` and the inferred type. */
  mimeType?: string;
  /** Sent as `Cache-Control` on the write (a presigned URL must have signed it). */
  cacheControl?: string;
  /**
   * Write only when nothing is stored: sent as `If-None-Match: *`; a 412 answer means the
   * content already exists, and the existing content's reference is returned. So does a 409 when
   * the content is found there; else it rejects. The server (or storage) must honour
   * `If-None-Match`; S3 and R2 do for PUT.
   */
  ifAbsent?: boolean;
  /** Recorded on the returned reference. */
  hash?: string;
}

/** Did the server say that nothing is stored there? Only a 404 or a 410 says so. */
const isMissingBlob = (err: unknown): boolean => err instanceof HttpError && (err.status === 404 || err.status === 410);

const isContentRef = (value: unknown): value is ContentRef =>
  typeof value === 'object' && value !== null && (value as { _tag?: unknown })._tag === 'ContentRef';

/** Stored as it is, a reference would replace the content it stands for. */
function assertContent(id: string, field: string, value: unknown): void {
  if (isContentRef(value)) throw new Error(`createHttpBlobProvider: '${field}' of ${id} was given a reference to content, not content`);
}

function sizeOf(content: unknown): number | undefined {
  if (content instanceof Uint8Array) return content.byteLength;
  if (content instanceof ArrayBuffer) return content.byteLength;
  if (typeof Blob !== 'undefined' && content instanceof Blob) return content.size;
  if (typeof content === 'string') return new TextEncoder().encode(content).byteLength;
  return undefined;
}

export function createHttpBlobProvider<T extends Record<string, any>>(
  options: HttpBlobProviderOptions,
): DataProvider<T> & {
  setContent(id: string, field: string, content: unknown, opts?: ContentWriteOptions): Promise<ContentRef>;
  headContent(id: string, field: string): Promise<ContentRef | null>;
} {
  const { baseUrl, contentFields, init, publicBaseUrl, urlFor, contentTypeFor, uploadUrlFor, validateContent } = options;
  const conditionalWrites = options.conditionalWrites ?? false;
  const uploadFetch = resolveFetch(options.uploadFetch);
  if (uploadUrlFor && !urlFor && !publicBaseUrl) {
    throw new Error(
      'createHttpBlobProvider: uploadUrlFor sends the bytes somewhere other than baseUrl, so reads need urlFor or publicBaseUrl to find them',
    );
  }
  const idField = options.idField ?? 'id';
  const writeMethod = options.writeMethod ?? 'PUT';
  const doFetch = resolveFetch(options.fetch);
  const contentSet = new Set(contentFields);

  /**
   * The path rule, and it is the only one:
   * - **one** content field  → `{base}/{id}`        (`/api/kodokan/clips/osoto-gari.mp4`)
   * - **many** content fields → `{base}/{id}/{field}` (`/api/docs/blobs/42/thumbnail`)
   *
   * With a single content field the field name carries no information, and a URL that
   * ends in the id — extension and all — is what a `<video>`, a CDN and a human all want.
   * Reads and writes both use this path, against `publicBaseUrl`/`urlFor` and `baseUrl`
   * respectively.
   */
  function contentSegments(id: string, field: string): string[] {
    return contentFields.length === 1 ? [id] : [id, field];
  }

  function assertContentField(field: string): void {
    if (!contentSet.has(field)) {
      throw new Error(
        `'${field}' is not a content field of this provider ` +
          `(content fields: ${contentFields.join(', ') || 'none'})`,
      );
    }
  }

  /** Where the bytes are *read* from: `urlFor` > `publicBaseUrl` > `baseUrl`. */
  async function readUrl(id: string, field: string): Promise<string> {
    if (urlFor) return await urlFor(id, field);
    const base = publicBaseUrl ?? baseUrl;
    return joinUrl(base, ...contentSegments(id, field));
  }

  /** Where the bytes are *written* to. Always the backend — you cannot PUT to a CDN. */
  function writeUrl(id: string, field: string): string {
    return joinUrl(baseUrl, ...contentSegments(id, field));
  }

  async function putBlob(id: string, field: string, content: unknown, opts: ContentWriteOptions = {}): Promise<ContentRef> {
    assertContent(id, field, content);
    const { body, contentType } = toRequestBody(content);
    const mimeType = opts.mimeType ?? contentTypeFor?.(id, field, content) ?? contentType;
    const size = sizeOf(content);
    await validateContent?.(content, { id, field, mimeType, ...(size !== undefined ? { size } : {}) });
    const headers: Record<string, string> = { 'Content-Type': mimeType };
    if (opts.cacheControl) headers['Cache-Control'] = opts.cacheControl;
    if (opts.ifAbsent) {
      headers['If-None-Match'] = '*';
      if (!conditionalWrites) {
        // The target may ignore If-None-Match: look first (a race remains: best-effort).
        const existing = await headBlob(id, field);
        if (existing) return existing;
      }
    }
    try {
      if (uploadUrlFor) {
        const target = await uploadUrlFor(id, field, { mimeType, ...(size !== undefined ? { size } : {}) });
        await httpRequest(uploadFetch, {
          method: target.method ?? writeMethod,
          url: target.url,
          // Not `init`: its auth headers and cookies are for your backend, not for storage.
          init: init?.signal ? { signal: init.signal } : undefined,
          body,
          headers: { ...headers, ...target.headers },
        });
      } else {
        await httpRequest(doFetch, { method: writeMethod, url: writeUrl(id, field), init, body, headers });
      }
    } catch (err) {
      // 412: the precondition failed, so content is there. 409: from S3 another write of the same key
      // was under way (ConditionalRequestConflict), from WebDAV there is no such folder: look.
      const isStored = opts.ifAbsent && err instanceof HttpError && (err.status === 412 || (err.status === 409 && (await isFound(id, field))));
      if (isStored) return { _tag: 'ContentRef', field, itemId: id, url: await readUrl(id, field) };
      throw err;
    }
    return {
      _tag: 'ContentRef',
      field,
      itemId: id,
      url: await readUrl(id, field),
      mimeType,
      ...(size !== undefined ? { size } : {}),
      ...(opts.hash !== undefined ? { hash: opts.hash } : {}),
    };
  }

  /**
   * Is content stored, and where? A HEAD on the read URL; `null` on 404/410. A CDN may go on answering 404
   * for a while after an upload, so the backend that took the upload is asked then too.
   */
  async function headBlob(id: string, field: string): Promise<ContentRef | null> {
    const url = await readUrl(id, field);
    const response = (await head(url)) ?? (await headAtOrigin(id, field, url));
    if (!response) return null;
    const ref: ContentRef = { _tag: 'ContentRef', field, itemId: id, url };
    const type = response.headers.get('Content-Type');
    if (type) ref.mimeType = type;
    const length = response.headers.get('Content-Length');
    if (length !== null && /^\d+$/.test(length)) ref.size = Number(length);
    return ref;
  }

  /** The answer to a HEAD; `null` when nothing is stored there. */
  async function head(url: string): Promise<Response | null> {
    try {
      return await httpRequest(doFetch, { method: 'HEAD', url, init });
    } catch (err) {
      if (isMissingBlob(err)) return null;
      throw err;
    }
  }

  /** The same, asked of `baseUrl` when it takes the uploads and is not where reads go. One that answers no HEAD knows of nothing. */
  async function headAtOrigin(id: string, field: string, readFrom: string): Promise<Response | null> {
    const url = writeUrl(id, field);
    if (uploadUrlFor || url === readFrom) return null;
    try {
      return await head(url);
    } catch (err) {
      if (err instanceof HttpError && (err.status < 500 || err.status === 501)) return null;
      throw err;
    }
  }

  /** Is content there, for certain? A presigned GET answers a HEAD with 403, so its first byte is asked for then. */
  async function isFound(id: string, field: string): Promise<boolean> {
    try {
      return (await headBlob(id, field)) !== null;
    } catch {
      try {
        const response = await httpRequest(doFetch, { method: 'GET', url: await readUrl(id, field), init, headers: { Range: 'bytes=0-0' } });
        await response.body?.cancel();
        return true;
      } catch (err) {
        return err instanceof HttpError && err.status === 416; // there, and empty
      }
    }
  }

  async function getBlob(id: string, field: string): Promise<Uint8Array> {
    return readBytes(await readUrl(id, field));
  }

  async function readBytes(url: string): Promise<Uint8Array> {
    const response = await httpRequest(doFetch, { method: 'GET', url, init });
    return new Uint8Array(await response.arrayBuffer());
  }

  /**
   * Delete every content field of an item; one that was never stored is no failure. Any other failure
   * does not keep the other fields: the first is thrown once all were tried. Content left behind
   * without a word would go to a later item with this id.
   */
  async function deleteBlobs(id: string): Promise<void> {
    const failures: unknown[] = [];
    for (const field of contentFields) {
      try {
        await httpRequest(doFetch, { method: 'DELETE', url: writeUrl(id, field), init });
      } catch (err) {
        if (!isMissingBlob(err)) failures.push(err);
      }
    }
    if (failures.length > 0) throw failures[0];
  }

  /**
   * Item `id`'s stored fields. Only "nothing stored there" leaves a field out. Any other failure is
   * thrown: read as "no content", it would let a caller that writes only what is absent replace it.
   */
  async function readItem(id: string): Promise<Record<string, unknown>> {
    const result: Record<string, unknown> = { [idField]: id };
    for (const field of contentFields) {
      const url = await readUrl(id, field); // a 404 of `urlFor` itself is a failure: not in the `try`
      try {
        result[field] = await readBytes(url);
      } catch (err) {
        if (!isMissingBlob(err)) throw err;
      }
    }
    return result;
  }

  /**
   * The id a list call asks about, or `undefined` for a call without a filter. The bifurcated provider of
   * `@zodal/store` 0.2 asks "do you hold this id?" when `getOne` fails, and takes a total of 0 for "no
   * content", which `ifAbsent` then replaces. So a filter that cannot be answered here (another `idField`
   * than this provider's, for one) is an error, never a 0.
   */
  function askedId(params?: GetListParams): string | undefined {
    const filter = params?.filter as { field?: unknown; operator?: unknown; value?: unknown } | undefined;
    if (filter == null) return undefined;
    if (filter.field === idField && filter.operator === 'eq' && filter.value != null) return String(filter.value);
    throw new Error(`createHttpBlobProvider.getList answers no filter but { field: '${idField}', operator: 'eq' }: it holds content only`);
  }

  /** Write the content among `data`. All of it is checked first, so a refused reference leaves nothing half written. */
  async function writeContentFields(id: string, data: Record<string, unknown>, { isNew = false } = {}): Promise<void> {
    // An item read and written back holds references to its own content: unchanged. A new item has none yet.
    const isOwn = (field: string, value: unknown) => !isNew && isContentRef(value) && String(value.itemId) === String(id) && value.field === field;
    const written = Object.entries(data).filter(([field, value]) => contentSet.has(field) && value !== undefined && !isOwn(field, value));
    for (const [field, value] of written) assertContent(id, field, value);
    for (const [field, value] of written) await putBlob(id, field, value);
  }

  return {
    async getList(params?: GetListParams): Promise<GetListResult<T>> {
      // Content-only provider: the metadata provider does the listing. This one says only whether it holds an id.
      const id = askedId(params);
      if (id === undefined) return { data: [], total: 0 };
      const isHeld = Object.keys(await readItem(id)).some((key) => contentSet.has(key));
      return isHeld ? { data: [{ [idField]: id } as unknown as T], total: 1 } : { data: [], total: 0 };
    },

    async getOne(id: string): Promise<T> {
      return (await readItem(id)) as T;
    },

    async create(data: Partial<T>): Promise<T> {
      if (data[idField] == null) throw new Error(`createHttpBlobProvider: content cannot be stored without an id (the data has no '${idField}')`);
      const id = String(data[idField]);
      await writeContentFields(id, data as Record<string, unknown>, { isNew: true });
      return { [idField]: id } as unknown as T;
    },

    async update(id: string, data: Partial<T>): Promise<T> {
      await writeContentFields(id, data as Record<string, unknown>);
      return { [idField]: id } as unknown as T;
    },

    async updateMany(ids: string[], data: Partial<T>): Promise<T[]> {
      return Promise.all(
        ids.map(async (id) => {
          await writeContentFields(id, data as Record<string, unknown>);
          return { [idField]: id } as unknown as T;
        }),
      );
    },

    async delete(id: string): Promise<void> {
      await deleteBlobs(id);
    },

    async deleteMany(ids: string[]): Promise<void> {
      // Wait for all, also when one fails: one still under way could remove what the caller stores next.
      const results = await Promise.allSettled(ids.map((id) => this.delete(id)));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    },

    getCapabilities(): ProviderCapabilities {
      return {
        canCreate: true,
        canUpdate: true,
        canDelete: true,
        canBulkUpdate: true,
        canBulkDelete: true,
        canUpsert: false,
        serverSort: false,
        serverFilter: false,
        serverSearch: false,
        serverPagination: false,
        bifurcated: false,
        contentFields: [...contentFields],
        // Honoured through If-None-Match: * (the server or storage must support it).
        ...({ contentIfAbsent: conditionalWrites ? 'atomic' : 'best-effort' } as Partial<ProviderCapabilities>),
      };
    },

    /**
     * The headline method: a plain URL string for `<video src>` / `<img src>` /
     * `<a download>`. Range requests intact, so the browser streams and seeks.
     *
     * Never `null` here — an HTTP backend can *always* name a URL for its own bytes.
     * That is the entire reason this adapter exists.
     */
    async getUrl(id: string, field: string): Promise<string | null> {
      assertContentField(field);
      return readUrl(id, field);
    },

    /**
     * The bytes themselves. Correct for "read this file and process it"; wrong for
     * anything the browser renders by URL — use `getUrl()` there.
     */
    async getContent(id: string, field: string): Promise<unknown> {
      assertContentField(field);
      return getBlob(id, field);
    },

    async setContent(id: string, field: string, content: unknown, opts?: ContentWriteOptions): Promise<ContentRef> {
      assertContentField(field);
      return putBlob(id, field, content, opts);
    },

    /** Is content stored for this field, and where? A HEAD request, no bytes transferred. */
    async headContent(id: string, field: string): Promise<ContentRef | null> {
      assertContentField(field);
      return headBlob(id, field);
    },
  };
}
