import type { ServerAppState } from '../../setupServer.js'
import { getEventListeners } from 'node:events'
import net from 'node:net'
import { describe, expect, expectTypeOf, it } from 'vitest'
import type {
	Connection,
	MiddlewareContext,
	MiddlewareHandler,
	NextFunction,
	SignerInterface,
} from '@src/server'
import { decodeBase64URL, encodeBase64URL } from '@orkestrel/codec'
import { attempt, isArray, isNumber, isRecord } from '@orkestrel/contract'
import { createDispatcher } from '@orkestrel/router'
import { createSSEParser } from '@orkestrel/sse'
import { createRecorder, waitForCondition } from '@orkestrel/test'
import {
	buildErrorResponse,
	clearCookie,
	compose,
	wrapMiddleware,
	collectRequestBody,
	computeBodyETag,
	computeClientKey,
	computeCodingQuality,
	computeIPv6Network,
	computeLanguageQuality,
	compareDigits,
	ContentTooLargeError,
	createSigner,
	decodeCookieValue,
	decompressRequestBody,
	DEFAULT_BODY_LIMIT,
	discoverPort,
	HTTPError,
	isCompressibleType,
	isCookieAttribute,
	isCookieName,
	isDangerousKey,
	supportsMutation,
	isServerError,
	isValidRequestId,
	matchesETag,
	matchMediaType,
	mergeVary,
	negotiateEncoding,
	normalizeResponse,
	normalizeSecret,
	parseAcceptHeader,
	parseCookies,
	parseEncoding,
	parseRange,
	readBody,
	readSignedCookie,
	resolveCoding,
	resolveOrigin,
	resolveSecure,
	resolveSecurityHeader,
	scrubPrototype,
	serializeComment,
	serializeCookie,
	serializeEvent,
	ServerError,
	signToken,
	stripOWS,
	unwrapETag,
	verifyToken,
	writeSignedCookie,
} from '@src/server'
import { buildContext } from '../../setup.js'
import {
	BOUNDARY_RENDER_CASES,
	buildMalformedTokens,
	SignerOutage,
	SERVER_BASE_TOKENS,
	SIGNER_SECRETS,
	SERVER_EVENT_MESSAGES,
	SERVER_EVENT_REFUSALS,
	SERVER_BOM,
	SERVER_GROWTH_BOUND,
	SERVER_GROWTH_SIZE,
	SERVER_NBSP,
	SERVER_SCRUB_ARRAY_BOUND,
	SERVER_SCRUB_RECORD_BOUND,
	SERVER_RANGE_SHAPES,
	SERVER_WIDE_SPACE,
	SERVER_PROTOTYPE_NAMES,
	SERVER_RANGE_ADMITTED,
	SERVER_RANGE_REFUSED,
	ServerObservation,
	ServerUserState,
	buildServerCycle,
	buildServerRangePopulation,
	buildServerRangeWalk,
	compareServerCost,
	measureServerGrowth,
	recognizeServerRange,
	compressServerFixture,
	createTraceLayer,
	countLiveObjects,
	createPassLayer,
	repeatServerNext,
	raceServerNext,
	refuseServerRequest,
	createObservedRefusal,
	createArgumentLayer,
	createRetryLayer,
	createResponseHeader,
	createResponseLayer,
	createSeenLayer,
	stashServerUser,
} from '../../setupServer.js'

// ── compose (the middleware onion) ───────────────────────────────────────────

describe('compose', () => {
	it('runs the layers the array held when compose was called, not a layer pushed later', async () => {
		const order: string[] = []
		const layers = [createTraceLayer(order, 'first')]
		const handle = compose(layers, async () => {
			order.push('terminal')
			return new Response('ok')
		})
		layers.push(createTraceLayer(order, 'late'))
		await handle(new Request('http://localhost/'), buildContext({}))
		expect(order).toEqual(['first-before', 'terminal', 'first-after'])
	})

	it('keeps no response live after many runs of one composed handler', async () => {
		const handle = compose<Record<string, never>>(
			[createPassLayer(), createPassLayer()],
			async () => new Response('ok'),
		)
		const request = new Request('http://localhost/')
		const context = buildContext<Record<string, never>>({})
		await handle(request, context)
		const before = await countLiveObjects(Response)
		for (const _ of Array.from({ length: 3_000 })) await handle(request, context)
		const after = await countLiveObjects(Response)
		// A memo that outlives its run keeps every run's response; one run keeps at most a few.
		expect(after - before).toBeLessThan(30)
	})

	it('keeps no response live after many calls of a handler wrapped once with no memo', async () => {
		const handle = wrapMiddleware<Record<string, never>>(
			createPassLayer(),
			async () => new Response('ok'),
		)
		const request = new Request('http://localhost/')
		const context = buildContext<Record<string, never>>({})
		await handle(request, context)
		const before = await countLiveObjects(Response)
		for (const _ of Array.from({ length: 3_000 })) await handle(request, context)
		const after = await countLiveObjects(Response)
		expect(after - before).toBeLessThan(30)
	})

	it('runs middleware outermost-first around the terminal', async () => {
		const order: string[] = []
		const first = createTraceLayer(order, 'first')
		const second = createTraceLayer(order, 'second')
		const handle = compose([first, second], async () => {
			order.push('terminal')
			return new Response('ok')
		})
		await handle(new Request('http://localhost/'), buildContext({}))
		expect(order).toEqual([
			'first-before',
			'second-before',
			'terminal',
			'second-after',
			'first-after',
		])
	})

	it('rejects a second call to the same next() with a ServerError of code NEXT', async () => {
		const doubleNext = repeatServerNext
		const handle = compose([doubleNext], async () => new Response('ok'))
		const caught = await handle(new Request('http://localhost/'), buildContext({})).then(
			() => undefined,
			(error: unknown) => error,
		)
		if (!isServerError(caught))
			throw new Error(`expected a ServerError, received ${String(caught)}`)
		expect(caught.code).toBe('NEXT')
		expect(caught.message).toBe('next() was already called by this middleware')
	})

	it('rejects the second of two CONCURRENT next() calls from the same middleware', async () => {
		const concurrentDoubleNext = raceServerNext
		const handle = compose([concurrentDoubleNext], async () => new Response('ok'))
		const response = await handle(new Request('http://localhost/'), buildContext({}))
		await expect(response.text()).resolves.toBe('next() was already called by this middleware')
	})

	it('short-circuits when a middleware never calls next', async () => {
		const terminalRan = new ServerObservation(false)
		const shortCircuit = refuseServerRequest
		const handle = compose([shortCircuit], async () => {
			terminalRan.value = true
			return new Response('ok')
		})
		const response = await handle(new Request('http://localhost/'), buildContext({}))
		expect(response.status).toBe(403)
		expect(terminalRan.value).toBe(false)
	})

	it('rejects a next() call that passes a Request with a ServerError of code NEXT, and never runs the terminal', async () => {
		const terminalRan = new ServerObservation(false)
		const refusal = new ServerObservation<unknown>(undefined)
		const substitute = createArgumentLayer<Record<string, never>>(
			() => new Request('http://localhost/substituted'),
			refusal,
		)
		const handle = compose([substitute], async () => {
			terminalRan.value = true
			return new Response('ok')
		})
		const caught = await handle(new Request('http://localhost/original'), buildContext({})).then(
			() => undefined,
			(error: unknown) => error,
		)
		expect(caught).toBe(refusal.value)
		if (!isServerError(caught))
			throw new Error(`expected a ServerError, received ${String(caught)}`)
		expect(caught.code).toBe('NEXT')
		expect(caught.message).toBe('next() takes no argument; every layer reads one request')
		expect(terminalRan.value).toBe(false)
	})

	it('counts a refused next(request) as the layer’s one call, so a later next() rejects and the terminal never runs', async () => {
		const terminalRuns = createRecorder<[]>()
		const refusal = new ServerObservation<unknown>(undefined)
		const handle = compose([createRetryLayer<Record<string, never>>(refusal)], async () => {
			terminalRuns.handler()
			return new Response('ok')
		})
		const caught = await handle(new Request('http://localhost/'), buildContext({})).then(
			() => undefined,
			(error: unknown) => error,
		)
		expect(isServerError(refusal.value) ? refusal.value.code : undefined).toBe('NEXT')
		if (!isServerError(caught))
			throw new Error(`expected a ServerError, received ${String(caught)}`)
		expect(caught.code).toBe('NEXT')
		expect(caught.message).toBe('next() was already called by this middleware')
		expect(terminalRuns.calls).toHaveLength(0)
	})

	it('hands every layer and the terminal the same request and context objects', async () => {
		const seen: Array<readonly [Request, MiddlewareContext<Record<string, never>>]> = []
		const handle = compose(
			[createSeenLayer(seen), createSeenLayer(seen)],
			async (request, context) => {
				seen.push([request, context])
				return new Response('ok')
			},
		)
		const request = new Request('http://localhost/')
		const context = buildContext<Record<string, never>>({})
		await handle(request, context)
		expect(seen).toEqual([
			[request, context],
			[request, context],
			[request, context],
		])
		expect(
			seen.every(
				([seenRequest, seenContext]) => seenRequest === request && seenContext === context,
			),
		).toBe(true)
	})

	it('hands each layer a redirect from the terminal with headers it can set', async () => {
		const seen: Response[] = []
		const handle = compose(
			[createResponseLayer(seen, 'x-outer'), createResponseLayer(seen, 'x-inner')],
			async () => Response.redirect('http://localhost/next', 302),
		)
		const response = await handle(new Request('http://localhost/'), buildContext({}))
		expect(response.status).toBe(302)
		expect(response.headers.get('location')).toBe('http://localhost/next')
		expect(response.headers.get('x-outer')).toBe('set')
		expect(response.headers.get('x-inner')).toBe('set')
		expect(seen[0]).toBe(seen[1])
	})

	it('lets a middleware transform the response after next()', async () => {
		const addHeader = createResponseHeader('x-test', 'yes')
		const handle = compose([addHeader], async () => new Response('ok'))
		const response = await handle(new Request('http://localhost/'), buildContext({}))
		expect(response.headers.get('x-test')).toBe('yes')
	})

	it('skips downstream on short-circuit while an outer middleware still post-processes the response', async () => {
		const terminalRan = new ServerObservation(false)
		const downstreamRan = new ServerObservation(false)
		const outer = createResponseHeader('x-outer', 'seen')
		const shortCircuit = createObservedRefusal(downstreamRan)
		const handle = compose([outer, shortCircuit], async () => {
			terminalRan.value = true
			return new Response('ok')
		})
		const response = await handle(new Request('http://localhost/'), buildContext({}))
		expect(response.status).toBe(403)
		expect(response.headers.get('x-outer')).toBe('seen')
		expect(terminalRan.value).toBe(false)
		expect(downstreamRan.value).toBe(true)
	})

	it('threads state written by middleware through to a route handler behind a real Dispatcher', async () => {
		const dispatcher = createDispatcher<ServerUserState>()
		dispatcher.add({
			method: 'GET',
			path: '/whoami/:id',
			handler: (_request, context) =>
				Response.json({ params: context.params, userId: context.state.userId }),
		})
		const stashUser = stashServerUser
		const handle = compose([stashUser], (request, context) =>
			dispatcher.handle(request, context.state),
		)
		const state = new ServerUserState()
		const request = new Request('http://localhost/whoami/7')
		const response = await handle(request, buildContext(state))
		await expect(response.json()).resolves.toEqual({
			params: { id: '7' },
			userId: 'user-42',
		})
	})
})

describe('normalizeResponse / supportsMutation', () => {
	it('reads mutable headers as mutable and immutable ones as immutable', () => {
		expect(supportsMutation(new Headers())).toBe(true)
		expect(supportsMutation(Response.json({ ok: true }).headers)).toBe(true)
		expect(supportsMutation(Response.redirect('http://localhost/next', 302).headers)).toBe(false)
		expect(supportsMutation(Response.error().headers)).toBe(false)
	})

	it('leaves every entry of the headers it checks as it was, the probe name included', () => {
		const headers = new Headers([
			['x-orkestrel-probe', 'kept'],
			['set-cookie', 'a=1'],
			['set-cookie', 'b=2'],
			['vary', 'Accept'],
		])
		const before = [...headers.entries()]
		expect(supportsMutation(headers)).toBe(true)
		expect([...headers.entries()]).toEqual(before)
		const empty = new Headers()
		expect(supportsMutation(empty)).toBe(true)
		expect([...empty.entries()]).toEqual([])
	})

	it('passes a mutable response through by identity', () => {
		const response = new Response('ok', { status: 201, headers: { 'x-kept': 'yes' } })
		expect(normalizeResponse(response)).toBe(response)
	})

	it('copies a redirect into a response with the same fields and headers a layer can set', () => {
		const redirect = Response.redirect('http://localhost/next', 307)
		const copy = normalizeResponse(redirect)
		expect(copy).not.toBe(redirect)
		expect(copy.status).toBe(307)
		expect(copy.statusText).toBe(redirect.statusText)
		expect([...copy.headers.entries()]).toEqual([...redirect.headers.entries()])
		expect(copy.body).toBeNull()
		copy.headers.set('x-layer', 'set')
		expect(copy.headers.get('x-layer')).toBe('set')
	})

	it('passes a response whose status lies outside 200 through 599 through unchanged', () => {
		const error = Response.error()
		expect(normalizeResponse(error)).toBe(error)
	})

	it('remembers each answer in the run memo, so a copy and a checked response come back as they were', () => {
		const known = new Map<Response, Response>()
		const mutable = new Response('ok')
		const redirect = Response.redirect('http://localhost/next', 302)
		const copy = normalizeResponse(redirect, known)
		expect(normalizeResponse(mutable, known)).toBe(mutable)
		expect([...known.entries()]).toEqual([
			[redirect, copy],
			[copy, copy],
			[mutable, mutable],
		])
		expect(normalizeResponse(redirect, known)).toBe(copy)
		expect(normalizeResponse(copy, known)).toBe(copy)
		expect(known.size).toBe(3)
	})
})

// ── Type-level: the middleware seam's generics ───────────────────────────────

describe('MiddlewareContext<TState> / NextFunction / MiddlewareHandler<TState> — type shape', () => {
	it('types context.state and context.url/method/connection/body/abort from TState', () => {
		const context = buildContext<ServerAppState>({ userId: 'me' })
		expectTypeOf(context.state).toEqualTypeOf<ServerAppState>()
		expectTypeOf(context.url).toEqualTypeOf<URL>()
		expectTypeOf(context.method).toEqualTypeOf<string>()
		expectTypeOf(context.connection).toEqualTypeOf<Connection>()
		expectTypeOf(context.body).returns.toEqualTypeOf<Promise<unknown>>()
		expectTypeOf(context.abort).parameters.toEqualTypeOf<[reason?: unknown]>()
		expectTypeOf(context.abort).returns.toEqualTypeOf<void>()
	})

	it('types NextFunction as a no-argument, Promise<Response>-out continuation', () => {
		expectTypeOf<NextFunction>().parameters.toEqualTypeOf<[]>()
		expectTypeOf<NextFunction>().returns.toEqualTypeOf<Promise<Response>>()
	})

	it('types MiddlewareHandler<TState> as (request, context, next) => Response | Promise<Response>', () => {
		expectTypeOf<MiddlewareHandler<ServerAppState>>().parameter(0).toEqualTypeOf<Request>()
		expectTypeOf<MiddlewareHandler<ServerAppState>>()
			.parameter(1)
			.toEqualTypeOf<MiddlewareContext<ServerAppState>>()
		expectTypeOf<MiddlewareHandler<ServerAppState>>().parameter(2).toEqualTypeOf<NextFunction>()
		expectTypeOf<MiddlewareHandler<ServerAppState>>().returns.toEqualTypeOf<
			Response | Promise<Response>
		>()
	})
})

describe('Connection — shape', () => {
	it('exposes an optional ip and a required encrypted boolean', () => {
		expectTypeOf<Connection>().toHaveProperty('ip')
		expectTypeOf<Connection['ip']>().toEqualTypeOf<string | undefined>()
		expectTypeOf<Connection['encrypted']>().toEqualTypeOf<boolean>()
		const connection: Connection = { encrypted: false }
		expectTypeOf(connection).toEqualTypeOf<Connection>()
	})
})

// ── Cookies ───────────────────────────────────────────────────────────────────

describe('parseCookies', () => {
	it('parses a simple cookie header', () => {
		expect(parseCookies('session=abc; theme=dark')).toEqual({ session: 'abc', theme: 'dark' })
	})

	it('rejects a whitespace-padded protected cookie name (__Host- spoof)', () => {
		expect(parseCookies('  __Host-session=evil')).toEqual({})
	})

	it('is total on an absent header', () => {
		expect(parseCookies(undefined)).toEqual({})
	})

	it('decodes percent-encoded values and skips malformed pairs', () => {
		expect(parseCookies('a=hello%20world; noeq; b=x')).toEqual({ a: 'hello world', b: 'x' })
	})

	it('prefers a later duplicate cookie name over an earlier one', () => {
		expect(parseCookies('a=1; a=2')).toEqual({ a: '2' })
	})

	it('covers every own property name of Object.prototype in its prototype table', () => {
		expect([...SERVER_PROTOTYPE_NAMES].sort()).toEqual(
			Object.getOwnPropertyNames(Object.prototype).sort(),
		)
	})

	it.each(SERVER_PROTOTYPE_NAMES)('reads a cookie named %s as an ordinary own cookie', (name) => {
		const cookies = parseCookies(`session=abc; ${name}=value`)
		expect(Object.getPrototypeOf(cookies)).toBeNull()
		expect(Object.entries(cookies)).toEqual([
			['session', 'abc'],
			[name, 'value'],
		])
	})

	it.each(SERVER_PROTOTYPE_NAMES)('reads an absent %s as no cookie', (name) => {
		expect(parseCookies('session=abc')[name]).toBeUndefined()
	})
})

describe('isCookieName', () => {
	it('accepts a valid token', () => {
		expect(isCookieName('__Host-session')).toBe(true)
	})

	it('rejects whitespace anywhere', () => {
		expect(isCookieName(' session')).toBe(false)
		expect(isCookieName('session ')).toBe(false)
	})
})

describe('decodeCookieValue', () => {
	it('decodes percent-encoding', () => {
		expect(decodeCookieValue('a%20b')).toBe('a b')
	})

	it('falls back to raw text on malformed escapes', () => {
		expect(decodeCookieValue('%')).toBe('%')
	})
})

describe('serializeCookie / isCookieAttribute', () => {
	it('serializes with the canonical attribute order and defaults', () => {
		expect(serializeCookie('session', 'abc')).toBe('session=abc; Path=/; HttpOnly; SameSite=Lax')
	})

	it('throws on Domain injection', () => {
		expect(() => serializeCookie('a', 'b', { domain: 'evil.com; Secure' })).toThrow(HTTPError)
	})

	it('throws on Path injection', () => {
		expect(() => serializeCookie('a', 'b', { path: '/a\r\nSet-Cookie: x=y' })).toThrow(HTTPError)
	})

	it('forces Secure when SameSite=None regardless of the secure option', () => {
		const cookie = serializeCookie('a', 'b', { sameSite: 'None', secure: false })
		expect(cookie).toContain('Secure')
		expect(cookie).toContain('SameSite=None')
	})

	it('emits Max-Age=0 distinctly from an omitted maxAge', () => {
		expect(serializeCookie('a', 'b', { maxAge: 0 })).toContain('Max-Age=0')
		expect(serializeCookie('a', 'b')).not.toContain('Max-Age')
	})

	it('rejects control chars, commas, and semicolons in isCookieAttribute', () => {
		expect(isCookieAttribute('example.com')).toBe(true)
		expect(isCookieAttribute('a;b')).toBe(false)
		expect(isCookieAttribute('a,b')).toBe(false)
		expect(isCookieAttribute('a\r\nb')).toBe(false)
	})
})

describe('resolveSecure', () => {
	it('honors explicit overrides', () => {
		expect(resolveSecure(true, false)).toBe(true)
		expect(resolveSecure(false, true)).toBe(false)
	})

	it('derives from the connection when omitted', () => {
		expect(resolveSecure(undefined, true)).toBe(true)
		expect(resolveSecure(undefined, false)).toBe(false)
	})
})

describe('clearCookie', () => {
	it('writes a Max-Age=0 expiry', () => {
		const headers = new Headers()
		clearCookie(headers, 'session')
		expect(headers.get('set-cookie')).toContain('Max-Age=0')
	})

	it('accumulates onto a prior Set-Cookie rather than clobbering it', async () => {
		const headers = new Headers()
		await writeSignedCookie(headers, 'session', 'user-1', createSigner('shh'))
		clearCookie(headers, 'legacy')
		const value = headers.get('set-cookie') ?? ''
		expect(value).toContain('session=')
		expect(value).toContain('legacy=')
	})
})

describe('writeSignedCookie / readSignedCookie', () => {
	it('round-trips a signed cookie value', async () => {
		const headers = new Headers()
		await writeSignedCookie(headers, 'session', 'user-1', createSigner('shh'))
		const cookieHeader = headers.get('set-cookie') ?? ''
		const nameValue = cookieHeader.split(';')[0]
		if (nameValue === undefined) throw new Error('expected a signed cookie header')
		const request = new Request('http://localhost/', { headers: { cookie: nameValue } })
		await expect(readSignedCookie(request, 'session', createSigner('shh'))).resolves.toBe('user-1')
	})

	it('rejects a tampered signed cookie', async () => {
		const headers = new Headers()
		await writeSignedCookie(headers, 'session', 'user-1', createSigner('shh'))
		const cookieHeader = headers.get('set-cookie') ?? ''
		const [name, encoded] = (cookieHeader.split(';')[0] ?? '').split('=')
		const tampered = `${name}=${encoded}tampered`
		const request = new Request('http://localhost/', { headers: { cookie: tampered } })
		await expect(readSignedCookie(request, 'session', createSigner('shh'))).resolves.toBeUndefined()
	})

	it('reads an absent cookie as undefined', async () => {
		const request = new Request('http://localhost/')
		await expect(readSignedCookie(request, 'session', createSigner('shh'))).resolves.toBeUndefined()
	})

	it.each(SERVER_PROTOTYPE_NAMES)(
		'resolves an absent cookie named %s to undefined without throwing',
		async (name) => {
			const request = new Request('http://localhost/', { headers: { cookie: 'session=abc' } })
			await expect(readSignedCookie(request, name, createSigner('shh'))).resolves.toBeUndefined()
		},
	)

	it.each(SERVER_PROTOTYPE_NAMES)('round-trips a signed cookie named %s', async (name) => {
		const headers = new Headers()
		await writeSignedCookie(headers, name, 'user-1', createSigner('shh'))
		const nameValue = (headers.get('set-cookie') ?? '').split(';')[0] ?? ''
		const request = new Request('http://localhost/', { headers: { cookie: nameValue } })
		await expect(readSignedCookie(request, name, createSigner('shh'))).resolves.toBe('user-1')
	})

	it('emits the requested attributes onto the Set-Cookie header, not just the value round-trip', async () => {
		const headers = new Headers()
		await writeSignedCookie(headers, 'session', 'user-1', createSigner('shh'), {
			path: '/account',
			httpOnly: true,
			sameSite: 'Strict',
		})
		const cookieHeader = headers.get('set-cookie') ?? ''
		expect(cookieHeader).toContain('Path=/account')
		expect(cookieHeader).toContain('HttpOnly')
		expect(cookieHeader).toContain('SameSite=Strict')
	})
})

// ── Tokens (WebCrypto async) ──────────────────────────────────────────────────

describe('signToken / verifyToken', () => {
	const signer = createSigner('shh')

	it('round-trips a value', async () => {
		const token = await signToken('client', { signer })
		await expect(verifyToken(token, signer)).resolves.toBe('client')
	})

	it('is total: a malformed token yields undefined, never throws', async () => {
		await expect(verifyToken('not-a-token', signer)).resolves.toBeUndefined()
		await expect(verifyToken('', signer)).resolves.toBeUndefined()
		await expect(verifyToken('a.b.c', signer)).resolves.toBeUndefined()
	})

	it('rejects a tampered payload', async () => {
		const token = await signToken('client', { signer })
		const [payload, signature] = token.split('.')
		const tampered = `${payload}x.${signature}`
		await expect(verifyToken(tampered, signer)).resolves.toBeUndefined()
	})

	it('rejects a token another key signed', async () => {
		const token = await signToken('client', { signer })
		await expect(verifyToken(token, createSigner('other'))).resolves.toBeUndefined()
	})

	it('honors a ttl, rejecting an expired token', async () => {
		const token = await signToken('client', { signer, ttl: -1 })
		await expect(verifyToken(token, signer)).resolves.toBeUndefined()
	})

	it('accepts a token signed under any key of a rotation list', async () => {
		const token = await signToken('client', { signer: createSigner('old') })
		await expect(verifyToken(token, createSigner(['new', 'old']))).resolves.toBe('client')
	})

	it('signs with the FIRST key of a rotation list', async () => {
		const token = await signToken('client', { signer: createSigner(['current', 'previous']) })
		await expect(verifyToken(token, createSigner('current'))).resolves.toBe('client')
		await expect(verifyToken(token, createSigner('previous'))).resolves.toBeUndefined()
	})

	it.each(SERVER_BASE_TOKENS)('mints the base build token for $label', async (row) => {
		await expect(signToken(row.value, { signer: createSigner(row.secret) })).resolves.toBe(
			row.token,
		)
		await expect(verifyToken(row.token, createSigner(SIGNER_SECRETS))).resolves.toBe(row.value)
	})

	it('binds exp inside the call clock bracket, under a signature WebCrypto verifies', async () => {
		const before = Date.now()
		const token = await signToken('client', { signer: createSigner(SIGNER_SECRETS), ttl: 60_000 })
		const after = Date.now()
		const [payload = '', signature = ''] = token.split('.')
		const decoded: unknown = JSON.parse(new TextDecoder().decode(decodeBase64URL(payload)))
		const exp = isRecord(decoded) ? decoded.exp : undefined
		expect(isNumber(exp) && exp >= before + 60_000 && exp <= after + 60_000).toBe(true)
		const key = await crypto.subtle.importKey(
			'raw',
			new TextEncoder().encode(SIGNER_SECRETS[0]),
			{ name: 'HMAC', hash: 'SHA-256' },
			false,
			['verify'],
		)
		const bytes = decodeBase64URL(signature) ?? new Uint8Array()
		await expect(
			crypto.subtle.verify('HMAC', key, bytes, new TextEncoder().encode(payload)),
		).resolves.toBe(true)
	})

	it('answers undefined for a signed payload that is not a well-formed token value', async () => {
		const rotation = createSigner(SIGNER_SECRETS)
		const payloads = [
			encodeBase64URL(new TextEncoder().encode('not json')),
			encodeBase64URL(new TextEncoder().encode('{"value":1}')),
			encodeBase64URL(new TextEncoder().encode('{"value":"client","exp":"soon"}')),
			encodeBase64URL(new TextEncoder().encode('{"value":"client","exp":0}')),
			encodeBase64URL(new TextEncoder().encode('null')),
			'abc=',
		]
		const answers = await Promise.all(
			payloads.map(async (payload) =>
				verifyToken(`${payload}.${await rotation.sign(payload)}`, rotation),
			),
		)
		expect(answers).toEqual(payloads.map(() => undefined))
	})

	it.each(buildMalformedTokens(SERVER_BASE_TOKENS[0]?.token ?? ''))(
		'answers undefined for $label',
		async ({ token }) => {
			await expect(verifyToken(token, createSigner(SIGNER_SECRETS))).resolves.toBeUndefined()
		},
	)

	it('rejects when a consumer signer rejects, so an outage never reads as an invalid token', async () => {
		const outage: SignerInterface = new SignerOutage('key service unavailable')
		const request = new Request('http://localhost/', { headers: { cookie: 'session=a.b' } })
		await expect(verifyToken('a.b', outage)).rejects.toThrow('key service unavailable')
		await expect(readSignedCookie(request, 'session', outage)).rejects.toThrow(
			'key service unavailable',
		)
	})

	it('rejects a payload whose exp was tampered but re-signed with the ORIGINAL signature', async () => {
		const token = await signToken('client', { signer, ttl: 1000 })
		const dot = token.lastIndexOf('.')
		const encoded = token.slice(0, dot)
		const signature = token.slice(dot + 1)
		const payloadBytes = decodeBase64URL(encoded)
		if (payloadBytes === undefined)
			throw new Error('signToken must emit a canonical base64url payload')
		const payload: unknown = JSON.parse(new TextDecoder().decode(payloadBytes))
		const tamperedPayload = {
			...(typeof payload === 'object' && payload !== null ? payload : {}),
			exp: Date.now() + 1_000_000,
		}
		const tamperedEncoded = encodeBase64URL(
			new TextEncoder().encode(JSON.stringify(tamperedPayload)),
		)
		const tamperedToken = `${tamperedEncoded}.${signature}`
		await expect(verifyToken(tamperedToken, createSigner('shh'))).resolves.toBeUndefined()
	})
})

describe('normalizeSecret', () => {
	it('refuses a list holding blank entries with code SECRET, naming each blank position', () => {
		const outcome = attempt(() => normalizeSecret(['new', '', '  ', 'old']))
		const error = outcome.success ? undefined : outcome.error
		expect(isServerError(error) ? [error.code, error.context] : error).toEqual([
			'SECRET',
			{ entries: [1, 2], count: 4 },
		])
	})

	it('copies a rotation list verbatim, in order', () => {
		const list = [' new ', 'old']
		const normalized = normalizeSecret(list)
		expect(normalized).toEqual([' new ', 'old'])
		expect(normalized).not.toBe(list)
	})

	it('wraps a single string', () => {
		expect(normalizeSecret('shh')).toEqual(['shh'])
	})
})

// ── Negotiation ────────────────────────────────────────────────────────────────

describe('parseAcceptHeader', () => {
	it('sorts entries by q descending, preserving order within a tie', () => {
		expect(parseAcceptHeader('br;q=1.0, gzip;q=0.8, identity;q=0')).toEqual([
			{ value: 'br', q: 1 },
			{ value: 'gzip', q: 0.8 },
			{ value: 'identity', q: 0 },
		])
	})

	it('defaults an absent q to 1', () => {
		expect(parseAcceptHeader('text/html')).toEqual([{ value: 'text/html', q: 1 }])
	})

	it('is linear-time on a long, adversarial header (ReDoS sanity)', () => {
		const header = `${'a;q=0.'.repeat(20_000)}1`
		const start = performance.now()
		parseAcceptHeader(header)
		expect(performance.now() - start).toBeLessThan(500)
	})

	it('is total on a malformed header', () => {
		expect(parseAcceptHeader('')).toEqual([])
		expect(parseAcceptHeader(',,,')).toEqual([])
	})
})

describe('computeCodingQuality / resolveCoding / negotiateEncoding', () => {
	it('scores an exact match over a wildcard', () => {
		const entries = parseAcceptHeader('gzip;q=0.5, *;q=0.1')
		expect(computeCodingQuality(entries, 'gzip')).toBe(0.5)
		expect(computeCodingQuality(entries, 'br')).toBe(0.1)
	})

	it('rejects outright on an explicit ;q=0', () => {
		const entries = parseAcceptHeader('gzip;q=0, *;q=1')
		expect(computeCodingQuality(entries, 'gzip')).toBe(0)
	})

	it('picks the highest-scoring offer from already parsed entries', () => {
		const entries = parseAcceptHeader('gzip;q=0.5, deflate;q=0.9')
		expect(resolveCoding(entries, ['gzip', 'deflate'])).toBe('deflate')
	})

	it('picks in server preference order on a client tie', () => {
		const entries = parseAcceptHeader('gzip;q=1.0, deflate;q=1.0')
		expect(resolveCoding(entries, ['deflate', 'gzip'])).toBe('deflate')
	})

	it('picks nothing from an empty offer list or an unacceptable one', () => {
		const entries = parseAcceptHeader('br;q=1.0')
		expect(resolveCoding(entries, [])).toBeUndefined()
		expect(resolveCoding(entries, ['gzip', 'deflate'])).toBeUndefined()
	})

	it('negotiates in server preference order on a client tie', () => {
		expect(negotiateEncoding('gzip;q=1.0, deflate;q=1.0', ['deflate', 'gzip'])).toBe('deflate')
	})

	it('returns undefined when nothing acceptable is offered', () => {
		expect(negotiateEncoding('br;q=1.0', ['gzip', 'deflate'])).toBeUndefined()
	})
})

describe('matchMediaType', () => {
	it('ranks an exact match 0 at q 1', () => {
		const entries = parseAcceptHeader('text/html')
		expect(matchMediaType(entries, 'text/html')).toEqual({ q: 1, rank: 0 })
	})

	it('ranks a subtype wildcard 1', () => {
		const entries = parseAcceptHeader('text/*;q=0.8')
		expect(matchMediaType(entries, 'text/plain')).toEqual({ q: 0.8, rank: 1 })
	})

	it('ranks an any-range wildcard 2', () => {
		const entries = parseAcceptHeader('*/*;q=0.5')
		expect(matchMediaType(entries, 'application/json')).toEqual({ q: 0.5, rank: 2 })
	})

	it('is undefined on a mismatch', () => {
		const entries = parseAcceptHeader('text/html')
		expect(matchMediaType(entries, 'application/json')).toBeUndefined()
	})

	it('rejects outright on an exact ;q=0', () => {
		const entries = parseAcceptHeader('text/html;q=0')
		expect(matchMediaType(entries, 'text/html')).toBeUndefined()
	})

	it('rejects only the wildcard coverage on wildcard ;q=0, not a more-specific match', () => {
		const entries = parseAcceptHeader('*/*;q=0, text/html;q=0.5')
		expect(matchMediaType(entries, 'text/html')).toEqual({ q: 0.5, rank: 0 })
		expect(matchMediaType(entries, 'application/json')).toBeUndefined()
	})
})

describe('computeLanguageQuality', () => {
	it('returns the exact-match quality score', () => {
		const entries = parseAcceptHeader('en-US, en;q=0.8')
		expect(computeLanguageQuality(entries, 'en-US')).toBe(1)
	})

	it('returns the primary-tag prefix quality score', () => {
		const entries = parseAcceptHeader('en;q=0.8')
		expect(computeLanguageQuality(entries, 'en-US')).toBe(0.8)
	})

	it('returns the wildcard quality score', () => {
		const entries = parseAcceptHeader('*;q=0.5')
		expect(computeLanguageQuality(entries, 'fr')).toBe(0.5)
	})

	it('is 0 on a ;q=0 rejection', () => {
		const entries = parseAcceptHeader('en;q=0')
		expect(computeLanguageQuality(entries, 'en')).toBe(0)
	})

	it('is 0 when nothing matches', () => {
		const entries = parseAcceptHeader('fr')
		expect(computeLanguageQuality(entries, 'en')).toBe(0)
	})
})

describe('parseEncoding', () => {
	it('recognizes gzip', () => {
		expect(parseEncoding('gzip')).toBe('gzip')
	})

	it('recognizes deflate', () => {
		expect(parseEncoding('deflate')).toBe('deflate')
	})

	it('is undefined for identity', () => {
		expect(parseEncoding('identity')).toBeUndefined()
	})

	it('is undefined for an unsupported coding (br)', () => {
		expect(parseEncoding('br')).toBeUndefined()
	})

	it('is undefined for an absent header', () => {
		expect(parseEncoding(null)).toBeUndefined()
	})
})

describe('isCompressibleType', () => {
	it('accepts text/* and structured suffixes', () => {
		expect(isCompressibleType('text/html; charset=utf-8')).toBe(true)
		expect(isCompressibleType('image/svg+xml')).toBe(true)
		expect(isCompressibleType('application/json')).toBe(true)
	})

	it('rejects already-compressed binaries and empty types', () => {
		expect(isCompressibleType('image/png')).toBe(false)
		expect(isCompressibleType('')).toBe(false)
	})
})

// ── Conditional requests (ETag / Range) ────────────────────────────────────────

describe('computeBodyETag / matchesETag / unwrapETag', () => {
	it('computes a stable weak ETag by default', async () => {
		const body = new TextEncoder().encode('hello')
		const etag = await computeBodyETag(body)
		expect(etag.startsWith('W/"')).toBe(true)
		expect(await computeBodyETag(body)).toBe(etag)
	})

	it('computes a strong ETag when weak is false', async () => {
		const etag = await computeBodyETag(new TextEncoder().encode('hello'), false)
		expect(etag.startsWith('W/')).toBe(false)
		expect(etag.startsWith('"')).toBe(true)
	})

	it('wraps the canonical lowercase SHA-256 hex of the body, two digits per byte', async () => {
		// The expected digest is the published SHA-256 of the ASCII text `hello`,
		// so the assertion compares against a declaration rather than re-deriving
		// the answer the way the source derives it.
		const etag = await computeBodyETag(new TextEncoder().encode('hello'), false)
		expect(etag).toBe('"2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"')
	})

	it('matches weak-vs-strong per RFC 7232 §2.3.2', () => {
		expect(matchesETag('"abc"', 'W/"abc"')).toBe(true)
		expect(matchesETag('W/"abc"', '"abc"')).toBe(true)
	})

	it('honors the * wildcard', () => {
		expect(matchesETag('*', 'W/"anything"')).toBe(true)
	})

	it('matches any member of a comma-list', () => {
		expect(matchesETag('"x", W/"y", "z"', 'W/"y"')).toBe(true)
		expect(matchesETag('"x", "z"', 'W/"y"')).toBe(false)
	})

	it('strips only the weak prefix in unwrapETag', () => {
		expect(unwrapETag('W/"abc"')).toBe('"abc"')
		expect(unwrapETag('"abc"')).toBe('"abc"')
	})
})

describe('parseRange', () => {
	it('parses a closed range', () => {
		expect(parseRange('bytes=0-99', 1000)).toEqual({ satisfiable: true, start: 0, end: 99 })
	})

	it('parses an open range to the end', () => {
		expect(parseRange('bytes=500-', 1000)).toEqual({ satisfiable: true, start: 500, end: 999 })
	})

	it('parses a suffix range', () => {
		expect(parseRange('bytes=-100', 1000)).toEqual({ satisfiable: true, start: 900, end: 999 })
	})

	it('marks a wholly-past range unsatisfiable', () => {
		expect(parseRange('bytes=2000-3000', 1000)).toEqual({ satisfiable: false })
	})

	it('refuses a multi-range header (undefined ⇒ serve whole resource)', () => {
		expect(parseRange('bytes=0-1, 2-3', 1000)).toBeUndefined()
	})

	it('is total on an absent / malformed header', () => {
		expect(parseRange(undefined, 1000)).toBeUndefined()
		expect(parseRange('bytes=abc-def', 1000)).toBeUndefined()
		expect(parseRange('items=0-1', 1000)).toBeUndefined()
	})

	it.each(SERVER_RANGE_ADMITTED)('admits the grammar member $header', ({ header, expected }) => {
		expect(parseRange(header, 1000)).toEqual(expected)
	})

	it.each(SERVER_RANGE_REFUSED)('ignores the non-member $header', ({ header }) => {
		expect(parseRange(header, 1000)).toBeUndefined()
	})

	it('ignores a non-zero suffix range on an empty resource and refuses only a zero suffix there', () => {
		expect(parseRange('bytes=-5', 0)).toBeUndefined()
		expect(parseRange('bytes=-0', 0)).toEqual({ satisfiable: false })
		expect(parseRange('bytes=0-', 0)).toEqual({ satisfiable: false })
	})

	it.each(SERVER_RANGE_SHAPES)(
		'grows linearly on a run of spaces between $before and $after',
		({ before, after }) => {
			const growth = measureServerGrowth(
				(size) => () => parseRange(`${before}${' '.repeat(size)}${after}`, 10),
				SERVER_GROWTH_SIZE,
			)
			expect(growth).toBeLessThan(SERVER_GROWTH_BOUND)
		},
	)

	it('answers a size that is not a non-negative safe integer with undefined', () => {
		expect(parseRange('bytes=0-1', 1.5)).toBeUndefined()
		expect(parseRange('bytes=0-1', -1)).toBeUndefined()
		expect(parseRange('bytes=0-1', Number.NaN)).toBeUndefined()
	})

	it('has a reference recognizer that gives every declared table row its declared answer', () => {
		const rows = [...SERVER_RANGE_ADMITTED, ...SERVER_RANGE_REFUSED]
		expect(rows.map(({ header }) => recognizeServerRange(header, 1000))).toEqual(
			rows.map(({ expected }) => expected),
		)
	})

	it('agrees with the reference recognizer on every pair of the exhaustive walk', () => {
		const walk = buildServerRangeWalk()
		expect(walk.length).toBe(52_484)
		const answers = walk.map(({ header, size }) => recognizeServerRange(header, size))
		expect(
			new Set(answers.map((answer) => (answer === undefined ? 'ignored' : answer.satisfiable))),
		).toEqual(new Set(['ignored', true, false]))
		const disagreements = walk.filter(
			({ header, size }, index) =>
				JSON.stringify(parseRange(header, size)) !== JSON.stringify(answers[index]),
		)
		expect(disagreements).toEqual([])
	})

	it('agrees with the reference recognizer on a seeded population of members and near misses', () => {
		const population = buildServerRangePopulation(0x5eed4, 20_000)
		const answers = population.map(({ header, size }) => recognizeServerRange(header, size))
		expect(
			new Set(answers.map((answer) => (answer === undefined ? 'ignored' : answer.satisfiable))),
		).toEqual(new Set(['ignored', true, false]))
		const disagreements = population.filter(
			({ header, size }, index) =>
				JSON.stringify(parseRange(header, size)) !== JSON.stringify(answers[index]),
		)
		expect(disagreements).toEqual([])
	})
})

describe('stripOWS', () => {
	it('strips spaces and tabs from both ends and keeps them inside', () => {
		expect(stripOWS(' \tbytes=0-1 \t')).toBe('bytes=0-1')
		expect(stripOWS('5 -9')).toBe('5 -9')
		expect(stripOWS(' \t ')).toBe('')
		expect(stripOWS('')).toBe('')
	})

	it('keeps a Unicode space that is not OWS, unlike trim', () => {
		const text = `${SERVER_NBSP}0-1${SERVER_WIDE_SPACE}`
		expect(stripOWS(` ${text} `)).toBe(text)
		expect(stripOWS(`${SERVER_BOM}0-1`)).toBe(`${SERVER_BOM}0-1`)
	})

	it('grows linearly on a run of spaces before another character', () => {
		const growth = measureServerGrowth(
			(size) => () => stripOWS(`a${' '.repeat(size)}x`),
			SERVER_GROWTH_SIZE,
		)
		expect(growth).toBeLessThan(SERVER_GROWTH_BOUND)
	})
})

describe('compareDigits', () => {
	it('orders decimal digit strings by value, leading zeros included', () => {
		expect(compareDigits('9', '10')).toBe(-1)
		expect(compareDigits('10', '9')).toBe(1)
		expect(compareDigits('007', '7')).toBe(0)
		expect(compareDigits('0', '000')).toBe(0)
		expect(compareDigits('123', '124')).toBe(-1)
	})

	it('orders digit strings past the safe-integer range exactly', () => {
		expect(compareDigits('9'.repeat(400), '9'.repeat(399))).toBe(1)
		expect(compareDigits('9007199254740993', '9007199254740992')).toBe(1)
		expect(compareDigits(`${'0'.repeat(400)}5`, '5')).toBe(0)
	})
})

// ── Security primitives ─────────────────────────────────────────────────────────

describe('resolveOrigin', () => {
	it('passes a wildcard or single-origin policy through', () => {
		expect(resolveOrigin('*', 'https://a.example')).toBe('*')
		expect(resolveOrigin('https://a.example', 'https://b.example')).toBe('https://a.example')
	})

	it('echoes a listed origin from an allow-list', () => {
		expect(resolveOrigin(['https://a.example', 'https://b.example'], 'https://b.example')).toBe(
			'https://b.example',
		)
	})

	it('never reflects the literal null origin, even if listed', () => {
		expect(resolveOrigin(['null'], 'null')).toBeUndefined()
	})

	it('returns undefined for an unlisted origin', () => {
		expect(resolveOrigin(['https://a.example'], 'https://evil.example')).toBeUndefined()
	})
})

describe('mergeVary', () => {
	it('adds a new value', () => {
		expect(mergeVary(undefined, 'Origin')).toBe('Origin')
		expect(mergeVary('Accept-Encoding', 'Origin')).toBe('Accept-Encoding, Origin')
	})

	it('omits duplicating an existing value, case-insensitively', () => {
		expect(mergeVary('Origin', 'origin')).toBe('Origin')
	})

	it('drops an empty existing member instead of leaving a leading empty entry', () => {
		expect(mergeVary('', 'Origin')).toBe('Origin')
	})
})

describe('resolveSecurityHeader', () => {
	it('uses the fallback when unset', () => {
		expect(resolveSecurityHeader(undefined, 'DENY')).toBe('DENY')
	})

	it('omits the header on false', () => {
		expect(resolveSecurityHeader(false, 'DENY')).toBeUndefined()
	})

	it('honors an explicit override', () => {
		expect(resolveSecurityHeader('SAMEORIGIN', 'DENY')).toBe('SAMEORIGIN')
	})
})

describe('isValidRequestId', () => {
	it('accepts the safe charset', () => {
		expect(isValidRequestId('req_abc-123')).toBe(true)
	})

	it('rejects CRLF / control chars', () => {
		expect(isValidRequestId('bad\r\nheader')).toBe(false)
		expect(isValidRequestId('bad\x00id')).toBe(false)
	})

	it('rejects an oversized id', () => {
		expect(isValidRequestId('a'.repeat(201))).toBe(false)
	})

	it('rejects an empty id', () => {
		expect(isValidRequestId('')).toBe(false)
	})
})

describe('computeIPv6Network / computeClientKey', () => {
	it('collapses a full IPv6 address to its /64 network', () => {
		expect(computeIPv6Network('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64')
		expect(computeIPv6Network('2001:db8:1:2:dead:beef:0:9')).toBe('2001:db8:1:2::/64')
	})

	it('strips a zone id before expanding', () => {
		expect(computeIPv6Network('fe80::1%eth0')).toBe('fe80:0:0:0::/64')
	})

	it('leaves an IPv4-mapped address uncollapsed', () => {
		expect(computeIPv6Network('::ffff:192.0.2.1')).toBeUndefined()
	})

	it('is undefined for a plain IPv4 address', () => {
		expect(computeIPv6Network('192.0.2.1')).toBeUndefined()
	})

	it('collapses IPv6 in computeClientKey while leaving IPv4 unchanged', () => {
		expect(computeClientKey('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64')
		expect(computeClientKey('192.0.2.1')).toBe('192.0.2.1')
	})
})

// ── SSE ────────────────────────────────────────────────────────────────────────

describe('serializeEvent', () => {
	it('serializes a full message', () => {
		expect(serializeEvent({ event: 'token', data: 'hello', id: '1', retry: 500 })).toBe(
			'event: token\nid: 1\nretry: 500\ndata: hello\n\n',
		)
	})

	it('splits multi-line data into one data: line per segment', () => {
		expect(serializeEvent({ data: 'multi\nline' })).toBe('data: multi\ndata: line\n\n')
	})

	it('emits only the present fields', () => {
		expect(serializeEvent({ data: 'x' })).toBe('data: x\n\n')
	})

	it('splits CRLF-embedded data into two data: lines with no raw CR on the wire', () => {
		const wire = serializeEvent({ data: 'a\r\nb' })
		expect(wire).toBe('data: a\ndata: b\n\n')
		expect(wire).not.toContain('\r')
	})

	it.each(SERVER_EVENT_REFUSALS)(
		'refuses refusal row %# on its $field field',
		({ message, field }) => {
			expect(() => serializeEvent(message)).toThrow(ServerError)
			expect(() => serializeEvent(message)).toThrow(
				expect.objectContaining({ code: 'EVENT', context: { field } }),
			)
		},
	)

	it.each(SERVER_EVENT_REFUSALS)(
		'narrows the refusal of row %# with isServerError to code EVENT',
		({ message }) => {
			const outcome = attempt(() => serializeEvent(message))
			expect(outcome.success ? undefined : isServerError(outcome.error) && outcome.error.code).toBe(
				'EVENT',
			)
		},
	)

	it.each(SERVER_EVENT_MESSAGES)(
		'reads admitted message %# back unchanged through a conforming parser',
		(message) => {
			expect(createSSEParser().parse(serializeEvent(message))).toEqual([message])
		},
	)

	it('reads CRLF and CR line breaks in data back as LF, the SSE data join', () => {
		expect(createSSEParser().parse(serializeEvent({ data: 'a\r\nb\rc' }))).toEqual([
			{ data: 'a\nb\nc' },
		])
	})
})

describe('serializeComment', () => {
	it('writes one comment line for single-line text', () => {
		expect(serializeComment('keep-alive')).toBe(': keep-alive\n\n')
	})

	it('writes one comment line per line, so a parser reads no field and no event', () => {
		const wire = serializeComment('keep-alive\n\ndata: forged\r\nid: 1\revent: x')
		expect(wire).toBe(': keep-alive\n: \n: data: forged\n: id: 1\n: event: x\n\n')
		expect(createSSEParser().parse(wire)).toEqual([])
	})

	it('writes an empty comment line for empty text', () => {
		expect(serializeComment('')).toBe(': \n\n')
	})
})

// ── Prototype-pollution scrub ────────────────────────────────────────────────────

describe('isDangerousKey / scrubPrototype', () => {
	it('flags the three pollution vectors', () => {
		expect(isDangerousKey('__proto__')).toBe(true)
		expect(isDangerousKey('constructor')).toBe(true)
		expect(isDangerousKey('prototype')).toBe(true)
		expect(isDangerousKey('name')).toBe(false)
	})

	it('strips a dangerous key at the top level', () => {
		const value = scrubPrototype(JSON.parse('{"__proto__":{"polluted":true},"name":"ok"}'))
		expect(value).toEqual({ name: 'ok' })
	})

	it('strips a dangerous key at every depth, including array elements', () => {
		const value = scrubPrototype(
			JSON.parse('[{"a":{"constructor":{"x":1},"b":2}},{"prototype":{}}]'),
		)
		expect(value).toEqual([{ a: { b: 2 } }, {}])
	})

	it('leaves primitives and clean structures untouched', () => {
		expect(scrubPrototype(42)).toBe(42)
		expect(scrubPrototype(null)).toBeNull()
		expect(scrubPrototype({ a: 1, b: [1, 2] })).toEqual({ a: 1, b: [1, 2] })
	})

	it('reads a node reached twice once, so a self-referencing value terminates', () => {
		const reads = new ServerObservation(0)
		const cycle = buildServerCycle(1_000, reads)
		expect(scrubPrototype(cycle)).toBe(cycle)
		expect(reads.value).toBe(1)
	})

	it('spends a fraction of a container element on a primitive array element, which no guard admits', () => {
		const primitives = Array.from({ length: SERVER_GROWTH_SIZE }, (_, index) => index)
		const containers = Array.from({ length: SERVER_GROWTH_SIZE }, () => [])
		const ratio = compareServerCost(
			() => scrubPrototype(primitives),
			() => scrubPrototype(containers),
		)
		expect(ratio).toBeGreaterThan(0)
		expect(ratio).toBeLessThan(SERVER_SCRUB_ARRAY_BOUND)
	})

	it('spends a fraction of a container member on a primitive record member, which no guard admits', () => {
		const count = SERVER_GROWTH_SIZE / 4
		const primitives = Array.from({ length: count }, (_, index) => ({
			a: index,
			b: index,
			c: index,
			d: index,
		}))
		const containers = Array.from({ length: count }, () => ({ a: [], b: [], c: [], d: [] }))
		const ratio = compareServerCost(
			() => scrubPrototype(primitives),
			() => scrubPrototype(containers),
		)
		expect(ratio).toBeGreaterThan(0)
		expect(ratio).toBeLessThan(SERVER_SCRUB_RECORD_BOUND)
	})
})

// ── Body pipeline (readBody) ───────────────────────────────────────────────────

describe('collectRequestBody', () => {
	it('rejects with the abort reason while a read waits, and cancels the source with that reason', async () => {
		const pulls = createRecorder<readonly []>()
		const cancels = createRecorder<readonly [unknown]>()
		const controller = new AbortController()
		const init = {
			method: 'POST',
			body: new ReadableStream<Uint8Array>({
				start: (source) => source.enqueue(new TextEncoder().encode('first chunk')),
				pull: () => pulls.handler(),
				cancel: cancels.handler,
			}),
			duplex: 'half',
			signal: controller.signal,
		}
		const request = new Request('http://localhost/', init)
		const read = collectRequestBody(request, 0)
		await waitForCondition('the read waits on the source', () => pulls.count > 0)
		const reason = { stopped: 'the upload' }
		controller.abort(reason)
		await expect(read).rejects.toBe(reason)
		expect(cancels.calls).toHaveLength(1)
		expect(cancels.calls[0]?.[0]).toBe(reason)
	})

	it('rejects a streamed body with the reason when the signal aborted before the call', async () => {
		const controller = new AbortController()
		const reason = new Error('aborted before the read')
		controller.abort(reason)
		const init = {
			method: 'POST',
			body: new ReadableStream<Uint8Array>({
				start: (source) => source.enqueue(new TextEncoder().encode('first chunk')),
			}),
			duplex: 'half',
			signal: controller.signal,
		}
		const request = new Request('http://localhost/', init)
		await expect(collectRequestBody(request, 0)).rejects.toBe(reason)
	})

	it('rejects a body-less request with the reason when the signal aborted before the call', async () => {
		const controller = new AbortController()
		const reason = new Error('aborted before the read')
		controller.abort(reason)
		const request = new Request('http://localhost/', { signal: controller.signal })
		expect(request.body).toBeNull()
		await expect(collectRequestBody(request, 0)).rejects.toBe(reason)
	})

	it('keeps a completed body when the signal aborts after the read resolved, and cancels nothing', async () => {
		const cancels = createRecorder<readonly [unknown]>()
		const controller = new AbortController()
		const init = {
			method: 'POST',
			body: new ReadableStream<Uint8Array>({
				start: (source) => {
					source.enqueue(new TextEncoder().encode('whole body'))
					source.close()
				},
				cancel: cancels.handler,
			}),
			duplex: 'half',
			signal: controller.signal,
		}
		const request = new Request('http://localhost/', init)
		const read = collectRequestBody(request, 0)
		const bytes = await read
		controller.abort(new Error('aborted after the read'))
		expect(new TextDecoder().decode(bytes)).toBe('whole body')
		await expect(read).resolves.toBe(bytes)
		expect(cancels.count).toBe(0)
	})

	it('holds no abort listener on the request signal after the read resolves, rejects on the abort, or fails at the source', async () => {
		const resolved = new AbortController()
		const resolvedRequest = new Request('http://localhost/', {
			method: 'POST',
			body: 'whole body',
			signal: resolved.signal,
		})
		await collectRequestBody(resolvedRequest, 0)
		expect(getEventListeners(resolvedRequest.signal, 'abort')).toHaveLength(0)

		const pulls = createRecorder<readonly []>()
		const aborted = new AbortController()
		const abortedInit = {
			method: 'POST',
			body: new ReadableStream<Uint8Array>({ pull: () => pulls.handler() }),
			duplex: 'half',
			signal: aborted.signal,
		}
		const abortedRequest = new Request('http://localhost/', abortedInit)
		const read = collectRequestBody(abortedRequest, 0)
		await waitForCondition('the read waits on the source', () => pulls.count > 0)
		aborted.abort(new Error('stopped'))
		await expect(read).rejects.toThrow('stopped')
		expect(getEventListeners(abortedRequest.signal, 'abort')).toHaveLength(0)

		const failure = new Error('the source failed')
		const failing = new AbortController()
		const failingInit = {
			method: 'POST',
			body: new ReadableStream<Uint8Array>({ pull: () => Promise.reject(failure) }),
			duplex: 'half',
			signal: failing.signal,
		}
		const failingRequest = new Request('http://localhost/', failingInit)
		await expect(collectRequestBody(failingRequest, 0)).rejects.toBe(failure)
		expect(getEventListeners(failingRequest.signal, 'abort')).toHaveLength(0)
	})
})

describe('readBody', () => {
	it('decodes an empty body as undefined', async () => {
		const request = new Request('http://localhost/', { method: 'POST' })
		await expect(readBody(request)).resolves.toBeUndefined()
	})

	it('parses application/json and scrubs prototype-pollution keys', async () => {
		const request = new Request('http://localhost/', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: '{"__proto__":{"polluted":true},"name":"ok"}',
		})
		await expect(readBody(request)).resolves.toEqual({ name: 'ok' })
	})

	it('decodes a non-JSON content type as raw text', async () => {
		const request = new Request('http://localhost/', {
			method: 'POST',
			headers: { 'content-type': 'text/plain' },
			body: 'hello world',
		})
		await expect(readBody(request)).resolves.toBe('hello world')
	})

	it('decodes a JSON array nested as deep as the default byte limit without overflowing the stack', async () => {
		const depth = DEFAULT_BODY_LIMIT / 2
		const request = new Request('http://localhost/', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: `${'['.repeat(depth)}${']'.repeat(depth)}`,
		})
		const value = await readBody(request)
		const innermost = Array.from({ length: depth - 1 }).reduce<unknown>(
			(node) => (isArray(node) ? node[0] : undefined),
			value,
		)
		expect(innermost).toEqual([])
	})

	it('scrubs a dangerous key at the deepest level of a JSON body as deep as the byte limit', async () => {
		const leaf = '{"__proto__":{"polluted":true},"leaf":true}'
		const depth = Math.floor((DEFAULT_BODY_LIMIT - leaf.length) / 6)
		const request = new Request('http://localhost/', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: `${'{"a":'.repeat(depth)}${leaf}${'}'.repeat(depth)}`,
		})
		const value = await readBody(request)
		const innermost = Array.from({ length: depth }).reduce<unknown>(
			(node) => (isRecord(node) ? node['a'] : undefined),
			value,
		)
		expect(isRecord(innermost) ? Object.keys(innermost) : undefined).toEqual(['leaf'])
	})

	it('refuses a nested JSON body one level past the byte limit with a 413', async () => {
		const depth = DEFAULT_BODY_LIMIT / 2 + 1
		const request = new Request('http://localhost/', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: `${'['.repeat(depth)}${']'.repeat(depth)}`,
		})
		await expect(readBody(request)).rejects.toThrow(ContentTooLargeError)
	})

	it('decodes an application/x-www-form-urlencoded body to a scrubbed record', async () => {
		const request = new Request('http://localhost/', {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: 'name=Ada+Lovelace&note=fish%20%26%20chips&__proto__=x&constructor=y&prototype=z',
		})
		const value = await readBody(request)
		expect(value).toEqual({ name: 'Ada Lovelace', note: 'fish & chips' })
		expect(isRecord(value) ? Object.keys(value) : undefined).toEqual(['name', 'note'])
	})

	it('reads the urlencoded media type case-insensitively and past its parameters', async () => {
		const request = new Request('http://localhost/', {
			method: 'POST',
			headers: { 'content-type': 'Application/X-WWW-Form-URLEncoded; charset=UTF-8' },
			body: 'city=Z%C3%BCrich',
		})
		await expect(readBody(request)).resolves.toEqual({ city: 'Zürich' })
	})

	it('keeps the last value of a repeated urlencoded field', async () => {
		const request = new Request('http://localhost/', {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: 'role=viewer&role=editor',
		})
		await expect(readBody(request)).resolves.toEqual({ role: 'editor' })
	})

	it('decodes a multipart/form-data body as text', async () => {
		const request = new Request('http://localhost/', {
			method: 'POST',
			headers: { 'content-type': 'multipart/form-data; boundary=fence' },
			body: 'name=Ada',
		})
		await expect(readBody(request)).resolves.toBe('name=Ada')
	})

	it('resolves malformed application/json to undefined instead of throwing', async () => {
		const request = new Request('http://localhost/', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: 'not json',
		})
		await expect(readBody(request)).resolves.toBeUndefined()
	})

	it('rejects a wire body over the limit with a 413', async () => {
		const request = new Request('http://localhost/', { method: 'POST', body: 'x'.repeat(100) })
		await expect(readBody(request, { limit: 10 })).rejects.toThrow(ContentTooLargeError)
	})

	it('decompresses a gzip body transparently', async () => {
		const compressed = await compressServerFixture('{"greeting":"hi"}')
		const request = new Request('http://localhost/', {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
			body: compressed,
		})
		await expect(readBody(request)).resolves.toEqual({ greeting: 'hi' })
	})

	it('aborts a zip-bomb before materializing when decompressed output exceeds the cap', async () => {
		const compressed = await compressServerFixture('x'.repeat(1_000_000))
		const request = new Request('http://localhost/', {
			method: 'POST',
			headers: { 'content-encoding': 'gzip' },
			body: compressed,
		})
		await expect(readBody(request, { limit: 2_000_000, decompression: 1000 })).rejects.toThrow(
			ContentTooLargeError,
		)
	})

	it('rejects with 413 when a payload is under the wire limit but over the decompression cap', async () => {
		const compressed = await compressServerFixture('y'.repeat(500_000))
		expect(compressed.byteLength).toBeLessThan(50_000)
		const request = new Request('http://localhost/', {
			method: 'POST',
			headers: { 'content-encoding': 'gzip' },
			body: compressed,
		})
		await expect(readBody(request, { limit: 50_000, decompression: 10_000 })).rejects.toThrow(
			ContentTooLargeError,
		)
	})

	it('maps a corrupt compressed stream to a distinct 400, not a 413', async () => {
		const request = new Request('http://localhost/', {
			method: 'POST',
			headers: { 'content-encoding': 'gzip' },
			body: new Uint8Array([1, 2, 3, 4, 5]),
		})
		const caught = await readBody(request, { limit: 1000, decompression: 1000 }).then(
			() => undefined,
			(error: unknown) => error,
		)
		expect(caught).toBeInstanceOf(HTTPError)
		expect(caught instanceof ContentTooLargeError).toBe(false)
		const status = caught instanceof HTTPError ? caught.status : undefined
		expect(status).toBe(400)
	})
})

describe('decompressRequestBody', () => {
	it('decompresses gzip bytes back to their original content', async () => {
		const compressed = await compressServerFixture('hello world')
		const bytes = await decompressRequestBody(compressed, 'gzip', 1_000_000)
		expect(new TextDecoder().decode(bytes)).toBe('hello world')
	})

	it('allows a large decompressed output when the cap is uncapped (non-positive)', async () => {
		const compressed = await compressServerFixture('z'.repeat(200_000))
		const bytes = await decompressRequestBody(compressed, 'gzip', 0)
		expect(bytes.byteLength).toBe(200_000)
	})
})

// ── Node-bound port helpers (real sockets, no mocks) ─────────────────────────

describe('discoverPort', () => {
	it('resolves a free, non-zero ephemeral port with no preferred argument', async () => {
		const port = await discoverPort()
		expect(port).toBeGreaterThan(0)
	})

	it('returns the preferred port when it is free', async () => {
		const preferred = await discoverPort()
		const port = await discoverPort(preferred)
		expect(port).toBe(preferred)
	})

	it('falls back to an ephemeral port when the preferred one is taken', async () => {
		const preferred = await discoverPort()
		const holder = net.createServer()
		await new Promise<void>((resolve) => holder.listen(preferred, resolve))
		try {
			const fallback = await discoverPort(preferred)
			expect(fallback).toBeGreaterThan(0)
			expect(fallback).not.toBe(preferred)
		} finally {
			await new Promise<void>((resolve) => holder.close(() => resolve()))
		}
	})
})

describe('buildErrorResponse', () => {
	it.each(BOUNDARY_RENDER_CASES)(
		'renders $label as $status without throwing',
		async ({ build, expose, status, body }) => {
			const rendered = attempt(() => buildErrorResponse(build(), expose))
			expect(rendered.success).toBe(true)
			if (!rendered.success) throw rendered.error
			expect(rendered.value.status).toBe(status)
			expect(body === null ? rendered.value.body : await rendered.value.text()).toBe(body)
		},
	)
})
