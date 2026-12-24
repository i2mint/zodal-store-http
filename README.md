# zodal-store-http

zodal `DataProvider` adapters for a REST backend, over `fetch`. This is how a **browser**
talks to **your own API server** through zodal.

Two providers:

- **`createHttpProvider`** — full REST CRUD (`GET`/`POST`/`PATCH`/`DELETE`). The metadata half.
- **`createHttpBlobProvider`** — content served over HTTP, with **`getUrl()`**. The blob half.

`getUrl()` is the reason this package exists. It hands you a plain URL string for
`<video src>` — so the browser keeps HTTP range requests, and the video **streams and
seeks** instead of being downloaded whole into memory (which is what `getContent()` would
do).

## Install

```bash
npm install @zodal/store-http @zodal/core @zodal/store zod
```

## The point: today's backend, tomorrow's bucket

435 demo clips sit behind your API server. You address them through zodal:

```typescript
import { createBifurcatedProvider } from '@zodal/store';
import { createHttpProvider, createHttpBlobProvider } from '@zodal/store-http';

const clips = createHttpBlobProvider({
  baseUrl: '/api/kodokan/clips',        // ← your server serves the bytes
  contentFields: ['clip'],
  init: { credentials: 'include' },     // cookie-authenticated backend
});

const provider = createBifurcatedProvider({
  metadataProvider: createHttpProvider({ baseUrl: '/api/kodokan/techniques' }),
  contentProvider: clips,
  contentFields: ['clip'],
});

// In your component — the ONLY line that ever touches a URL:
videoEl.src = (await provider.getUrl('osoto-gari.mp4', 'clip'))!;
//            → '/api/kodokan/clips/osoto-gari.mp4'
```

The clips outgrow the server. You move the bytes to S3 and change **one factory call**:

```typescript
import { createS3BlobProvider } from '@zodal/store-s3';

const clips = createS3BlobProvider({          // ← was createHttpBlobProvider
  client: s3,
  bucket: 'kodokan-clips',
  publicBaseUrl: 'https://cdn.example.com',
  contentFields: ['clip'],
});
```

`videoEl.src` now reads `https://cdn.example.com/osoto-gari.mp4`, straight from the CDN,
with the API server out of the byte path entirely. **No component changed.** They all went
through `getUrl()`, and `getUrl()` is the seam.

That is the whole pitch: `@zodal/store-http` is the *today* half of a migration whose
*tomorrow* half is `@zodal/store-s3`, and the app never learns which one it's on.

## `createHttpProvider` — REST CRUD

| Method | Request |
|---|---|
| `getList(params)` | `GET {baseUrl}` (+ query, see below) |
| `getOne(id)` | `GET {baseUrl}/{id}` |
| `create(data)` | `POST {baseUrl}` (an existing id must be refused by the server, e.g. `409`; surfaces as `HttpError`) |
| `update(id, data)` | `PATCH {baseUrl}/{id}` |
| `updateMany(ids, data)` | N × `PATCH`, in parallel; ids answered `404` or `410` are skipped, any other error rejects |
| `delete(id)` | `DELETE {baseUrl}/{id}` |
| `deleteMany(ids)` | N × `DELETE`, in parallel; ids answered `404` or `410` are skipped, any other error rejects |

```typescript
const provider = createHttpProvider<Project>({
  baseUrl: '/api/projects',
  init: { credentials: 'include' },
});

const project = await provider.create({ name: 'New', priority: 3 });
const { data, total } = await provider.getList({
  filter: { field: 'priority', operator: 'gte', value: 2 },
  sort: [{ id: 'name', desc: false }],
  pagination: { page: 1, pageSize: 25 },
});
```

### Client-side by default, server-side when you say so

REST endpoints differ enormously in what they can do, so this provider assumes **nothing**:
by default it fetches the collection and evaluates filter / search / sort / pagination
**client-side** (through `applyQuery()` from `@zodal/store` — the same evaluator the
in-memory provider uses). `getCapabilities()` reports that honestly, so the UI layer is
never lied to.

Tell it what your server actually does, and it delegates exactly that much:

```typescript
createHttpProvider({
  baseUrl: '/api/projects',
  capabilities: {
    serverFilter: true,        // or ['status', 'tag'] — only these fields
    serverSort: true,
    serverPagination: true,
  },
});
```

> **Cost.** With `serverPagination: true`, a query whose filter, search or sort the server does not take reads every row (`scanPageSize` per request) and is filtered, sorted and paged client-side: a page of the server's, filtered here, would hold only its own matches. The answer covers every row the server hands out page by page (one that refuses pages past some limit gets a console warning), but each such query costs the whole collection (at least two or three requests when the server sends no total; 5000 rows are about 50 requests, one after another; more when the server caps its pages or leaves rows out of them), so delegate what your app uses.

### The default query convention

When a concern is delegated, the default `toQuery` emits — and only emits — this:

| Concern | Emitted as |
|---|---|
| pagination | `page=2&pageSize=25` (1-based page) |
| sort | `sort=-createdAt,name` (`-` prefix = descending, comma-separated) |
| search | `q=throw` |
| filter | `filter=<JSON-encoded FilterExpression>` |

Your backend spells them differently? That's a normal Tuesday. Override it:

```typescript
createHttpProvider({
  baseUrl: '/api/projects',
  capabilities: { serverPagination: true },
  toQuery: (params) => {
    const q = new URLSearchParams();
    if (params.pagination) {
      q.set('_page', String(params.pagination.page));
      q.set('_limit', String(params.pagination.pageSize));
    }
    return q;
  },
});
```

### The default list-response convention

`parseList` accepts either of the two shapes a REST list endpoint usually returns:

- a **bare array**, `[{...}, {...}]` — `total` from the `X-Total-Count` header if present;
- an **envelope**, `{ data: [...], total: 123 }`, or without `total` and with the same header.

**No total from a server that paginates.** `getList` then reports the count on the last page, and enough for one more page when more may follow, so a pager offers it and a caller that reads until `total` goes on. A full page costs nothing extra. After a page of another length (the last one, or a server with a page size of its own) one or two extra requests tell which; a page past the end costs a few, to find the end. The count supposes pages of one length, so a caller that reads page after page also stops on an empty page or one with nothing new (`walkPages` in `@zodal/store` does). Send `X-Total-Count` for a real count. A `parseList` of yours leaves `total` out when it does not know; it should not report the page's length.

Anything else is one option away:

```typescript
createHttpProvider({
  baseUrl: '/api/projects',
  parseList: async (response) => {
    const { items, count } = await response.json();
    return { data: items, total: count };
  },
});
```

### Options

| Option | Type | Default | Description |
|---|---|---|---|
| `baseUrl` | `string` | *required* | Collection endpoint |
| `idField` | `string` | `'id'` | Unique identifier field |
| `fetch` | `FetchLike` | `globalThis.fetch` | Injectable — mock in tests, wrap for retries/auth |
| `init` | `RequestInit` | — | Applied to every request (headers, `credentials`, `signal`) |
| `searchFields` | `string[]` | all string fields | Fields used by the client-side search fallback |
| `toQuery` | `(params) => URLSearchParams` | see above | Query encoding for delegated params |
| `parseList` | `(response) => {data,total?}` | see above | List-response normalization |
| `scanPageSize` | `number` | `100` | With `serverPagination`: rows per request when a query needs every row |
| `capabilities` | `Partial<ProviderCapabilities>` | all-client-side | What the server really does |
| `updateMethod` | `'PATCH' \| 'PUT'` | `'PATCH'` | The method writes use |
| `conflictRetries` | `number` | `3` | With `PUT`: re-read and re-merge this many times after a 412 |
| `ifMatch` | `'auto' \| 'never'` | `'auto'` | With `PUT`: send the ETag read as `If-Match`, or never (a server that does not honour it on PUT) |
| `conflictVersion` | `(status, body) => string \| undefined` | the body's `etag` | Current version from a 412 (`versioned` methods, and a `PUT` update out of retries) |

### Conditional writes (ETag / If-Match)

For a record several clients write (a lock, a shared document), turn on `versioned` when the backend sends `ETag`s and honours `If-Match`:

```ts
const docs = createHttpProvider({ baseUrl: '/api/docs', versioned: true });
const { item, version } = await docs.getVersioned('plan');   // version = the ETag
await docs.updateIfVersion('plan', { lock: 'me' }, version);  // PATCH with If-Match; 412 → WriteConflictError
```

`updateMethod: 'PUT'` sends writes as PUT for a store that writes `/{key}` by replacing it (default PATCH): each write reads the item first and sends the merged whole, so no field is lost (one extra GET), with `If-Match` whenever the read carried an ETag, versioned or not: if another client wrote in between, the 412 makes `update` re-read and re-merge (up to `conflictRetries` times, default 3) instead of overwriting their edit (then a `WriteConflictError`), and the result is read back (one more GET). A weak ETag (`W/"…"`, which proxies that compress responses produce) is not sent unless `versioned` is set, since it could not match under strong comparison. A server may send an ETag and still answer every `If-Match` PUT with 412: if the re-read shows the same ETag, `update` rejects with that 412 (an `HttpError` whose message lists the possible causes); otherwise, or with `conflictRetries: 0`, with a `WriteConflictError`. Such a server needs `ifMatch: 'never'`: writes are then last-write-wins, as before. A re-read after a 412 that carries no usable ETag also ends in a `WriteConflictError`, never in an unconditional write. If the read-back fails after the write went through, the merged item sent is returned (an abort rejects). `toQuery` and `parseList` already shape the listing, so an ETag REST store that answers like this (item JSON plus an `ETag` header, 412 on a stale `If-Match`) is configuration: `createHttpProvider({ baseUrl, versioned: true, updateMethod: 'PUT', parseList })`. A 412 whose body carries the current `etag` (e.g. `{ value, etag }`) puts it in `WriteConflictError.actual`; `conflictVersion(status, body)` reads other shapes.

For `updateIfVersion` and `deleteIfVersion`, a 412 (or a 404/410: the item is gone) rejects with `WriteConflictError` (named `WriteConflict`, so `isWriteConflict` from `@zodal/store` matches it), and nothing is written. Off by default: a backend that ignored `If-Match` would make every conditional write silently last-write-wins, so the capability is declared only when you say the backend supports it.

## `createHttpBlobProvider` — content, addressed by URL

Content-only. Pair it as the `contentProvider` of `createBifurcatedProvider` (above), or
use it standalone. `getList()` returns `{ data: [], total: 0 }` — listing is the metadata
provider's job.

```typescript
const clips = createHttpBlobProvider({
  baseUrl: '/api/kodokan/clips',
  contentFields: ['clip'],
});

await clips.getUrl('osoto-gari.mp4', 'clip');      // → '/api/kodokan/clips/osoto-gari.mp4'
await clips.getContent('osoto-gari.mp4', 'clip');  // → Uint8Array (only when you need bytes)
await clips.setContent('uchi-mata.mp4', 'clip', bytes);  // → PUT, returns a ContentRef with .url
```

### The path rule

One rule, used by reads *and* writes (but `urlFor` and `uploadUrlFor` give a whole address of their own):

- **one** content field → `{base}/{id}` — e.g. `/api/kodokan/clips/osoto-gari.mp4`
- **many** content fields → `{base}/{id}/{field}` — e.g. `/api/docs/blobs/42/thumbnail`

With a single content field the field name carries no information, and a URL ending in the
id — extension and all — is what a `<video>`, a CDN and a human all want.

### Where the bytes come from

| Given | `getUrl()` resolves to |
|---|---|
| nothing (default) | `{baseUrl}/…` — **your backend serves the bytes** |
| `publicBaseUrl` | `{publicBaseUrl}/…` — a CDN or public bucket |
| `urlFor` (may be async — presigning is a round-trip) | whatever it returns; wins over `publicBaseUrl` |

`getContent()` fetches **the same URL `getUrl()` returns** — one rule, not two.
**Writes go to `baseUrl`**, whatever the read strategy (you cannot `PUT` to a CDN), unless `uploadUrlFor` gives each upload an address of its own: see [Uploading without storage credentials](#uploading-without-storage-credentials-and-write-options). Deletes always go to `baseUrl`.

`getUrl()` here essentially never returns `null` (the signature allows it because other
adapters — in-memory, IndexedDB — genuinely cannot name a URL). An HTTP backend can always
name a URL for its own bytes. That is the point of this adapter.

### Options

| Option | Type | Default | Description |
|---|---|---|---|
| `baseUrl` | `string` | *required* | Content endpoint (serves and accepts bytes) |
| `contentFields` | `string[]` | *required* | Fields this provider manages |
| `idField` | `string` | `'id'` | Unique identifier field |
| `fetch` | `FetchLike` | `globalThis.fetch` | Injectable |
| `init` | `RequestInit` | — | Applied to every request |
| `publicBaseUrl` | `string` | — | Serve reads from a CDN / public bucket |
| `urlFor` | `(id, field) => string \| Promise<string>` | — | Full control; may presign |
| `writeMethod` | `'PUT' \| 'POST'` | `'PUT'` | How content is written |
| `contentTypeFor` | `(id, field, content) => string \| undefined` | inferred | Override the write `Content-Type` |

### Uploading without storage credentials, and write options

A browser should not hold bucket credentials. Have your backend mint a short-lived upload URL, and check limits before any byte leaves:

```ts
const images = createHttpBlobProvider({
  baseUrl: '/api/images',                       // deletes, and reads unless redirected
  publicBaseUrl: 'https://cdn.example.com',     // reads
  contentFields: ['image'],
  uploadUrlFor: (id, field, { mimeType, size }) =>
    fetch(`/api/images/${id}/upload-url?type=${mimeType}&size=${size}`).then((r) => r.json()), // { url, method?, headers? }
  validateContent: (_content, { mimeType, size }) => {
    if (!mimeType.startsWith('image/')) throw new Error('images only');
    if ((size ?? 0) > 2_000_000) throw new Error('2 MB at most');
  },
});

await images.setContent('sg_3f2a.svg', 'image', svg, {
  mimeType: 'image/svg+xml',
  cacheControl: 'public, max-age=31536000, immutable',
  ifAbsent: true,                               // If-None-Match: *; a 412 returns the stored ref (a 409 too, if it is there)
});
await images.headContent('sg_3f2a.svg', 'image'); // HEAD: { url, mimeType, size } or null, no bytes
```

The upload request carries only the headers `uploadUrlFor` returns (plus `Content-Type`), never `init`'s auth headers or cookies, and goes through `uploadFetch` (default `globalThis.fetch`), not your `fetch` wrapper. `uploadUrlFor` needs `urlFor` or `publicBaseUrl` so reads find the bytes. `validateContent` spares the user a failed upload; the server must still validate what it accepts. With `conditionalWrites: true` (the target honours `If-None-Match`, as S3/R2/GCS presigned PUTs do) `ifAbsent` is atomic and a 412 means "already stored"; by default it also checks with a HEAD first and is reported as `best-effort`. A 409 means it only when the content is then found there: S3 answers it to one of two writes at once, WebDAV when the folder does not exist. Reads say what is stored, so a CDN at `publicBaseUrl` that goes on answering 404 for a while after an upload makes `ifAbsent` write again: with such a CDN, have the write target honour `If-None-Match` and set `conditionalWrites` (a 409 then rejects while the CDN does not have the content: repeat the write). Ids of `.`, `..` or empty are refused: they cannot name an item in a URL path.

## Use from a menu

Both providers are also exported as descriptors (`@zodal/store` ≥ 0.2.2): name, runtime, options as a Zod schema, capabilities and a `supports()` check, so an app, a playground or an agent can list them and create one by name. `create` loads the provider module only when called.

```typescript
import { createFromDescriptor, redactOptions } from '@zodal/store/descriptor';
import { descriptor, blobDescriptor } from '@zodal/store-http'; // 'http', 'httpBlob'; runtime 'any'

const options = {
  baseUrl: '/api/projects',
  init: { credentials: 'include', headers: { Authorization: `Bearer ${token}` } },
  capabilities: { serverFilter: ['status'], serverSort: true },
};
const provider = await createFromDescriptor(descriptor, options);
redactOptions(descriptor, options); // headers → '[secret]'; credentials: 'include' stays
```

- `init.headers` is a secret as a whole (it carries `Authorization`); `init.credentials` is a fetch mode and stays visible. Headers are plain data here (an object or `[name, value]` pairs); pass a `Headers` instance to the factory directly.
- `fetch`, `toQuery`, `parseList`, `conflictVersion`, `urlFor`, `contentTypeFor`, `uploadUrlFor`, `validateContent`, `uploadFetch` and `init.signal` are live options: supplied in code, never shared or exported.
- `versioned` (http) and `conditionalWrites` (httpBlob) are plain data and show in the menu's capabilities (`versioned: true`; `contentIfAbsent: 'atomic'` vs `'best-effort'`).
- The menu's capabilities come from the `capabilities` option, exactly as `getCapabilities()` reports them.
- `supports()` checks for a global `fetch`; elsewhere, pass `fetch` and create the provider directly.

## Errors

Any non-2xx throws an `HttpError` carrying `status`, `statusText`, `method`, `url` and the
(truncated) response `body` — so the message alone tells you which call failed and why:

```
HTTP 500 Internal Server Error on GET /api/kodokan/clips — {"error":"disk full"}
```

A 404 or 410 on an item's own URL (`getOne`, `getVersioned`, `update`, `delete`) means that no item has this id: it is an `HttpNotFoundError`, an `HttpError` named `NotFound`, so `isNotFound` of `@zodal/store` 0.3 matches it. A server cannot say more than that: with a wrong `baseUrl` it answers 404 for every item too, and `getList` then rejects with a plain `HttpError`; and a server with no `PATCH` (or `PUT`, `DELETE`) route may answer 404 to every write, which then reads as a missing item although `getOne` finds it.

### Content that cannot be read or deleted

For `createHttpBlobProvider`, only a 404 or a 410 means that nothing is stored for a field: `getOne` then leaves the field out, and `delete` has nothing to do. Any other failure (a 5xx, a 403, a lost connection) rejects, so nothing that writes only what is absent can replace content it could not read. `getOne` reads every content field: one that cannot be read rejects the call, for the other fields too. `delete` tries every field before it rejects, so the call can be repeated, and `deleteMany` every item. `getList` answers only whether an id is held (`{ field: idField, operator: 'eq' }`); any other filter is an error. A reference to content (a `ContentRef`, as a bifurcated provider's items hold) is never stored as content: `update` leaves the field as it is when the reference is its own, and rejects any other; `create` rejects every one.

What the backend answers decides, so check these:

- **A backend with no `DELETE` route.** A 405 makes `delete` reject. Where content is not deleted over HTTP on purpose, pass a `fetch` that answers 204 to `DELETE`. Many servers answer 404 for a route they do not have, which reads as "nothing to delete": the content stays, and a later item with the same id gets it.
- **A `fetch` wrapper** must return the response whatever its status. One that throws on a 404 makes missing content read as a failure.

With `urlFor` giving presigned S3 URLs, grant the signer `s3:ListBucket`: without it S3 answers 403, not 404, for an object that is not there.

Behind `createBifurcatedProvider` of `@zodal/store` up to 0.2, `delete` and `update` pass over a failure of the content provider: the item goes, or is updated, and the content stays as it was. From 0.3 on they reject.

## Capabilities

| Capability | Supported |
|---|---|
| Create / Update / Delete | Yes |
| Bulk Update / Delete | Yes (N requests, not a bulk endpoint) |
| Upsert | No |
| Server Sort / Filter / Search / Pagination | **No by default** — client-side fallback. Opt in via `capabilities`. |
| Real-time | No |

## License

MIT
