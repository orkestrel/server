# Server

> A typed HTTP server for the `@orkestrel` line: a node-bound `Server` lifecycle entity
> that composes a middleware onion around a consumed `@orkestrel/router` dispatcher,
> beside the `HTTPError` vocabulary and a shared substrate for cookies, HMAC-signed
> tokens, content negotiation, ETag and Range, security headers, Server-Sent Events,
> and the body pipeline.

The server consumes `@orkestrel/router` — routing, matching, and dispatch are that
package's, never re-implemented here — mechanism, not product policy. Its node face
adds the upgrade seam, per-request connection-fact injection, and `discoverPort` over
`node:http` through that package's adapter helpers. Source:
[`src/server`](../src/server). Surfaced through the `@orkestrel/server` barrel
(aliased `@src/server` inside this repo).

## Surface

Bring your own `@orkestrel/router` dispatcher, mount middleware, and start:

```ts
import type { MiddlewareHandler } from '@orkestrel/server'
import { createServer } from '@orkestrel/server'
import { createDispatcher } from '@orkestrel/router'

interface State {
	readonly requestId: string
}

const dispatcher = createDispatcher<State>()
dispatcher.add({
	method: 'GET',
	path: '/users/:id',
	handler: (_request, context) =>
		Response.json({ id: context.params.id, requestId: context.state.requestId }),
})

const withRequestId: MiddlewareHandler<State> = async (_request, context, next) => {
	const response = await next()
	response.headers.set('X-Request-ID', context.state.requestId)
	return response
}

const server = createServer<State>({
	dispatcher,
	state: () => ({ requestId: crypto.randomUUID() }),
	middleware: [withRequestId],
})
const port = await server.start()
server.address // { address, family, port } for the bound listener
await server.stop()
```

A route handler reads `context.state` exactly as middleware wrote it — the
composed onion terminates in `dispatcher.handle(request, context.state)`, so
there is no second plumbing between the middleware seam and the router.

Cross-face and substrate usage appear under [Patterns](#patterns).

### Factories

| Name               | Kind     | Signature                                                             | Summary                                                                                                                                          |
| ------------------ | -------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `createNegotiator` | function | `() => NegotiatorInterface`                                           | Creates a `NegotiatorInterface` — the reusable content-negotiation machine over the weighted `Accept` family.                                    |
| `createServer`     | function | `<TState>(options: ServerOptions<TState>) => ServerInterface<TState>` | Creates a `ServerInterface` — the node face's HTTP server facade over a consumed `@orkestrel/router` dispatcher.                                 |
| `createSigner`     | function | `(secret: TokenSecret) => SignerInterface`                            | Creates a `SignerInterface` that holds one HMAC-SHA256 key per secret, each created at this call.                                                |
| `createStream`     | function | `(options?: StreamOptions) => SSEStreamInterface`                     | Creates an `SSEStreamInterface` — a generic Server-Sent-Events stream whose `response` is a fetch-standard streaming `Response` a route returns. |

### Startup ownership

| Name            | Kind  | Signature                          | Summary                                                                                                                  |
| --------------- | ----- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `ServerBinding` | class | `new () => ServerBindingInterface` | Owns one startup attempt's listening subscription and validated bound port. Implements exactly `ServerBindingInterface`. |

`Server` creates a binding per startup attempt. It retains the listening promise through failure
cleanup and records the native address before publishing the port. The error listener is installed
before cancellation, pending-listener settlement precedes forced close, and signal and deadline
cleanup finish before the start event is emitted.

### Constants

| Name                         | Kind  | Signature                          | Summary                                                                                                                                                                                                                            |
| ---------------------------- | ----- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DEFAULT_DRAIN_MS`           | const | `10000`                            | Names the default graceful-stop deadline `stop()` gives in-flight requests and claimed upgraded sockets, `10_000` ms.                                                                                                              |
| `DEFAULT_REQUEST_TIMEOUT_MS` | const | `300000`                           | Names the `node:http` default `requestTimeout`, `300_000` ms, which applies when `timeouts.request` is omitted.                                                                                                                    |
| `DEFAULT_HEADERS_TIMEOUT_MS` | const | `60000`                            | Names the cap of the `node:http` default `headersTimeout`, `60_000` ms: when `timeouts.headers` is omitted, the header timeout is the lesser of this cap and the request timeout.                                                  |
| `DEFAULT_BODY_LIMIT`         | const | `1048576`                          | Names the default maximum request body size `readBody` accepts before a 413, `1_048_576` bytes.                                                                                                                                    |
| `DEFAULT_DECOMPRESSED_LIMIT` | const | `16777216`                         | Names the default maximum decompressed request body size, `16_777_216` bytes — the zip-bomb cap the body pipeline's byte-counting `TransformStream` enforces when it transparently decompresses a `Content-Encoding` request body. |
| `SSE_HEADERS`                | const | `Readonly<Record<string, string>>` | Holds the SSE response headers a `Stream` sets on its response, merged under any caller `headers` so a caller repeating one of these keys replaces its value.                                                                      |
| `REQUEST_ID_PATTERN`         | const | `Readonly<RegExp>`                 | Defines the strict charset `isValidRequestId` requires an incoming `X-Request-ID` to match, `^[A-Za-z0-9_-]{1,200}$`.                                                                                                              |
| `RANGE_BOUND_PATTERN`        | const | `Readonly<RegExp>`                 | Defines the `1*DIGIT` form `parseRange` requires of a `Range` bound, `^[0-9]+$`.                                                                                                                                                   |
| `SSE_LINE_PATTERN`           | const | `Readonly<RegExp>`                 | Defines the line terminators of the SSE wire, `\r\n`, `\r`, and `\n`, which `serializeEvent` and `serializeComment` split text on.                                                                                                 |
| `COMPRESSIBLE_TYPES`         | const | `ReadonlySet<string>`              | Holds the bare `Content-Type` values `isCompressibleType` treats as compressible, beyond the `text/*` prefix and structured-suffix (`+json`, `+xml`) rules that helper also applies.                                               |
| `HTTP_ERROR_BRAND`           | const | `unique symbol`                    | Names the `Symbol.for`-interned brand `HTTPError` carries, `@orkestrel/server.HTTPError`, so `isHTTPError` recognizes an instance across package copies. A consumer never sets it by hand.                                         |
| `DEFAULT_ENCODINGS`          | const | `readonly Encoding[]`              | Lists the default `Encoding` content-codings the substrate offers, in preference order — `gzip` then `deflate`.                                                                                                                    |

### Helpers

| Name                     | Kind     | Signature                                                                                                                                                                                                                                       | Summary                                                                                                                                                                                                                                                                       |
| ------------------------ | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `compose`                | function | `<TState>(middleware: ReadonlyArray<MiddlewareHandler<TState>>, terminal: (request: Request, context: MiddlewareContext<TState>) => Promise<Response>) => (request: Request, context: MiddlewareContext<TState>) => Promise<Response>`          | Composes an ordered chain of `MiddlewareHandler` layers around a `terminal` handler into one request handler — the middleware seam.                                                                                                                                           |
| `wrapMiddleware`         | function | `<TState>(layer: MiddlewareHandler<TState>, next: (request: Request, context: MiddlewareContext<TState>) => Promise<Response>, known?: Map<Response, Response>) => (request: Request, context: MiddlewareContext<TState>) => Promise<Response>` | Wraps one middleware layer around its downstream handler, enforcing the one-call `next` invariant.                                                                                                                                                                            |
| `normalizeResponse`      | function | `(response: Response, known?: Map<Response, Response>) => Response`                                                                                                                                                                             | Returns a response whose headers a middleware can set: a copy of `response` when its headers are immutable and its status lies from 200 through 599, and `response` itself otherwise.                                                                                         |
| `supportsMutation`       | function | `(headers: Headers) => boolean`                                                                                                                                                                                                                 | Checks whether a `Headers` object accepts changes, leaving its entries as they were.                                                                                                                                                                                          |
| `parseCookies`           | function | `(header: string \| undefined) => Record<string, string>`                                                                                                                                                                                       | Parses a raw `Cookie:` request header into a `name → value` lookup.                                                                                                                                                                                                           |
| `isCookieName`           | function | `(value: string) => boolean`                                                                                                                                                                                                                    | Checks whether a string is a valid RFC 6265 cookie name — a non-empty run of cookie-token characters with no surrounding or interior whitespace.                                                                                                                              |
| `decodeCookieValue`      | function | `(raw: string) => string`                                                                                                                                                                                                                       | Decodes a cookie value with `decodeURIComponent`, falling back to the raw text when the value is not valid percent-encoding.                                                                                                                                                  |
| `isCookieAttribute`      | function | `(value: string) => boolean`                                                                                                                                                                                                                    | Checks whether a string is safe to interpolate as a `Set-Cookie` attribute value — the guard `serializeCookie` applies to a `Domain` and a `Path` before it emits them.                                                                                                       |
| `serializeCookie`        | function | `(name: string, value: string, options?: CookieOptions) => string`                                                                                                                                                                              | Serializes a cookie into a `Set-Cookie` header value — `name=value` plus its attributes.                                                                                                                                                                                      |
| `resolveSecure`          | function | `(secure: boolean \| undefined, encrypted: boolean) => boolean`                                                                                                                                                                                 | Resolves a cookie's effective `Secure` flag from its `CookieOptions` `secure` setting and whether the request arrived over TLS.                                                                                                                                               |
| `writeSignedCookie`      | function | `(headers: Headers, name: string, value: string, signer: SignerInterface, options?: CookieOptions) => Promise<void>`                                                                                                                            | Writes a signed cookie — HMAC-signs `value` with `signToken` and appends it as a `Set-Cookie` (the inverse of `readSignedCookie`).                                                                                                                                            |
| `readSignedCookie`       | function | `(request: Request, name: string, signer: SignerInterface) => Promise<string \| undefined>`                                                                                                                                                     | Reads and verifies a signed cookie off a request, returning the embedded value or `undefined` (the inverse of `writeSignedCookie`).                                                                                                                                           |
| `clearCookie`            | function | `(headers: Headers, name: string, options?: CookieOptions) => void`                                                                                                                                                                             | Clears a cookie — appends a `Set-Cookie` that expires it immediately (`Max-Age=0`).                                                                                                                                                                                           |
| `signToken`              | function | `(value: string, options: TokenOptions) => Promise<string>`                                                                                                                                                                                     | Signs a value into a stateless, HMAC-SHA256 token — `<payload>.<signature>`.                                                                                                                                                                                                  |
| `verifyToken`            | function | `(token: string, signer: SignerInterface) => Promise<string \| undefined>`                                                                                                                                                                      | Verifies a stateless token and returns its embedded value, or `undefined` for a malformed, tampered, or expired token.                                                                                                                                                        |
| `decodeTokenPayload`     | function | `(encoded: string) => string \| undefined`                                                                                                                                                                                                      | Decodes and narrows a signed token's base64url JSON payload, honoring its expiry — the shared decode step `verifyToken` applies after a signature match.                                                                                                                      |
| `normalizeSecret`        | function | `(secret: TokenSecret) => readonly [string, ...string[]]`                                                                                                                                                                                       | Normalizes a `TokenSecret` to its `[current, ...older]` list — the list a signer creates its keys from — refusing a malformed secret.                                                                                                                                         |
| `parseAcceptHeader`      | function | `(header: string) => readonly AcceptEntry[]`                                                                                                                                                                                                    | Parses a weighted `Accept` / `Accept-Encoding` / `Accept-Language` header into its q-sorted entries.                                                                                                                                                                          |
| `computeCodingQuality`   | function | `(entries: readonly AcceptEntry[], coding: string) => number`                                                                                                                                                                                   | Computes the client's quality (q) for one content-coding from the parsed `Accept-Encoding` entries — the scoring leaf `resolveCoding` runs over each offered coding.                                                                                                          |
| `resolveCoding`          | function | `<T extends string>(entries: readonly AcceptEntry[], available: readonly T[]) => T \| undefined`                                                                                                                                                | Picks the highest-scoring content-coding the server offers against already parsed `Accept-Encoding` entries — the shared selection leaf behind `negotiateEncoding` and a `Negotiator`'s `encoding` axis.                                                                      |
| `negotiateEncoding`      | function | `<T extends string>(header: string, available: readonly T[]) => T \| undefined`                                                                                                                                                                 | Selects the best content-coding for a raw `Accept-Encoding` header from the codings the server offers.                                                                                                                                                                        |
| `matchMediaType`         | function | `(entries: readonly AcceptEntry[], candidate: string) => MediaMatch \| undefined`                                                                                                                                                               | Reports the rank and quality of one `candidate` media type against the parsed `Accept` entries — the generic media-type primitive the `Negotiator`'s `negotiate` uses to score each `available` candidate.                                                                    |
| `computeLanguageQuality` | function | `(entries: readonly AcceptEntry[], candidate: string) => number`                                                                                                                                                                                | Computes the client's quality for one `candidate` language from the parsed `Accept-Language` entries — the scoring leaf the `Negotiator`'s `language` axis runs over each offered tag.                                                                                        |
| `isCompressibleType`     | function | `(type: string) => boolean`                                                                                                                                                                                                                     | Checks whether a `Content-Type` is worth compressing.                                                                                                                                                                                                                         |
| `computeBodyETag`        | function | `(body: Uint8Array<ArrayBuffer>, weak?: boolean) => Promise<string>`                                                                                                                                                                            | Computes a content `ETag` over a fully-buffered response body by using WebCrypto.                                                                                                                                                                                             |
| `unwrapETag`             | function | `(tag: string) => string`                                                                                                                                                                                                                       | Strips the weak indicator (`W/`) from an entity-tag, returning its opaque comparison body — the reduction `matchesETag` applies to each side before the RFC 7232 §2.3.2 weak comparison.                                                                                      |
| `matchesETag`            | function | `(header: string, etag: string) => boolean`                                                                                                                                                                                                     | Checks whether a request's `If-None-Match` header matches a resource's current `ETag` — the RFC 7232 §2.3.2 weak comparison.                                                                                                                                                  |
| `parseRange`             | function | `(header: string \| undefined, size: number) => RangeSpec \| undefined`                                                                                                                                                                         | Parses an HTTP `Range` request header against a known resource `size` — total, returning a `RangeSpec` or `undefined`.                                                                                                                                                        |
| `compareDigits`          | function | `(left: string, right: string) => number`                                                                                                                                                                                                       | Compares two `1*DIGIT` strings by their decimal value, at any length.                                                                                                                                                                                                         |
| `stripOWS`               | function | `(text: string) => string`                                                                                                                                                                                                                      | Strips the OWS of RFC 9110 § 5.6.3 — spaces and tabs, and no other character — from both ends of a text, in time linear in its length.                                                                                                                                        |
| `resolveOrigin`          | function | `(origin: string \| readonly string[], requestOrigin: string \| undefined) => string \| undefined`                                                                                                                                              | Resolves the `Access-Control-Allow-Origin` value for a request.                                                                                                                                                                                                               |
| `mergeVary`              | function | `(existing: string \| undefined, value: string) => string`                                                                                                                                                                                      | Merges a `Vary` value into an existing `Vary` header without duplication.                                                                                                                                                                                                     |
| `resolveSecurityHeader`  | function | `(value: string \| false \| undefined, fallback: string) => string \| undefined`                                                                                                                                                                | Resolves one opt-out, value-bearing security header.                                                                                                                                                                                                                          |
| `isValidRequestId`       | function | `(value: string) => boolean`                                                                                                                                                                                                                    | Checks whether a client-supplied `X-Request-ID` is safe to echo into a response header and `context.state`.                                                                                                                                                                   |
| `computeIPv6Network`     | function | `(address: string) => string \| undefined`                                                                                                                                                                                                      | Computes the `/64` network of a full IPv6 address, or `undefined` when the input is not a plain IPv6 address to collapse.                                                                                                                                                     |
| `computeClientKey`       | function | `(address: string) => string`                                                                                                                                                                                                                   | Collapses a client IP into its rate-limit bucket key — an IPv6 address to its `/64` network, an IPv4 (or IPv4-mapped) address unchanged.                                                                                                                                      |
| `serializeEvent`         | function | `(message: SSEMessage) => string`                                                                                                                                                                                                               | Serializes one `SSEMessage` to the SSE wire.                                                                                                                                                                                                                                  |
| `serializeComment`       | function | `(text: string) => string`                                                                                                                                                                                                                      | Serializes a comment to the SSE wire, one `: ` line per line of `text`.                                                                                                                                                                                                       |
| `isDangerousKey`         | function | `(key: string) => boolean`                                                                                                                                                                                                                      | Checks whether a key is a prototype-pollution vector — `__proto__`, `constructor`, or `prototype`, each of which can reach and mutate `Object.prototype` when it is assigned onto a normal object.                                                                            |
| `scrubPrototype`         | function | `(value: unknown) => unknown`                                                                                                                                                                                                                   | Strips the prototype-pollution keys from a parsed value in place, at every depth.                                                                                                                                                                                             |
| `collectRequestBody`     | function | `(request: Request, limit: number) => Promise<Uint8Array<ArrayBuffer>>`                                                                                                                                                                         | Collects a `Request` body into a single `Uint8Array`, enforcing a size limit.                                                                                                                                                                                                 |
| `parseEncoding`          | function | `(header: string \| null) => Exclude<Encoding, 'identity'> \| undefined`                                                                                                                                                                        | Parses a raw `Content-Encoding` header value into a decompressible `Encoding` — the boundary `readBody` coerces through to decide whether a request body needs transparent decompression.                                                                                     |
| `decompressRequestBody`  | function | `(bytes: Uint8Array<ArrayBuffer>, encoding: Exclude<Encoding, 'identity'>, cap: number) => Promise<Uint8Array<ArrayBuffer>>`                                                                                                                    | Decompresses an already-collected, `gzip`/`deflate`-encoded byte sequence transparently through `DecompressionStream`, capping the decompressed output — the zip-bomb defense.                                                                                                |
| `readBody`               | function | `(request: Request, options?: BodyOptions) => Promise<unknown>`                                                                                                                                                                                 | Collects and decodes a `Request` body — the shared body-collection pipeline surfaced to middleware and handlers as the middleware context's cached `body()`. An empty body and a malformed `application/json` body each decode to `undefined`.                                |
| `isHTTPError`            | function | `(value: unknown) => value is HTTPError`                                                                                                                                                                                                        | Narrows an unknown caught value to an `HTTPError`, including a subclass such as `ContentTooLargeError`, and recognizes an instance from another copy of this package through its own identity brand.                                                                          |
| `isServerError`          | function | `(value: unknown) => value is ServerError`                                                                                                                                                                                                      | Narrows an unknown caught value to a `ServerError` — the code-bearing refusal of a call the caller programmed.                                                                                                                                                                |
| `isAddressInfo`          | function | `(value: unknown) => value is AddressInfo`                                                                                                                                                                                                      | Checks whether a `node:net` `server.address()` return is the structured `AddressInfo` (carrying a numeric `port`) rather than a pipe `string` or `null` — the total, never-throwing narrow `discoverPort` and the `Server`'s own port resolution read the bound port through. |
| `probePort`              | function | `(port: number) => Promise<number>`                                                                                                                                                                                                             | Binds and closes a throwaway TCP server to resolve one available port.                                                                                                                                                                                                        |
| `discoverPort`           | function | `(preferred?: number) => Promise<number>`                                                                                                                                                                                                       | Finds a free TCP port — binds a throwaway `node:net` server on a `preferred` port where one is given and on an ephemeral port otherwise, reads the bound port, closes the server, and resolves that port.                                                                     |
| `buildErrorResponse`     | function | `(error: unknown, expose: boolean) => Response`                                                                                                                                                                                                 | Builds the response an error boundary sends for a thrown value: an `HTTPError` whose status the `Response` constructor admits keeps that status, and every other value renders a 500 whose message stays hidden unless `expose` is `true`.                                    |

### Classes

| Name                   | Kind  | Signature                                                                                                  | Summary                                                                                                                                                                                                      |
| ---------------------- | ----- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `HTTPError`            | class | `new (status: number, message: string, context?: Readonly<Record<string, unknown>>) => HTTPError`          | Represents an error a handler (or middleware) throws to produce an HTTP response of a specific status.                                                                                                       |
| `ContentTooLargeError` | class | `new (limit: number) => ContentTooLargeError`                                                              | Represents the `HTTPError` thrown when a request body exceeds the body pipeline's size limit — a `413 Content Too Large`.                                                                                    |
| `ServerError`          | class | `new (code: ServerErrorCode, message: string, context?: Readonly<Record<string, unknown>>) => ServerError` | Represents the error this package raises when a caller programmed a call the entity refuses, carrying `'STATUS'`, `'NEXT'`, `'EVENT'`, or `'SECRET'` as its code.                                            |
| `Negotiator`           | class | `new () => NegotiatorInterface`                                                                            | Represents the content-negotiation machine over the weighted `Accept` family — a reusable, cross-middleware entity rather than a middleware. Implements exactly `NegotiatorInterface`.                       |
| `Server`               | class | `new <TState>(options: ServerOptions<TState>) => ServerInterface<TState>`                                  | Represents the HTTP server facade — an observable `node:http` lifecycle composing this module's own middleware onion around a consumed `@orkestrel/router` dispatcher. Implements exactly `ServerInterface`. |
| `Stream`               | class | `new (options?: StreamOptions) => SSEStreamInterface`                                                      | Represents the Server-Sent-Events handle over an open, fetch-standard streaming `Response`. Implements exactly `SSEStreamInterface`.                                                                         |
| `Signer`               | class | `new (secret: TokenSecret) => SignerInterface`                                                             | Represents an HMAC-SHA256 signer that creates one `node:crypto` key per secret at construction and reuses it on every call. Implements exactly `SignerInterface`.                                            |

### Types

| Name                      | Kind      | Signature                                                                                                                                                                                                                                                                                                                                                                                               | Summary                                                                                                                                                                                                                                                              |
| ------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MiddlewareContext`       | interface | `{ url, method, state, connection, body(), abort() }`                                                                                                                                                                                                                                                                                                                                                   | Represents the composition context — plain data, one per request, shared by every middleware and, as `state`, by the route handlers behind the dispatcher.                                                                                                           |
| `NextFunction`            | type      | `() => Promise<Response>`                                                                                                                                                                                                                                                                                                                                                                               | Represents the downstream continuation a `MiddlewareHandler` invokes to run the rest of the onion — guarded so a second call within one invocation rejects.                                                                                                          |
| `MiddlewareHandler`       | type      | `(request: Request, context: MiddlewareContext<TState>, next: NextFunction) => Response \| Promise<Response>`                                                                                                                                                                                                                                                                                           | Represents one link in the middleware onion — runs around the rest of the chain.                                                                                                                                                                                     |
| `Connection`              | interface | `{ ip?, encrypted }`                                                                                                                                                                                                                                                                                                                                                                                    | Represents the per-request connection facts the server face injects — the only data that genuinely exists solely on the socket, surfaced so middleware and a consumer's `state` factory stay core-pure.                                                              |
| `TokenSecret`             | type      | `string \| readonly string[]`                                                                                                                                                                                                                                                                                                                                                                           | Represents a secret, or a `[current, ...older]` rotation list, for signing and verifying a stateless, HMAC-signed token.                                                                                                                                             |
| `SignerInterface`         | interface | `{ sign(), verify() }`                                                                                                                                                                                                                                                                                                                                                                                  | Represents an HMAC-SHA256 signer over the keys of one `TokenSecret`, held in `[current, ...older]` order.                                                                                                                                                            |
| `TokenOptions`            | interface | `{ signer, ttl? }`                                                                                                                                                                                                                                                                                                                                                                                      | Options for `signToken` — how a stateless, HMAC-signed token is minted.                                                                                                                                                                                              |
| `CookieOptions`           | interface | `{ path?, domain?, maxAge?, httpOnly?, secure?, sameSite? }`                                                                                                                                                                                                                                                                                                                                            | Represents the `Set-Cookie` attributes for `serializeCookie` (and any signed-cookie transport built over it).                                                                                                                                                        |
| `AcceptEntry`             | interface | `{ value, q }`                                                                                                                                                                                                                                                                                                                                                                                          | Represents one parsed entry of a weighted `Accept` / `Accept-Encoding` / `Accept-Language` header — a value and its quality weight, the element type `parseAcceptHeader` returns (sorted by `q` descending).                                                         |
| `MediaMatch`              | interface | `{ q, rank }`                                                                                                                                                                                                                                                                                                                                                                                           | Rates one candidate media type against a parsed `Accept` header — the quality and specificity `matchMediaType` reports for the best matching `AcceptEntry`.                                                                                                          |
| `Encoding`                | type      | `'gzip' \| 'deflate' \| 'identity'`                                                                                                                                                                                                                                                                                                                                                                     | Represents a content-coding the substrate compresses or decompresses with. Its members are the `Content-Encoding` and `Accept-Encoding` token vocabulary the substrate understands.                                                                                  |
| `FormatHandlerMap`        | type      | `Readonly<Record<string, (request: Request, context: MiddlewareContext<TState>) => Response \| Promise<Response>>>`                                                                                                                                                                                                                                                                                     | Represents a map of media type → handler for `NegotiatorInterface.format` — the content-negotiation dispatch table.                                                                                                                                                  |
| `NegotiatorInterface`     | interface | `{ negotiate(), encoding(), language(), format() }`                                                                                                                                                                                                                                                                                                                                                     | Represents content negotiation over the weighted `Accept` family — a reusable, cross-middleware machine (not itself a middleware).                                                                                                                                   |
| `SSEMessage`              | interface | `{ data, event?, id?, retry? }`                                                                                                                                                                                                                                                                                                                                                                         | Represents one Server-Sent Event to serialize to the wire.                                                                                                                                                                                                           |
| `StreamOptions`           | interface | `{ status?, headers? }`                                                                                                                                                                                                                                                                                                                                                                                 | Options for an `SSEStreamInterface` — how `createStream` opens the streaming response.                                                                                                                                                                               |
| `SSEStreamInterface`      | interface | `{ response, closed, write(), comment(), drain(), end() }`                                                                                                                                                                                                                                                                                                                                              | Represents a handle to write Server-Sent Events to an open, fetch-standard streaming `Response` — the generic streaming surface `createStream` returns over a `ReadableStream`.                                                                                      |
| `RangeSpec`               | type      | `{ readonly satisfiable: true; readonly start: number; readonly end: number; } \| { readonly satisfiable: false; }`                                                                                                                                                                                                                                                                                     | Represents the parsed outcome of an HTTP `Range` request header.                                                                                                                                                                                                     |
| `BodyOptions`             | interface | `{ limit?, decompression? }`                                                                                                                                                                                                                                                                                                                                                                            | Options for `readBody` — how the shared body-collection pipeline caps and decompresses a request body.                                                                                                                                                               |
| `ServerStatus`            | type      | `'idle' \| 'starting' \| 'listening' \| 'stopping' \| 'stopped'`                                                                                                                                                                                                                                                                                                                                        | Represents the `Server`'s lifecycle state.                                                                                                                                                                                                                           |
| `ServerErrorCode`         | type      | `'STATUS' \| 'NEXT' \| 'EVENT' \| 'SECRET'`                                                                                                                                                                                                                                                                                                                                                             | Represents the machine-readable category a `ServerError` carries — `'STATUS'` for a forbidden lifecycle call, `'NEXT'` for a second `next` call or one with an argument, `'EVENT'` for an SSE field the wire cannot carry, `'SECRET'` for a malformed signer secret. |
| `RequestLine`             | interface | `{ method, url }`                                                                                                                                                                                                                                                                                                                                                                                       | Identifies the request a server-level fault came from — its method and its parsed URL.                                                                                                                                                                               |
| `ResponseRecord`          | interface | `{ method, pathname, status, ms }`                                                                                                                                                                                                                                                                                                                                                                      | Records one finished request — the payload `ServerEventMap.response` carries.                                                                                                                                                                                        |
| `ServerEventMap`          | type      | `{ readonly start: readonly [port: number]; readonly request: readonly [method: string, pathname: string]; readonly upgrade: readonly [request: IncomingMessage, handled: boolean]; readonly error: readonly [error: unknown, request?: RequestLine]; readonly stop: readonly []; readonly drain: readonly [pending: number, upgraded: number]; readonly response: readonly [event: ResponseRecord]; }` | Represents the `Server`'s observable lifecycle events.                                                                                                                                                                                                               |
| `UpgradeHandler`          | type      | `(request: IncomingMessage, socket: Duplex, head: Buffer) => boolean`                                                                                                                                                                                                                                                                                                                                   | Represents a raw `node:http` protocol-upgrade claimant — registered through `ServerInterface.upgrade`.                                                                                                                                                               |
| `ConnectionStateFunction` | type      | `(connection: Connection) => TState`                                                                                                                                                                                                                                                                                                                                                                    | Derives a consumer's per-request `TState` from the adapter-injected `Connection` — `ServerOptions.state`, invoked once per request before the middleware onion runs.                                                                                                 |
| `ServerOptions`           | interface | `{ dispatcher, state, middleware?, host?, port?, drain?, limit?, expose?, report?, timeouts?, sockets?, on?, error? }`                                                                                                                                                                                                                                                                                  | Options for `createServer` — the dispatcher and per-request state factory the server requires, plus its listener, drain, boundary, timeout, socket-cap, and emitter knobs.                                                                                           |
| `ServerInterface`         | interface | `{ id, status, port, address, dispatcher, emitter, use(), upgrade(), start(), stop(), destroy() }`                                                                                                                                                                                                                                                                                                      | Represents the HTTP server facade — an observable `node:http` lifecycle that composes a middleware onion (this module's own middleware seam) around a consumed `@orkestrel/router` `DispatcherInterface`.                                                            |
| `ServerBindingInterface`  | interface | `{ pending, port, subscribe(), record() }`                                                                                                                                                                                                                                                                                                                                                              | Describes one startup attempt's listening subscription and validated bound port.                                                                                                                                                                                     |

Each interface's `readonly` data members stay Surface rows, and its call-signature
members are documented under [Methods](#methods). `ServerInterface.address` is the
bound node `AddressInfo` while the listener is active and `undefined` otherwise.

### Error identity and body iteration

The error guards and request readers expose these primitives.

| Name                            | Kind     | Signature                                                                                      | Summary                                                                               |
| ------------------------------- | -------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `SERVER_ERROR_BRAND`            | const    | `unique symbol`                                                                                | Names the identity brand carried by lifecycle errors across package copies.           |
| `CONTENT_TOO_LARGE_ERROR_BRAND` | const    | `unique symbol`                                                                                | Names the identity brand carried by body-limit errors across package copies.          |
| `isContentTooLargeError`        | function | `(value: unknown) => value is ContentTooLargeError`                                            | Recognizes a branded body-limit error, including subclasses and other package copies. |
| `iterateMediaMatches`           | function | `(entries: readonly AcceptEntry[], candidate: string) => Generator<MediaMatch, void, unknown>` | Yields matching media ranges through the first exact rejection.                       |
| `iterateRequestBody`            | function | `(request: Request, limit: number) => Generator<Promise<unknown>, never, unknown>`             | Yields the same lazily collected request-body promise on every read.                  |

## Methods

The public methods of `MiddlewareContext`, `NegotiatorInterface`,
`SSEStreamInterface`, `ServerBindingInterface`, `ServerInterface`, and
`SignerInterface` — every call-signature member listed (their `readonly` data
members stay Surface rows). `Negotiator`, `Server`, `ServerBinding`, `Stream`,
and `Signer` implement their interfaces exactly, so their tables also double as
each class's instance-method surface.

#### `MiddlewareContext`

`body` collects the request body once — byte-limited, transparently
decompressed, and prototype-scrubbed for JSON — and returns the same cached
promise to every later reader. `abort` aborts this exchange's own `signal` with
the given reason; a second call changes nothing, and no other exchange is
aborted.

```ts
import type { MiddlewareHandler } from '@orkestrel/server'

const requireBody: MiddlewareHandler<Record<string, never>> = async (_request, context, next) => {
	const body = await context.body() // the one cached read every later layer shares
	if (body === undefined) context.abort(new Error('A body is required.')) // aborts this exchange only
	return next()
}
```

| Method  | Returns            | Summary                                                                                                                                                                 |
| ------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `body`  | `Promise<unknown>` | Collects the request body once — byte-limited, transparently decompressed, and prototype-scrubbed for JSON — and returns the same cached promise to every later reader. |
| `abort` | `void`             | Aborts this exchange's own `signal` with the given reason — a second call changes nothing, and no other exchange is aborted.                                            |

#### `NegotiatorInterface`

`negotiate` is the generic media-type primitive; `encoding` / `language` are
its sibling axes over the same q-value parser; `format` is the dispatcher —
it reads the request `Accept`, negotiates a `FormatHandlerMap`'s keys, and
invokes the winner, or answers `406`. A media type matches case-insensitively,
so a key `Application/JSON` answers `Accept: application/json`. Every `format`
answer, the `406` included, carries `Vary: Accept` merged into any `Vary` the
handler set; the handler's response is returned as a copy, so a response with
immutable headers, such as `Response.redirect`, carries it too.

The axes diverge on an absent, empty, or unparseable header. `encoding`
resolves to `undefined` — no compression — rather than to the first offered
coding, because an absent `Accept-Encoding` makes identity the correct answer;
`negotiate` and `language` fall back to the first offered value instead.

| Method      | Returns                 | Summary                                                                                                                                                                                      |
| ----------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `negotiate` | `string \| undefined`   | Picks the best `available` value for a weighted `Accept`-style `header` — the generic media-type primitive (`encoding` / `language` build on it).                                            |
| `encoding`  | `Encoding \| undefined` | Picks the best `available` content-coding for an `Accept-Encoding` header — the coding axis of the same q-value parser (a bare `*` wildcard ⇒ the first `available`).                        |
| `language`  | `string \| undefined`   | Picks the best `available` language for an `Accept-Language` header — `negotiate` with a language-prefix match (`en` accepts `en-US`) and a bare `*` wildcard.                               |
| `format`    | `Promise<Response>`     | Dispatches to the handler whose media type the client most prefers — reads the request `Accept`, negotiates against `handlers`' keys, and invokes the winner; `406` when none is acceptable. |

#### `SSEStreamInterface`

The stream opens with one comment line, so the response pump has a first chunk
and the headers leave before the first event. `write` accepts every event
`serializeEvent` admits while open and returns whether the local
`ReadableStream` queue still has positive desired size afterward; for an
`event` or `id` with a line break, an `id` with a NUL, or a `retry` that is not
a non-negative safe integer, it throws a `ServerError` with code `'EVENT'` and
enqueues nothing. `comment` writes one comment line per line of its text, so a
comment never reaches a parser as a field or an event. A producer
receiving `false` parks on `drain` before writing again. This is process-local
queue state, not proof that the remote peer consumed bytes; the router's
drain-honoring response pump makes socket pressure stop pulls so the local
queue can faithfully signal that transport pressure. Ignoring the boolean
preserves the prior unconditional-enqueue behavior. The default queue strategy
counts chunks rather than their byte lengths, so a producer needing a byte
bound must also cap each individual event. The route must return `response`
before its producer awaits a `false` write or `drain()`, because no consumer
can pull the body before receiving that response; the opening comment fills
the queue, so a `drain()` before any write also waits on that pull.

| Method    | Returns         | Summary                                                                                                                                                                                                        |
| --------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `write`   | `boolean`       | Serializes and enqueues one `SSEMessage` to the wire, reporting whether the process-local queue still has capacity afterward — `false` also after the stream closes.                                           |
| `comment` | `void`          | Writes a `: text` SSE comment line — a keep-alive a conforming parser ignores, and a no-op after the stream closes.                                                                                            |
| `drain`   | `Promise<void>` | Parks until the process-local stream queue has capacity again — resolving on the consumer pull that restores it, or immediately when capacity is already available or the stream is closed, and never polling. |
| `end`     | `void`          | Ends the stream, completing the response — a no-op after the stream closes, and it settles any parked producer.                                                                                                |

#### `Stream`

The class exposes exactly the `SSEStreamInterface` methods, and no other. Its
`response` and `closed` data members stay Surface rows under
`SSEStreamInterface`.

```ts
import { Stream } from '@orkestrel/server'

const stream = new Stream()
void Promise.resolve().then(async () => {
	if (!stream.write({ event: 'token', data: 'hello' })) await stream.drain()
	stream.comment('keep-alive')
	stream.end()
})
// return stream.response from the route handler
```

| Method    | Returns         | Summary                                                                                                                                                                                                        |
| --------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `write`   | `boolean`       | Serializes and enqueues one `SSEMessage` to the wire, reporting whether the process-local queue still has capacity afterward — `false` also after the stream closes.                                           |
| `comment` | `void`          | Writes a `: text` SSE comment line — a keep-alive a conforming parser ignores, and a no-op after the stream closes.                                                                                            |
| `drain`   | `Promise<void>` | Parks until the process-local stream queue has capacity again — resolving on the consumer pull that restores it, or immediately when capacity is already available or the stream is closed, and never polling. |
| `end`     | `void`          | Ends the stream, completing the response — a no-op after the stream closes, and it settles any parked producer.                                                                                                |

#### `ServerBindingInterface`

`subscribe` opens the one-shot `listening` subscription before the native
server's `listen` call and retains it as `pending`; `record` validates the
native address after listening settles and retains its port. Reading `port`
before `record` accepted an address throws a `TypeError`, and `record` throws a
`TypeError` for a value that is not an `AddressInfo`.

```ts
import { createServer } from 'node:http'
import { ServerBinding } from '@orkestrel/server'

const binding = new ServerBinding()
const server = createServer()
const pending = binding.subscribe(server, new AbortController().signal)
server.listen(0, '127.0.0.1')
await pending
binding.record(server.address())
binding.port // the real bound port
```

| Method      | Returns                       | Summary                                                                                                                        |
| ----------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `subscribe` | `Promise<readonly unknown[]>` | Subscribes to the native server's one-shot `listening` event and retains the subscription as `ServerBindingInterface.pending`. |
| `record`    | `void`                        | Validates the native address and retains its port.                                                                             |

#### `ServerInterface`

`use` mounts middleware (one handler or an array); `upgrade`
registers a raw protocol-upgrade claimant; `start` binds the listener and
resolves the actually-bound port while accepting an optional caller
`AbortSignal`; `stop` gracefully drains then closes; `destroy` is the
terminal, idempotent teardown. An upgraded socket a handler claimed never holds
`stop` or `destroy` forever: the `stop` method drains it up to the `drain`
deadline and then destroys it, and the `destroy` method destroys it at once.

| Method    | Returns           | Summary                                                                                                                                                                                                                                                                                                                         |
| --------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `use`     | `void`            | Appends one middleware, or an array of them in order, to the onion, outer-to-inner in call order.                                                                                                                                                                                                                               |
| `upgrade` | `void`            | Registers an `UpgradeHandler` claimant that runs in registration order; a claimed socket is tracked until it closes.                                                                                                                                                                                                            |
| `start`   | `Promise<number>` | Binds the configured `host` and `port`, or an ephemeral port, under an optional caller `AbortSignal`, and resolves the actually-bound port.                                                                                                                                                                                     |
| `stop`    | `Promise<void>`   | Stops gracefully within the `drain` deadline: aborts every in-flight request's signal, drains in-flight requests and claimed upgraded sockets, then closes the listener; after a clean drain it ends each connection when no request exchange is open on it, and when the deadline expires it destroys every socket still open. |
| `destroy` | `Promise<void>`   | Tears down for good: force-closes the listener and every socket, then the emitter — terminal and idempotent from any state.                                                                                                                                                                                                     |

#### `SignerInterface`

`sign` uses the first key; `verify` walks the keys in `[current, ...older]`
order and returns at the first match. Neither creates a key: `createSigner`
creates every key at construction.

```ts
import { createSigner } from '@orkestrel/server'

const signer = createSigner(['current-secret', 'previous-secret'])
const signature = await signer.sign('payload')
await signer.verify('payload', signature) // true
await signer.verify('payload', 'not-a-signature') // false — refused before any key is read
```

| Method   | Returns            | Summary                                                                                                                                                        |
| -------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sign`   | `Promise<string>`  | Signs `message` with the first (current) key — the base64url HMAC-SHA256 of its UTF-8 bytes.                                                                   |
| `verify` | `Promise<boolean>` | Checks whether `signature` is the canonical base64url HMAC-SHA256 of `message` under any held key, walking the keys in order and returning at the first match. |

## Contract

These invariants hold across `src/server` ↔ `server.md`.

1. **Doc ↔ source bijection.** Every `function` / `class` / `interface` /
   `type` / `const` row in the `## Surface` tables is a real export of its
   source directory, and every export appears as a Surface row — exhaustive,
   both directions.
2. **Doc ↔ source method bijection.** The `## Methods` tables list exactly
   `MiddlewareContext`'s call-signature methods (`body`, `abort`) and
   `NegotiatorInterface`'s, `SSEStreamInterface`'s, `ServerBindingInterface`'s,
   `ServerInterface`'s, and `SignerInterface`'s public methods — exhaustive,
   both directions. `MiddlewareContext` has no implementing class, so the
   class half of the bijection covers only `Negotiator` / `Stream` /
   `ServerBinding` / `Server` / `Signer`, which expose the same public methods
   as their interfaces, no more.
3. **Status machine + bound address + restart-fresh-abort.**
   `idle → starting → listening → stopping → stopped`; `start()` from
   `listening`/`starting`/`stopping` rejects with a `ServerError` of code
   `'STATUS'`, carrying that status in its `context` and narrowed by
   `isServerError`; a request served by a restarted server is never born
   aborted; `address` is the real bound `AddressInfo`
   after a successful start and `undefined` before start and after stop or
   destroy; `stop()`/`destroy()` are idempotent no-ops from a state with
   nothing to tear down, so a `stop()` call from `idle`, `starting`, or
   `stopped` while no stop runs resolves at once; a `stop()` call made while
   a stop runs returns that stop's promise and resolves with it after the
   close, including a call made from a `stop` event listener or from a
   listener on an aborted request signal; `EADDRINUSE` rejects `start()` outright — no
   silent ephemeral fallback (use `discoverPort` up front for a
   guaranteed-free port). A `start()` call made after `destroy()` while an
   earlier `stop()` call has not yet resolved can be reset to `stopped` when
   that stop finishes.
4. **Startup is bounded and caller-cancellable.** `start(signal?)` observes
   caller cancellation only while binding; `timeouts.start` independently
   bounds the bind (`0` permits no startup window) and is an integer from 0
   through 2_147_483_647, or construction throws a `ContractError` of code `range`. Cancellation
   or deadline expiry closes the partial listener, clears the startup
   deadline, resets the entity to `idle`, and rejects; expiry rejects with a
   `DOMException` named `TimeoutError`, while caller cancellation rejects
   with that signal's `reason`. A later `start()` is therefore permitted.
   Aborting the caller signal after a successful start does not stop a live
   server.
5. **Graceful drain is event-driven, never a busy-loop.** `stop()` aborts
   every in-flight request's signal, arms a `@orkestrel/timeout` deadline, and parks on the
   drainable count reaching zero or the deadline firing (a wake-park, not
   polling); it then emits `drain` with the still-pending counts and closes
   the listener. The server counts the open request exchanges on each
   connection, because a pipelining client can hold several: an exchange
   opens when a request reaches the handler and stays open until its request
   message and its response have closed, which each does after it ends or is
   destroyed. The server attaches one `close` listener to the message and two
   to the response, for this count and the in-flight registry, and each
   leaves when it fires, so none outlives the exchange.
   After a clean drain the close destroys every connection with no open
   exchange. That covers an idle keep-alive connection. It covers a
   connection that never sent a request: Node doesn't count it as idle, and
   the `closeIdleConnections()` call alone would leave it holding the
   `stop()` call open until the peer drops it. It also covers a connection
   partway through its first or a later header block, because a graceful
   stop serves counted work and a request whose headers never completed is
   not counted. A connection that still carries an open exchange stays open,
   including one whose handler answered, for example with a `413` response,
   while its body still uploads: destroying it can reset the connection and
   lose that response. The server ends that connection when its last
   exchange completes, and the `stop()` call resolves after that connection
   closes. Node's `request` timeout bounds an upload that keeps sending after
   its response, unless `timeouts.request` is `0`, when no Node timeout bounds
   it. The deadline that bounds the drain therefore stays armed through the
   clean close's wait: when it
   expires before the server's `close` event, the server destroys every
   socket still open, as an expired drain does, so no connection holds the
   `stop()` call past the `drain` deadline. The `drain` event has already
   reported `[0, 0]` for that stop, because every response had finished at
   the clean drain. The cut ends the unread part of an upload its handler had
   already answered, and destroying that socket can also reset the
   connection and lose the answered response the peer has not yet read. No
   event reports that cut or that loss. An upload ends before the deadline
   only because the `buildRequest` function of the `@orkestrel/router`
   package reads a request body eagerly, whether or not the handler reads
   it. A request or an upgrade that a connection sends after the listener
   closes, such as one pipelined behind the end of that upload, is refused:
   the server destroys that connection before the request is counted or a
   handler sees it, so the `stop()` call waits only on work counted before
   the close. That refusal, and the clean close's destroy of a connection
   with no open exchange, can reset the connection when the kernel still
   holds bytes the server never read, as it does for a peer that pipelines a
   request behind a POST request; see
   [the pipelining section of RFC 9112](https://www.rfc-editor.org/rfc/rfc9112#section-9.3.2).
   After an expired drain the close destroys every socket and cuts the work
   still pending. No I/O callback runs between the drain's settle and the
   close, so a request that reached the handler by the close did so before
   the drain settled and was counted. A request Node answers itself never
   reaches the handler and is not counted: Node answers an unknown `Expect`
   value with a `417` response, so that connection carries no open exchange
   and the clean close destroys it. A request that reaches the server after
   the `stop()` call begins and before the listener closes, on a kept-alive
   connection or on a connection the listener accepts, is in-flight work:
   the drain waits for it, and its `request.signal` property is already
   aborted.
   Drainable work is every in-flight request plus every upgraded socket a
   handler claimed, because a long-lived upgraded connection is work a
   graceful stop lets finish rather than cuts mid-frame. `drain` carries
   both counts, which say whether a request or a claimed socket was cut; a
   cut during the clean close's wait reports `[0, 0]`. A claimed socket
   never holds `stop()` or `destroy()` open forever: Node detaches an
   upgraded socket from its own connection set, so neither
   `closeIdleConnections()` nor `closeAllConnections()` reaches it while
   `server.close()` still waits on it, and the server therefore tracks each
   claimed socket until it closes and destroys the survivors itself when the
   server closes. The claimant still owns the socket; tracking only watches
   it.
   A handler that wants a protocol-clean goodbye — a WebSocket close frame —
   sends it on the `stop` event, which fires before the drain begins, and the
   drain then settles on that close instead of running the deadline out. A
   socket nothing closes costs `stop()` the whole `drain` budget and is then
   cut, so lower `drain` for a faster shutdown.
6. **The built-in boundary is lifecycle machinery, not policy — one seam
   that spans setup and dispatch.** The `Server` wraps the whole per-request
   lifecycle in an inner phase and an outer phase of the same boundary. The
   inner phase covers only `buildRequest`: a malformed request (for example,
   an unparsable `Host`) answers a plain `400`, with no `error` emit, no
   `report` call, and no `response` emit, because nothing downstream ever ran
   and no parsed `Request` exists yet to derive its facts from. The outer
   phase covers everything after — a throwing `this.#state(connection)`
   through the middleware/dispatcher run — and renders a throw through
   `buildErrorResponse`, the one renderer a middleware boundary can call too:
   - A thrown `HTTPError` whose status `Response` admits renders as its own
     status and message, and a null body status (204, 205, or 304) renders
     with no body.
   - Any other throw renders `500` with its message hidden unless `expose` is
     set. That includes an `HTTPError` whose status no `Response` carries,
     such as 101, 600, `NaN`, or 200.5, and a returned response whose status
     lies outside 200 through 599, such as the 0 of `Response.error()`.
   - Each fault reaches the `error` event and the `report` sink once, with the
     same `(error, RequestLine)`: every throw except an `HTTPError` whose
     status the response carries and a throw after a peer disconnect the
     server read before the throw. A
     fault on the inner phase's `400` path, a failed write included, reaches
     both with no `RequestLine`, because no `Request` exists there.
   - A `report` sink that throws, or returns a promise that rejects, is
     contained, and the response still goes out. A rejected native promise
     whose species constructor cannot build a promise stays out of reach:
     its `constructor` lookup throws or yields a value that is neither
     `undefined` nor an object, its `Symbol.species` lookup throws or yields
     a value that is neither `undefined`, `null`, nor a constructor, or that
     constructor throws or never passes its executor callable resolve and
     reject functions. Such a promise refuses every reaction, so its
     rejection reaches `unhandledRejection`, which ends the process under
     Node's default unhandled-rejection mode.
   - A write that fails, at a header Node refuses or in the body after the
     headers went out, destroys the connection, so the client reads an abort,
     and is a fault, unless the peer disconnected first.
   - A peer disconnect the server read before the throw, the peer's FIN or a
     reset, is no fault: a throw after it emits no `error` and calls no
     `report`. A `stop()` cut, `destroy()`, and Node's 408 close are no peer
     disconnect, so a throw after one is a fault. A peer disconnect the server
     never read is reported the same way: a peer that leaves while the route
     leaves its body unread, under `timeouts.request: 0`, is a fault. A queued
     exchange of a pipelining client settles when its connection closes,
     whether or not Node has already destroyed its response through
     `abortOutgoing`: its `request.signal` aborts, and a throw after a peer
     disconnect is no fault.
   - A terminal catch over the whole exchange, the inner phase's `400`
     included, holds a throw from any step, the renderer and the write
     included, so no exchange rejects.

   A `response` event fires once for each response that finished, carrying
   `{ method, pathname, status, ms }`: `status` is the status the server
   wrote, and `ms` is the time from the exchange's acceptance to the last
   byte of its body, in whole milliseconds. `response` fires after Node hands
   the last byte to the operating system, so a peer that resets before it reads
   the answer leaves the record. A response whose peer disconnected
   first, a body-less answer included, a failed write, and the inner phase's
   `400` fire none. An exchange the server aborted through `context.abort` and
   then answered still fires one.

   In 0.0.28, the boundary rendered every thrown `HTTPError` with its own
   status, so a status the `Response` constructor refuses, such as 101 or
   600, threw out of the boundary and nothing caught it. `report` received
   only a throw that was not an `HTTPError`, and a promise it returned went
   unhandled. A failed write destroyed the connection with no `error` emit
   and no `report` call, and it still fired `response`.

7. **Upgrade fan-out is isolated, first-claimer-wins.** Registered
   `UpgradeHandler`s run in registration order; the first to return `true`
   claims the socket and stops the fan-out; a handler that throws is treated as
   declined (the throw surfaces on `error` with no request context — `error`'s
   second argument is `undefined` on the upgrade path, because no fetch
   `Request` exists there, only a raw `IncomingMessage` — and never crashes
   the process) and the fan-out continues; an upgrade nothing claims destroys
   the socket so it never leaks a dangling connection. A claimed socket is
   tracked until it closes, which is what item 5's drain and close act on —
   ownership stays with the claimant either way.
8. **Body read exactly once, capped, zip-bomb-safe, scrubbed.**
   `MiddlewareContext.body()` is lazy and cached, so a body-parsing middleware
   and the eventual handler both reading it consume the underlying stream
   exactly once; `readBody` caps the wire size (`ContentTooLargeError`/413 over
   `limit`), transparently decompresses a `gzip`/`deflate` body through a
   byte-counting `TransformStream` that aborts the instant decompressed output
   would exceed `decompression` (fail before materializing a decompression
   bomb, because `DecompressionStream` has no `maxOutputLength`), decodes an
   `application/x-www-form-urlencoded` body to a record whose repeated field
   keeps its last value, and scrubs `__proto__`/`constructor`/`prototype` keys
   from a parsed JSON or urlencoded body (`scrubPrototype`) before it is ever
   handed to application code. The scrub walks a worklist rather than the call
   stack, so a JSON body nested as deep as `limit` admits decodes without a
   stack overflow; any other content type decodes to text.
9. **Cookie + token jewels preserved.** `parseCookies` rejects a
   whitespace-padded name so a `'  __Host-x'` never reconciles into a
   protected `__Host-` name, and returns a null-prototype record, so a cookie
   named `constructor`, `toString`, or `__proto__` reads as an ordinary cookie
   and `readSignedCookie` resolves `undefined` for such a name when it is
   absent; `parseRange` reads the RFC 9110 § 14.1 grammar
   `range-unit "=" OWS range-set`: the unit matches `bytes`
   case-insensitively, `range-set` follows the § 5.6.1 list rule (empty
   elements skipped), OWS is a space or a tab and stands only around the field
   value, after `=`, and around a `,`, and each bound is `1*DIGIT` of any
   length, compared without `Number`. A non-member, such as `bytes=0x10-`,
   `bytes=5 -9`, `bytes=20-garbage`, or a `last-pos` below its `first-pos`, is
   ignored and the whole resource is served, as § 14.2 allows, and so is more
   than one range and a non-zero suffix range on an empty resource, which
   selects no window; `bytes=-0` is unsatisfiable. OWS is stripped with
   `stripOWS`, so the read stays linear in the header's length, a long run of
   spaces included; `serializeCookie` throws on a `Domain`/`Path`
   injection attempt rather than silently dropping it; a `sameSite: 'None'`
   cookie is always `Secure` regardless of the `secure` setting;
   `resolveSecure` derives `Secure` from the connection's TLS fact whenever
   `secure` is left `undefined` (omitted).
   Every token helper takes a `SignerInterface`, never a secret. `createSigner`
   creates one `node:crypto` key per secret at construction and none per call,
   and it throws a `ServerError` of code `'SECRET'` when the secret is not a
   string or a list of strings, when the list is empty, or when any entry is
   blank, with no secret text in the message or `context`. A `TokenSecret`
   rotation list signs with its first key and verifies against any of them;
   `verify` walks the keys in order and returns at the first match, so a valid
   token's timing reveals the position of the key that signed it, and an
   invalid one reads every key. `verify` answers `false` before reading a key
   for a signature that is not canonical base64url or does not decode to 32
   bytes, and compares the bytes only through `timingSafeEqual`. `verifyToken`
   resolves `undefined` for a malformed, tampered, or expired token; the
   expiry is HMAC-covered inside the signed payload. `verifyToken` and
   `readSignedCookie` reject only when the signer's `verify` rejects, which the
   signer `createSigner` returns never does, so a consumer signer's outage
   surfaces as an error, not as an invalid token. In 0.0.28, each token
   helper took a `TokenSecret` in place of a signer, `TokenOptions` carried
   `secret`, every call imported a WebCrypto key, and a blank secret entry
   was dropped rather than refused.
10. **Seam semantics: returning onion.** Each `MiddlewareHandler` receives a
    `next` that, called, runs the downstream chain and resolves its `Response`;
    not calling it short-circuits with the middleware's own `Response`; a
    second call to the same `next` within one invocation, or a call that
    passes an argument, rejects with a `ServerError` of code `'NEXT'`, and a
    refused call still spends the layer's one call — a
    middleware can transform the response (mutate after `await next()`),
    short-circuit, or abort the exchange (`context.abort(reason)`), but never
    replace the request or fork the chain. Every layer and the terminal
    receive the one `Request` the server built and the one context object.
    That rejection escapes into the request boundary, which carries no
    `status` for it and answers a generic 500. `next` resolves a response
    whose headers are immutable and whose status lies from 200 through 599,
    such as a `Response.redirect` or a `fetch` result, as a copy with the
    same body, status, status text, and headers, so a layer can set headers
    after `await next()`; it passes every other response through by identity.
    In 0.0.28, `next` took an optional `Request` and ran the downstream chain
    on it, so a layer could replace the request.
11. **The bag is the router's state.** `compose`'s `terminal` is
    `(request, context) => dispatcher.handle(request, context.state)` — the
    exact object every middleware wrote into `context.state` is what a route
    handler reads as `RouteContext.state`. No second plumbing.
12. **Connection facts are injected once, at the adapter boundary.**
    `Connection` (`ip`, `encrypted`) is built per-request from the raw
    socket and handed to `ServerOptions.state`; `context.connection` is that
    same object, whatever the `state` factory keeps — `X-Forwarded-For` is never
    implicitly trusted; a deployment behind a trusted proxy derives its own
    client key explicitly in `state` or in middleware. In 0.0.28, the context
    carried no `connection`, and only the `state` factory received the
    `Connection`.
13. **One abort signal per exchange.** The server builds one
    `AbortController` per exchange and passes its signal to the router's
    `buildRequest`, so `request.signal` aborts when the peer disconnects, when
    a layer calls `context.abort(reason)` (with that `reason`; a second call
    changes nothing), or when `stop()` runs, and on no other exchange's
    account, including the next one on the same keep-alive connection. The
    server keeps each in-flight exchange's controller in a registry until its
    response closes; `stop()` aborts each one, a request that
    arrives during the drain is served with its signal already aborted, and
    the `drain` event's pending count is the registry's size. No request
    signal links to a signal that outlives its exchange, so nothing per
    request stays reachable after the exchange ends. In 0.0.28, the server
    built a second `Request` whose signal linked the router's disconnect
    signal to one stop signal per run, through the `linkSignal` function of
    `@orkestrel/abort`, and the context carried no `abort`.
14. **Receipt timeouts are delegated to `node:http`.** `start()` passes
    `timeouts.headers`, `timeouts.request`, and `timeouts.keepalive` to
    `node:http`'s `createServer` as its `headersTimeout`, `requestTimeout`,
    and `keepAliveTimeout` options. `headers` bounds the receipt of the
    request headers, `request` the receipt of the whole request, and
    `keepalive` the idle wait of a kept-alive connection for its next
    request, to which Node adds its `keepAliveTimeoutBuffer`, 1_000 ms by
    default: a `keepalive` of 400 closes an idle connection after about
    1_400 ms. `0` disables each. An omitted one keeps Node's default:
    `DEFAULT_REQUEST_TIMEOUT_MS` for `request`, the lesser of
    `DEFAULT_HEADERS_TIMEOUT_MS` and `request` for `headers`, and Node's
    `keepAliveTimeout` default for `keepalive`. When `headers` or `request`
    passes while a response is being sent, Node closes the connection, which
    cuts that response short; otherwise, including after a response has
    finished while its upload continues, Node answers `408` and closes the
    connection. The server sets Node's
    `connectionsCheckingInterval` to `Math.ceil(m / 2)` milliseconds, where
    `m` is the smaller positive of `headers` and `request` as Node applies
    them, so each expires at most one such interval after it passes; with
    neither positive, Node keeps its own interval. Construction refuses,
    with a `ContractError` of code `range` that names the key and its limit, a `headers` or
    `request` that is not an integer from 0 through 2_147_483_647 and a
    `keepalive` that is not an integer from 0 through 2_147_482_647, because
    Node arms `keepalive` plus its buffer as one timer; and it refuses, with a
    `ContractError` of code `range` that names both keys, a `headers` above `request` while
    `request` is positive: Node's own `headersTimeout ≤ requestTimeout`
    relation. No server timeout bounds the response; a response deadline is
    a middleware's, such as the `createDeadline` middleware of
    `@orkestrel/middleware`, which aborts the exchange through
    `context.abort`. In 0.0.28, the server set these three as properties of
    the `node:http` server and left `connectionsCheckingInterval` at Node's
    30_000 ms, so a `headers` or `request` timeout expired up to 30_000 ms
    after it passed; construction accepted any non-negative finite number and
    refused a `headers` greater than `keepalive`.
15. **Socket caps map without policy.** `sockets.connections` /
    `sockets.headers` / `sockets.requests` apply directly to node's
    `maxConnections` / `maxHeadersCount` / `maxRequestsPerSocket` before bind.
    Each is optional, so omission preserves node's native default; `0` keeps
    each native meaning (reject all connections for `connections`, unlimited
    for `headers` and `requests`).
16. **Content negotiation is total and q-value-linear.** `parseAcceptHeader`
    is a single pass with no backtracking (ReDoS-safe); a `;q=0` entry is kept
    (an explicit rejection a caller must honor, never silently dropped); an
    absent/malformed `Accept` header resolves to the any-range (the first
    offered value/handler) rather than rejecting.
17. **`expose: false` leaks nothing; `HTTPError` messages always surface.** A
    generic (non-`HTTPError`) throw's message is hidden behind a fixed
    `'Internal Server Error'` string unless `expose` is explicitly `true`; an
    `HTTPError`'s own `message` is always client-facing (it is the handler's
    deliberate signal), independent of `expose`, when `Response` admits its
    status. An `HTTPError` whose status no `Response` carries renders as a
    generic throw.
18. **Error guards recognize independent package copies through an own identity brand.**
    A recognized value is a global Error with a derived prototype. Its own brand holds the
    value itself. The guard checks the declared status or code, message, and optional context.
    Object and callable contexts are accepted. Subclass names are unrestricted. Transparent
    proxies, unbranded look-alikes, and branded plain objects are rejected.
19. **SSE producers can cooperate with real process-local transport
    backpressure.** `SSEStreamInterface.write` returns `true` only while the
    underlying `ReadableStream` controller retains positive desired size after
    accepting the event. A `false` result tells a cooperative producer to await
    `drain()`; that promise parks without polling until a consumer pull restores
    capacity, or stream closure settles the wait. Because the router response
    pump stops pulling while `ServerResponse.write` is backpressured, a slow TCP
    consumer makes this queue fill and the producer park. The signal remains
    process-local — it does not prove remote receipt — and callers that ignore
    it retain the original unconditional-enqueue behavior. The queue's default
    strategy counts chunks, not their byte lengths, so a producer seeking a
    byte bound must also cap each individual event.

## Patterns

### Quickstart: dispatcher, middleware, lifecycle

`createServer` takes a dispatcher and a per-request state factory, `use`
mounts middleware around the dispatch, and `start`, `stop`, and `destroy`
run the lifecycle.

```ts
import type { MiddlewareHandler } from '@orkestrel/server'
import { createServer } from '@orkestrel/server'
import { createDispatcher } from '@orkestrel/router'

interface State {
	readonly requestId: string
	readonly ip: string | undefined
}

const dispatcher = createDispatcher<State>()
dispatcher.add({ method: 'GET', path: '/health', handler: () => new Response('ok') })

const logRequestId: MiddlewareHandler<State> = async (_request, context, next) => {
	const response = await next()
	response.headers.set('X-Request-ID', context.state.requestId)
	return response
}

const server = createServer<State>({
	dispatcher,
	state: (connection) => ({ requestId: crypto.randomUUID(), ip: connection.ip }),
})
server.use(logRequestId)
const port = await server.start()
await server.stop()
await server.destroy()
```

### Middleware ordering idiom

Middleware runs outermost-first (`middleware[0]` wraps everything after it).
A CORS handler must claim a preflight `OPTIONS` request before the
dispatcher's own auto-`OPTIONS` responder ever sees it — mount it earliest in
the array, ahead of anything that would short-circuit later.

```ts
import type { MiddlewareHandler } from '@orkestrel/server'
import { createServer } from '@orkestrel/server'
import { createDispatcher } from '@orkestrel/router'

interface State {
	readonly userId?: string
}

const cors: MiddlewareHandler<State> = async (request, _context, next) => {
	if (request.method === 'OPTIONS') return new Response(null, { status: 204 })
	return next()
}
const auth: MiddlewareHandler<State> = async (_request, _context, next) => {
	return next()
}

const dispatcher = createDispatcher<State>()
const server = createServer<State>({
	dispatcher,
	state: () => ({}),
	middleware: [cors, auth], // CORS claims preflights before dispatcher.handle's auto-OPTIONS
})
```

The dispatcher of the `@orkestrel/router` release that 0.0.31 depends on
answers a path that matches with no route for the method with `405` and an
`Allow` header that lists `OPTIONS`. It answers a `HEAD` with no `HEAD` route
by running the `GET` handler, cancelling that response's body, and sending its
status and headers alone, and an `OPTIONS` with no `OPTIONS` route with `204`
and the same `Allow`. In 0.0.28, a `405`'s `Allow` left out `OPTIONS`, and an
automatic `HEAD` left the `GET` body uncancelled.

### Typed state slices

Each middleware family publishes its own state-slice interface; a consumer
intersects the slices it mounts into one `TState` — no per-middleware generic
accumulation.

```ts
import type { MiddlewareHandler } from '@orkestrel/server'

interface TokenState {
	readonly userId?: string
}
interface RequestIdState {
	readonly requestId: string
}
type State = TokenState & RequestIdState

const withUser: MiddlewareHandler<State> = async (_request, context, next) => next()
```

### SSE route

A route returns the stream's `response` at once and pumps events into the
handle afterwards; a `write` that reports `false` is backpressure `drain`
waits out.

```ts
import type { SSEStreamInterface } from '@orkestrel/server'
import { createStream } from '@orkestrel/server'

async function pumpStream(stream: SSEStreamInterface): Promise<void> {
	if (!stream.write({ event: 'token', data: 'hello' })) await stream.drain()
	stream.comment('keep-alive')
	stream.end()
}

function streamHandler(): Response {
	const stream = createStream()
	void pumpStream(stream)
	return stream.response
}
```

### Graceful shutdown

The `stop()` call gives in-flight work up to the `drain` deadline, then
closes the listener; the `destroy()` call is the final, idempotent
teardown. In-flight work is requests and claimed upgraded sockets. An idle
keep-alive connection or a connection that never sent a request costs the
`stop()` call no wait. A connection whose request exchange is still open,
such as an upload still sending its body after the response, keeps the
`stop()` call waiting until that exchange completes or the same `drain`
deadline expires and cuts it. A request that such a connection sends after
the listener closes is refused, and its connection is destroyed. A second
`stop()` call made during the stop returns the first call's promise. The
`drain` option is an integer from 0 through 2_147_483_647 milliseconds, and
construction throws a `ContractError` of code `range` for any other value.

```ts
import { createServer } from '@orkestrel/server'
import { createDispatcher } from '@orkestrel/router'

const dispatcher = createDispatcher()
const server = createServer({ dispatcher, state: () => ({}), drain: 5_000 })
server.emitter.on('drain', (pending, upgraded) =>
	console.log(`drained with ${pending} requests and ${upgraded} sockets still open`),
)
await server.start()
await server.stop() // drains, then closes; the 5 s deadline cuts whatever still holds it
await server.destroy() // idempotent final teardown
```

A long-lived upgraded socket does not end by itself, so close it from the
`stop` event to keep the shutdown short. Without that the drain runs its whole
budget and the socket is cut instead.

```ts
import type { Duplex } from 'node:stream'
import { createServer } from '@orkestrel/server'
import { createDispatcher } from '@orkestrel/router'

const live = new Set<Duplex>()
const server = createServer({ dispatcher: createDispatcher(), state: () => ({}) })
server.upgrade((_request, socket) => {
	socket.write('HTTP/1.1 101 Switching Protocols\r\n\r\n')
	live.add(socket)
	return true
})
server.emitter.on('stop', () => {
	for (const socket of live) socket.end() // your protocol's clean goodbye
})
```

### Bounded startup and socket caps

`timeouts.start` bounds only listener startup; pass an `AbortSignal` to cancel
that same pending bind from the caller. Socket caps use one grouped option and
map directly to node's server properties.

```ts
import { createServer } from '@orkestrel/server'
import { createDispatcher } from '@orkestrel/router'

const controller = new AbortController()
const server = createServer({
	dispatcher: createDispatcher(),
	state: () => ({}),
	timeouts: { start: 5_000 },
	sockets: { connections: 1_000, headers: 100, requests: 1_000 },
})

// Calling controller.abort() while startup is pending cancels this bind.
const port = await server.start(controller.signal)
```

### Upgrade attach

An upgrade handler returns `true` to claim the socket, which ends the
fan-out and leaves the connection with that handler.

```ts
import { createServer } from '@orkestrel/server'
import { createDispatcher } from '@orkestrel/router'

const dispatcher = createDispatcher()
const server = createServer({ dispatcher, state: () => ({}) })
server.upgrade((_request, socket, _head) => {
	if (socket.destroyed) return false
	socket.write('HTTP/1.1 101 Switching Protocols\r\n\r\n')
	return true // claims the socket; a later handler never sees it
})
```

### Substrate direct use — tokens, cookies, negotiation

Each substrate helper stands on its own, so a caller reaches negotiation,
signed cookies, tokens, and capped decompression without a `Server`.

```ts
import type { MiddlewareContext } from '@orkestrel/server'
import {
	createNegotiator,
	createSigner,
	decodeTokenPayload,
	decompressRequestBody,
	readSignedCookie,
	signToken,
	verifyToken,
	writeSignedCookie,
} from '@orkestrel/server'

declare const context: MiddlewareContext<Record<string, never>>

const negotiator = createNegotiator()
negotiator.negotiate('text/html, application/json;q=0.9', ['application/json', 'text/html']) // 'text/html'
negotiator.encoding('gzip;q=1.0, deflate;q=0.8', ['gzip', 'deflate']) // 'gzip'
negotiator.language('en-US, en;q=0.8, fr;q=0.5', ['en', 'fr']) // 'en'
await negotiator.format(new Request('http://x'), context, {
	'application/json': (_request, _context) => Response.json({ ok: true }),
})

const signer = createSigner(['current-secret', 'previous-secret'])
const headers = new Headers()
await writeSignedCookie(headers, 'session', 'user-1', signer)
await readSignedCookie(
	new Request('http://x', { headers: { cookie: 'session=abc' } }),
	'session',
	signer,
)
await verifyToken('bad.token', signer) // undefined — a malformed token never rejects

const token = await signToken('client', { signer })
decodeTokenPayload(token.split('.')[0]) // 'client' — the shared decode step verifyToken applies after a signature match

const gzipped = new Uint8Array(
	await new Response(
		new Blob(['hi']).stream().pipeThrough(new CompressionStream('gzip')),
	).arrayBuffer(),
)
const body = await decompressRequestBody(gzipped, 'gzip', 1_048_576)
new TextDecoder().decode(body) // 'hi' — capped decompression, the zip-bomb defense
```

### Practices

- **The server consumes the router, never re-implements it** — bring your own
  `DispatcherInterface`; this package owns zero route matching — mechanism,
  not product policy.
- **Mount CORS before anything that could short-circuit an `OPTIONS`** — the
  ordering idiom under [Middleware ordering idiom](#middleware-ordering-idiom);
  the dispatcher's own auto-`OPTIONS` runs last.
- **Read `context.body()` through the cache, never `request.body` directly**
  — the stream is drained exactly once, capped and zip-bomb-safe.
- **Thread `request.signal` into downstream work** — it aborts on a client
  disconnect, on `context.abort`, or on server `stop()`.
- **Never derive a rate key from `X-Forwarded-For`** — use the injected
  `Connection.ip` (or your own trusted-proxy derivation).
- **Publish a state-slice interface per middleware family** — intersect the
  slices a consumer mounts into one `TState`, never a generic-accumulating
  chain.
- **`stop()` before `destroy()`** for a graceful shutdown; `destroy()` alone
  is the abrupt final teardown, idempotent from any state.
- **Close your upgraded sockets on the `stop` event** — the server tracks them
  so shutdown terminates, but only your handler speaks the protocol, so only
  it can close one cleanly before the deadline cuts it.
- **Install a `report` sink for observability** — its own throw and a promise
  it returns that rejects are contained, so the response still goes out;
  Contract item 6 names the rejected promises the server cannot adopt.

## Tests

- [`tests/guides.test.ts`](../tests/guides.test.ts) — the `## Surface` ↔ `src/server`
  bijection (value and type exports), the `NegotiatorInterface` / `SSEStreamInterface` /
  `ServerBindingInterface` / `ServerInterface` / `SignerInterface` ↔ implementing-class
  method bijections, and the equality gate:
  every `Summary` cell against its declaration's description paragraph, the titled
  `Substrate direct use — tokens, cookies, negotiation` fence against the `@example`
  block of that title (pinned so the titled pair cannot be retired silently), and the
  README pitch against this guide's tagline. It also runs the flagship fences and
  asserts the values their comments claim.
- [`tests/src/server/integration.test.ts`](../tests/src/server/integration.test.ts) —
  the exchange seam through a real `Server` over real sockets: one `Request` per
  exchange (a deadline layer's abort reaches the terminal, and a body-reading layer
  behind it reads the body), the `'NEXT'` refusal of every `next` argument,
  `context.connection` under a `state` factory that ignores it, `context.abort` on
  one exchange and on none beside it, the in-flight registry under `stop()`, the
  live-object count after thousands of requests, and response normalization of a
  redirect and a `fetch` result. Its boundary blocks answer every thrown
  `HTTPError` status from 100 through 999 and each returned status as `Response`
  admits it, run fit finding F3's table through the server and the renderer
  alike, and drive a body failure after the headers, a peer disconnect before
  the end, the `response` record, and the terminal catch. Its server matrix feeds a real `Server` and a bare
  `node:http` control the same bytes over raw sockets and frames each answer with the
  raw client's own parse: the `connectionsCheckingInterval` the live `node:http` server
  reads under each timeout shape; a header drip and a body drip that outlast their
  timeouts, each answered in the control's class no sooner than its timeout and within
  one and a half times it plus a scheduling slack; an idle keep-alive connection, closed
  in the control's class no sooner than `keepalive` and within `keepalive` plus Node's
  buffer and the slack;
  the routed `405`, automatic `HEAD`, and automatic `OPTIONS`; the
  framing class of a pipelined pair, conflicting or duplicate framing headers, an
  obsolete line fold, a bare LF, an oversized header block, and `100-continue` and
  unknown `Expect` values, with no `request` or `response` event where Node answers
  before the handler; and the server's own listeners per event on each message and
  response, at most two at the handler's entry and none after the exchange ends.
- [`tests/src/server/helpers.test.ts`](../tests/src/server/helpers.test.ts) —
  `compose` (outer-first ordering, double-`next` rejection, the refusal of a
  `next` argument, one request and context per chain, short-circuit,
  response transformation), `normalizeResponse` and its run memo, `supportsMutation`, cookie parse/serialize/
  attribute-injection guards, `resolveSecure`, `clearCookie` (expiry and
  accumulation), `computeCodingQuality`/`resolveCoding`/`negotiateEncoding`,
  the `ETag` hex digest, the `parseRange` tables of grammar members and
  non-members and its agreement with a reference recognizer of the RFC 9110
  grammar over an exhaustive walk and a seeded population, `compareDigits`,
  the cookie table of every `Object.prototype` name, the
  `serializeEvent` refusal table and its read-back through `@orkestrel/sse`,
  the scrub at the byte limit and on a self-referencing value, urlencoded
  bodies, and `discoverPort` (default, preferred, and
  taken-preferred-falls-back cases).
- [`tests/src/server/helpers.test.ts`](../tests/src/server/helpers.test.ts) also
  holds the token rows: base-build token bytes at one secret and at a rotation
  list, the `exp` clock bracket under a signature WebCrypto verifies, the
  malformed token table, the rejection a consumer signer's outage surfaces, and
  the `normalizeSecret` refusal.
- [`tests/src/server/Signer.test.ts`](../tests/src/server/Signer.test.ts) —
  the `'SECRET'` refusal table and every value the `createHostileValues` function builds, one key creation per
  secret at construction and none per call (read by a recorder over the
  `node:crypto` exports), first-key signing against `createHmac`, rotation
  answers, the key walk's early return, and the malformed signature table,
  each answered before any key is read.
  [`tests/src/server/Signer.bench.ts`](../tests/src/server/Signer.bench.ts)
  reads the `node:crypto` engine against WebCrypto and runs under no gate.
- [`tests/src/server/validators.test.ts`](../tests/src/server/validators.test.ts) —
  `isAddressInfo` narrowing over every shape `node:net`'s `server.address()`
  returns.
- [`tests/src/server/Negotiator.test.ts`](../tests/src/server/Negotiator.test.ts) —
  `negotiate`/`encoding`/`language`/`format`: exact vs subtype-wildcard vs
  any-range precedence, `;q=0` rejection semantics, q-tie server-order
  break, `format`'s 406 fallback and handler dispatch, case-insensitive keys,
  `Vary: Accept` on every `format` answer, the empty-header
  divergence between `encoding` and `negotiate`, and the proof that
  `encoding` and `negotiateEncoding` agree because they run one selection leaf.
- [`tests/src/server/Stream.test.ts`](../tests/src/server/Stream.test.ts) —
  the opened SSE response and its header merge order, the opening comment and
  the headers it sends through the router pump before any event, the
  serialized wire for events and comments, the refused fields, readiness/drain
  and ignore-the-signal behavior, and the ways the handle closes (`end`, and a
  consumer cancelling).
- [`tests/src/server/errors.test.ts`](../tests/src/server/errors.test.ts) —
  `HTTPError`/`ContentTooLargeError` shape and `isHTTPError` narrowing, and
  `ServerError` shape with `isServerError` narrowing for every declared code.
- [`tests/src/server/factories.test.ts`](../tests/src/server/factories.test.ts) —
  `createNegotiator`, `createServer`, `createSigner`, and `createStream` round-trips + factory
  return-type assertions, `createServer` option threading and construction
  guards, and `createStream` option threading.
- [`tests/src/server/Server.test.ts`](../tests/src/server/Server.test.ts) —
  the status matrix, restart-fresh-abort, caller-cancelled / timed-out / clean
  bounded startup, the edges of the `headers ≤ request` relation against
  `node:http`'s own refusal, the former `headers ≤ keepalive` refusals that
  construct and serve, the timeout values construction refuses with each key's limit,
  the `0` and limit values it accepts, and the `keepalive` edge one below Node's
  buffered-timer overflow, `EADDRINUSE` honesty, host/port binds, ephemeral default,
  connection / header / per-socket request caps, graceful-vs-forced drain,
  the clean stop that ends a never-used connection inside the deadline after
  the request in flight beside it finishes, the clean stop that counts and
  serves a kept-alive request sent during the drain with its signal aborted
  before it closes that idle connection, the clean stop that serves a
  kept-alive request sent during the drain and keeps that connection open
  until the drain settles, the clean stop that destroys a connection whose
  first or second header block never completed and one whose `417` answer
  left a withheld body pending, the clean stop whose drain waits for a
  response after its POST body ended and then ends that connection, the
  clean stop that keeps a connection whose `413` answer left its body
  uploading and ends it when the upload ends, the `drain` deadline that cuts
  that upload when it sends one more byte and stalls or keeps sending one
  byte at a time, the concurrent `stop()` call that returns the stop in
  flight and resolves with it after the close, the `stop()` call from `idle`
  or `starting` that resolves at once, the clean stop that
  refuses a request or an upgrade pipelined behind the end of that body after
  the listener closes, the held-upgraded-socket stop (drained to
  the deadline then cut, settled early when the claimant closes it, reported
  on `drain`, and force-closed by `destroy()`) against a no-socket control,
  20-parallel-none-dropped, connection facts threaded into state,
  `context.body()` caching, boundary mapping (`HTTPError`/other/`expose`), a
  `report` sink that throws, rejects, or returns a thenable that throws, the
  stop-signal-reaches-handlers case, and the real slow-TCP proof that an SSE
  producer parks at local queue pressure, resumes on drain, and stays bounded
  when cooperative while ignored readiness retains unconditional enqueue.

## See also

- [`AGENTS.md`](../AGENTS.md) — the rules this package is written to, including
  the design laws behind its emitter, its guards, and its
  documentation-as-contract.
- [`router.md`](router.md) — `@orkestrel/router`, the dispatcher this server
  consumes and never re-implements.
- [`abort.md`](abort.md) — `@orkestrel/abort`, the abort and signal-linking
  primitives behind the bounded startup and the drain's wake-park.
- [`emitter.md`](emitter.md) — `@orkestrel/emitter`, the `Server`'s lifecycle
  event map.
- [`contract.md`](contract.md) — `@orkestrel/contract`, the guards backing
  every construction boundary and untrusted read.
- [`README.md`](README.md) — the guides index.
