import type { EchoState, ServerUpgrade } from '../../setupServer.js'
import type { IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import type { DispatcherInterface } from '@orkestrel/router'
import type {
	ConnectionStateFunction,
	RequestLine,
	ServerInterface,
	ServerOptions,
	ServerStatus,
} from '@src/server'
import { once } from 'node:events'
import http from 'node:http'
import net from 'node:net'
import { finished as streamFinished } from 'node:stream/promises'
import { afterEach, describe, expect, expectTypeOf, it } from 'vitest'
import { attempt, ContractError } from '@orkestrel/contract'
import { createDispatcher } from '@orkestrel/router'
import { createServer, createStream, HTTPError, isServerError } from '@src/server'
import { createRecorder, requireValue, waitForCondition, waitForDelay } from '@orkestrel/test'
import { waitForSocketClose } from '@orkestrel/test/server'
import {
	BOUNDARY_HIDDEN,
	SERVER_TIMEOUT_REFUSALS,
	SERVER_TIMEOUT_RELATIONS,
	ServerObservation,
	buildControlOptions,
	claimUpgrades,
	createBoundaryDispatcher,
	createEchoDispatcher,
	createPingDispatcher,
	createUploadDispatcher,
	trackServer,
	holdUpgrade,
	openPausedResponse,
	probeConnectionDrop,
	probeLoopback,
	rawRequest,
	readBoundaryReply,
	upgradeRequest,
} from '../../setupServer.js'

// Claim every upgrade and HOLD the socket, which is what a real WebSocket
// handler does after its handshake — the tests that end the socket inline
// (the fan-out suite below) never reach the stop path this exercises. The
// returned array is the live set of sockets the server handed over.

const running: Array<{ stop(): Promise<void> }> = []

describe('Server', () => {
	afterEach(async () => {
		await Promise.all(running.splice(0).map((server) => server.stop().catch(() => undefined)))
	})

	describe('lifecycle', () => {
		it('starts on an ephemeral port, serves a route, and reports listening', async () => {
			const server = trackServer(
				running,
				createServer({
					dispatcher: createEchoDispatcher(),
					state: (c) => ({ ip: c.ip, encrypted: c.encrypted }),
				}),
			)
			expect(server.status).toBe('idle')
			expect(server.address).toBeUndefined()
			const port = await server.start()
			expect(server.status).toBe('listening')
			expect(server.port).toBe(port)
			expect(server.address?.port).toBe(port)
			expect(server.id).toMatch(/[0-9a-f-]{36}/)
			const response = await fetch(`http://127.0.0.1:${port}/ping`)
			expect(await response.text()).toBe('pong')
			await server.stop()
			expect(server.address).toBeUndefined()
		})

		it('transitions idle → listening → stopped and refuses start while listening', async () => {
			const server = trackServer(
				running,
				createServer({ dispatcher: createPingDispatcher(), state: () => undefined }),
			)
			await server.start()
			await expect(server.start()).rejects.toThrow(/cannot start/)
			expect(server.status).toBe('listening')
		})

		it('refuses a wrong-status start with a ServerError naming the status it refused from', async () => {
			const server = trackServer(
				running,
				createServer({ dispatcher: createPingDispatcher(), state: () => undefined }),
			)
			await server.start()
			const refusal: unknown = await server.start().catch((error: unknown) => error)
			expect(isServerError(refusal)).toBe(true)
			if (!isServerError(refusal)) throw new Error('expected ServerError')
			expect(refusal.code).toBe('STATUS')
			expect(refusal.name).toBe('ServerError')
			expect(refusal.context).toEqual({ status: 'listening' })
			expect(server.status).toBe('listening')
		})

		it('starts cleanly within its configured deadline and ignores caller abort after binding', async () => {
			const controller = new AbortController()
			const server = trackServer(
				running,
				createServer({
					dispatcher: createPingDispatcher(),
					state: () => undefined,
					timeouts: { start: 500 },
				}),
			)
			const port = await server.start(controller.signal)
			controller.abort()
			const response = await fetch(`http://127.0.0.1:${port}/ping`)
			expect(response.status).toBe(200)
			expect(await response.text()).toBe('pong')
		})

		it('is idempotent on destroy and leaves the server stopped', async () => {
			const server = createServer({ dispatcher: createPingDispatcher(), state: () => undefined })
			await server.start()
			await server.destroy()
			await server.destroy()
			expect(server.status).toBe('stopped')
			expect(server.port).toBeUndefined()
			expect(server.address).toBeUndefined()
		})
	})

	describe('the node:http timeout relation', () => {
		it.each(SERVER_TIMEOUT_RELATIONS)(
			'refuses at construction exactly when node:http refuses ($label)',
			({ timeouts, refused }) => {
				const node = attempt(() => http.createServer(buildControlOptions(timeouts)))
				const built = attempt(() =>
					createServer({ dispatcher: createPingDispatcher(), state: () => undefined, timeouts }),
				)
				expect(node.success).toBe(!refused)
				expect(built.success).toBe(!refused)
				const error = built.success ? undefined : built.error
				expect(error instanceof ContractError).toBe(refused)
				expect(
					error instanceof ContractError ? [error.code, error.context?.path] : undefined,
				).toEqual(refused ? ['range', ['options', 'timeouts', 'headers']] : undefined)
			},
		)

		it('admits an inherited request timeout the relation does not read as positive', () => {
			const timeouts = Object.create({ request: Number.NaN })
			const built = attempt(() =>
				createServer({ dispatcher: createPingDispatcher(), state: () => undefined, timeouts }),
			)
			expect(built.success).toBe(true)
		})

		it('starts and serves under timeouts the former headers ≤ keepalive check refused', async () => {
			const server = trackServer(
				running,
				createServer({
					dispatcher: createPingDispatcher(),
					state: () => undefined,
					host: '127.0.0.1',
					timeouts: { headers: 5_000, keepalive: 1_000 },
				}),
			)
			const port = await server.start()
			const response = await fetch(`http://127.0.0.1:${port}/ping`)
			await expect(response.text()).resolves.toBe('pong')
		})

		it.each(SERVER_TIMEOUT_REFUSALS)(
			'refuses timeouts.$key of $value with a ContractError of code range that names the key and its limit',
			({ key, value, limit }) => {
				const built = attempt(() =>
					createServer({
						dispatcher: createPingDispatcher(),
						state: () => undefined,
						timeouts: { [key]: value },
					}),
				)
				const error = built.success ? undefined : built.error
				expect(error).toBeInstanceOf(ContractError)
				expect(error).toMatchObject({
					code: 'range',
					message: `Server: options.timeouts.${key} must be an integer from 0 through ${limit}`,
					context: { path: ['options', 'timeouts', key] },
				})
			},
		)

		it('accepts 0 for each node:http timeout, 2_147_483_647 for headers and request, and keepalive up to 2_147_482_647 but not one past it', () => {
			const accepted = [
				{ headers: 0 },
				{ request: 0 },
				{ keepalive: 0 },
				{ headers: 2_147_483_647, request: 2_147_483_647 },
				{ keepalive: 2_147_482_647 },
			].map(
				(timeouts) =>
					createServer({ dispatcher: createPingDispatcher(), state: () => undefined, timeouts })
						.status,
			)
			expect(accepted).toEqual(['idle', 'idle', 'idle', 'idle', 'idle'])
		})
	})

	const REFUSED_LIMIT = 'a non-negative finite number'
	const REFUSED_DURATION = 'an integer from 0 through 2_147_483_647'

	describe('construction guards', () => {
		it.each([
			{
				options: { state: 'x' },
				code: 'placement',
				path: ['options', 'state'],
				limit: 'a function',
			},
			{
				options: { report: 'x' },
				code: 'placement',
				path: ['options', 'report'],
				limit: 'a function',
			},
			{
				options: { drain: Number.NaN },
				code: 'range',
				path: ['options', 'drain'],
				limit: REFUSED_DURATION,
			},
			{
				options: { drain: 1.5 },
				code: 'range',
				path: ['options', 'drain'],
				limit: REFUSED_DURATION,
			},
			{
				options: { drain: 3e9 },
				code: 'range',
				path: ['options', 'drain'],
				limit: REFUSED_DURATION,
			},
			{ options: { limit: -1 }, code: 'range', path: ['options', 'limit'], limit: REFUSED_LIMIT },
			{
				options: { limit: Number.POSITIVE_INFINITY },
				code: 'range',
				path: ['options', 'limit'],
				limit: REFUSED_LIMIT,
			},
			{
				options: { timeouts: { start: 1.5 } },
				code: 'range',
				path: ['options', 'timeouts', 'start'],
				limit: REFUSED_DURATION,
			},
			{
				options: { timeouts: { start: 3e9 } },
				code: 'range',
				path: ['options', 'timeouts', 'start'],
				limit: REFUSED_DURATION,
			},
			{
				options: { timeouts: { start: -1 } },
				code: 'range',
				path: ['options', 'timeouts', 'start'],
				limit: REFUSED_DURATION,
			},
			{
				options: { timeouts: { keepalive: 2_147_482_648 } },
				code: 'range',
				path: ['options', 'timeouts', 'keepalive'],
				limit: 'an integer from 0 through 2_147_482_647',
			},
			{
				options: { timeouts: { headers: 501, request: 500 } },
				code: 'range',
				path: ['options', 'timeouts', 'headers'],
				limit:
					'no greater than options.timeouts.request (300_000 when omitted) while it is positive',
			},
			{
				options: { sockets: { connections: 1.5 } },
				code: 'range',
				path: ['options', 'sockets', 'connections'],
				limit: 'a non-negative integer',
			},
			{
				options: { sockets: { headers: Number.NaN } },
				code: 'range',
				path: ['options', 'sockets', 'headers'],
				limit: 'a non-negative integer',
			},
			{
				options: { sockets: { requests: -1 } },
				code: 'range',
				path: ['options', 'sockets', 'requests'],
				limit: 'a non-negative integer',
			},
		])('refuses $path with a ContractError of code $code', ({ options, code, path, limit }) => {
			const built = attempt(() =>
				Reflect.apply(createServer, undefined, [
					{ dispatcher: createPingDispatcher(), state: () => undefined, ...options },
				]),
			)
			const error = built.success ? undefined : built.error
			expect(error).toBeInstanceOf(ContractError)
			expect(error).toMatchObject({
				code,
				message: `Server: ${path.join('.')} must be ${limit}`,
				context: { path, limit },
			})
		})

		it('accepts the upper bound of drain and timeouts.start', () => {
			for (const options of [{ drain: 2_147_483_647 }, { timeouts: { start: 2_147_483_647 } }]) {
				expect(
					createServer({ dispatcher: createPingDispatcher(), state: () => undefined, ...options })
						.status,
				).toBe('idle')
			}
		})
	})

	describe('bounded cancellable startup', () => {
		it('cancels a pending bind from the caller signal and remains restartable', async () => {
			const controller = new AbortController()
			const reason = new Error('cancel startup')
			const server = trackServer(
				running,
				createServer({ dispatcher: createPingDispatcher(), state: () => undefined }),
			)
			const starting = server.start(controller.signal)
			controller.abort(reason)
			await expect(starting).rejects.toBe(reason)
			expect(server.status).toBe('idle')
			expect(server.port).toBeUndefined()
			const retryController = new AbortController()
			const retryReason = new Error('cancel retry')
			const restarting = server.start(retryController.signal)
			retryController.abort(retryReason)
			await expect(restarting).rejects.toBe(retryReason)
			expect(server.status).toBe('idle')
		})

		it('times out a zero-window bind and leaves the lifecycle able to start again', async () => {
			const server = createServer({
				dispatcher: createPingDispatcher(),
				state: () => undefined,
				timeouts: { start: 0 },
			})
			await expect(server.start()).rejects.toMatchObject({ name: 'TimeoutError' })
			expect(server.status).toBe('idle')
			expect(server.port).toBeUndefined()
			await expect(server.start()).rejects.toMatchObject({ name: 'TimeoutError' })
			expect(server.status).toBe('idle')
		})
	})

	describe('socket caps', () => {
		it('applies the connection cap before bind', async () => {
			const server = trackServer(
				running,
				createServer({
					dispatcher: createPingDispatcher(),
					state: () => undefined,
					sockets: { connections: 0 },
				}),
			)
			const port = await server.start()
			await expect(probeConnectionDrop(port)).resolves.toBe(true)
		})

		it('limits parsed incoming headers', async () => {
			const dispatcher = createDispatcher<undefined>()
			dispatcher.add({
				method: 'GET',
				path: '/headers',
				handler: (request) => new Response(request.headers.get('x-extra') ?? 'missing'),
			})
			const server = trackServer(
				running,
				createServer({ dispatcher, state: () => undefined, sockets: { headers: 1 } }),
			)
			const port = await server.start()
			const raw = await rawRequest(
				port,
				'GET /headers HTTP/1.1\r\nHost: localhost\r\nX-Extra: present\r\nConnection: close\r\n\r\n',
			)
			expect(raw).not.toContain('present')
			expect(
				raw.includes('HTTP/1.1 431 Request Header Fields Too Large') || raw.includes('missing'),
			).toBe(true)
		})

		it('closes keep-alive after the configured requests-per-socket cap', async () => {
			const server = trackServer(
				running,
				createServer({
					dispatcher: createPingDispatcher(),
					state: () => undefined,
					sockets: { requests: 1 },
				}),
			)
			const port = await server.start()
			const raw = await rawRequest(
				port,
				'GET /ping HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n',
			)
			expect(raw).toMatch(/\r\nConnection: close\r\n/i)
		})
	})

	describe('host and port bind', () => {
		it('binds the exact configured port and rejects a duplicate EADDRINUSE bind', async () => {
			const first = trackServer(
				running,
				createServer({ dispatcher: createPingDispatcher(), state: () => undefined }),
			)
			const port = await first.start()
			const second = createServer({
				dispatcher: createPingDispatcher(),
				state: () => undefined,
				port,
			})
			await expect(second.start()).rejects.toThrow(/EADDRINUSE/)
			expect(second.status).toBe('idle')
		})

		it('exposes an IPv4 literal host and its real ephemeral port', async () => {
			const server = trackServer(
				running,
				createServer({
					dispatcher: createPingDispatcher(),
					state: () => undefined,
					host: '127.0.0.1',
				}),
			)
			const port = await server.start()
			expect(server.address).toEqual({ address: '127.0.0.1', family: 'IPv4', port })
			const response = await fetch(`http://127.0.0.1:${port}/ping`)
			expect(await response.text()).toBe('pong')
		})

		it('exposes an IPv6 literal host and its real ephemeral port', async (context) => {
			context.skip(!(await probeLoopback('::1')), 'IPv6 loopback is unavailable on this host')
			const server = trackServer(
				running,
				createServer({ dispatcher: createPingDispatcher(), state: () => undefined, host: '::1' }),
			)
			const port = await server.start()
			expect(server.address).toEqual({ address: '::1', family: 'IPv6', port })
			const response = await fetch(`http://[::1]:${port}/ping`)
			expect(await response.text()).toBe('pong')
		})

		it('defaults to an ephemeral port when none is configured', async () => {
			const server = trackServer(
				running,
				createServer({ dispatcher: createPingDispatcher(), state: () => undefined }),
			)
			const port = await server.start()
			expect(port).toBeGreaterThan(0)
			expect(server.port).toBe(port)
		})
	})

	describe('restart and idempotent lifecycle', () => {
		it('restarts after a stop and a fresh run is NOT born aborted', async () => {
			const dispatcher = createDispatcher<undefined>()
			dispatcher.add({
				method: 'GET',
				path: '/check',
				handler: (request) => new Response(request.signal.aborted ? 'aborted' : 'ok'),
			})
			const server = trackServer(running, createServer({ dispatcher, state: () => undefined }))
			const first = await server.start()
			expect((await fetch(`http://127.0.0.1:${first}/check`)).status).toBe(200)
			await server.stop()
			expect(server.status).toBe('stopped')
			const second = await server.start()
			expect(server.status).toBe('listening')
			expect(second).toBeGreaterThan(0)
			const response = await fetch(`http://127.0.0.1:${second}/check`)
			expect(response.status).toBe(200)
			expect(await response.text()).toBe('ok')
		})

		it('resolves stop at once as a safe no-op before start', async () => {
			const server = createServer({ dispatcher: createPingDispatcher(), state: () => undefined })
			expect(server.status).toBe('idle')
			const settled = new ServerObservation(false)
			const stopping = server.stop().then(() => {
				settled.value = true
			})
			// One host timer runs no I/O for an idle server, so only an already-settled stop finishes here.
			await waitForDelay(0)
			expect(settled.value).toBe(true)
			await stopping
			expect(server.status).toBe('idle')
		})

		it('resolves stop at once while start binds and leaves the bind to finish', async () => {
			const server = trackServer(
				running,
				createServer({ dispatcher: createPingDispatcher(), state: () => undefined }),
			)
			const starting = server.start()
			expect(server.status).toBe('starting')
			const seen = new ServerObservation<ServerStatus | undefined>(undefined)
			const stopping = server.stop().then(() => {
				seen.value = server.status
			})
			await expect(stopping).resolves.toBeUndefined()
			// The bind's `listening` event waits for a later tick, so a stop settled at once sees `starting`.
			expect(seen.value).toBe('starting')
			const port = await starting
			expect(server.status).toBe('listening')
			expect(await (await fetch(`http://127.0.0.1:${port}/ping`)).text()).toBe('pong')
		})

		it('treats double stop as a no-op', async () => {
			const server = createServer({ dispatcher: createPingDispatcher(), state: () => undefined })
			await server.start()
			await server.stop()
			expect(server.status).toBe('stopped')
			await expect(server.stop()).resolves.toBeUndefined()
			expect(server.status).toBe('stopped')
			expect(server.port).toBeUndefined()
			expect(server.address).toBeUndefined()
		})

		it('tears down on destroy while listening without a prior stop, and the socket refuses new connections', async () => {
			const server = createServer({ dispatcher: createPingDispatcher(), state: () => undefined })
			const port = await server.start()
			await server.destroy()
			expect(server.status).toBe('stopped')
			expect(server.address).toBeUndefined()
			await expect(server.destroy()).resolves.toBeUndefined()
			await expect(fetch(`http://127.0.0.1:${port}/ping`)).rejects.toBeDefined()
		})

		it('settles start and leaves status stopped when destroy runs while starting', async () => {
			const server = createServer({ dispatcher: createPingDispatcher(), state: () => undefined })
			const starting = server.start()
			expect(server.status).toBe('starting')
			await server.destroy()
			expect(server.status).toBe('stopped')
			await expect(starting).rejects.toThrow(/destroyed while starting/)
			expect(server.status).toBe('stopped')
		})
	})

	describe('stop signal reaches handlers', () => {
		it('fires request.signal on stop for an observing handler', async () => {
			const dispatcher = createDispatcher<undefined>()
			const capturedSignal = new ServerObservation<AbortSignal | undefined>(undefined)
			const entered = Promise.withResolvers<void>()
			dispatcher.add({
				method: 'GET',
				path: '/watch',
				handler: async (request) => {
					capturedSignal.value = request.signal
					// Observable gate — stop() below is only called once the handler is
					// provably in flight, instead of relying on a fixed-delay guess.
					entered.resolve()
					await waitForDelay(60)
					return new Response(request.signal.aborted ? 'aborted' : 'ok')
				},
			})
			const server = trackServer(
				running,
				createServer({ dispatcher, state: () => undefined, drain: 500 }),
			)
			const port = await server.start()
			const inflight = fetch(`http://127.0.0.1:${port}/watch`)
			await entered.promise
			const stopping = server.stop()
			await waitForDelay(15)
			expect(capturedSignal.value?.aborted).toBe(true)
			await inflight
			await stopping
		})
	})

	describe('client disconnect signal reaches streaming handlers', () => {
		it('aborts an idle streaming handler when the client destroys its response socket', async () => {
			const aborted = Promise.withResolvers<void>()
			const dispatcher = createDispatcher<undefined>()
			dispatcher.add({
				method: 'GET',
				path: '/events',
				handler: (request) => {
					const stream = createStream()
					request.signal.addEventListener('abort', () => aborted.resolve(), { once: true })
					stream.write({ data: 'ready' })
					void aborted.promise.then(() => stream.end())
					return stream.response
				},
			})
			const server = trackServer(running, createServer({ dispatcher, state: () => undefined }))
			const port = await server.start()
			const connected = Promise.withResolvers<IncomingMessage>()
			const client = http.get(`http://127.0.0.1:${port}/events`, (response) =>
				connected.resolve(response),
			)
			client.on('error', (error) => connected.reject(error))
			const response = await connected.promise
			response.on('error', () => undefined)
			try {
				await once(response, 'data')
				response.socket.destroy()
				// A real TCP teardown crosses Node's response-close boundary asynchronously;
				// bound the proof so a missing disconnect binding fails instead of hanging.
				const observed = await Promise.race([
					aborted.promise.then(() => true),
					waitForDelay(2_000).then(() => false),
				])
				expect(observed).toBe(true)
			} finally {
				response.destroy()
				client.destroy()
			}
		}, 10_000)
	})

	describe('setup-phase crash safety', () => {
		it('catches a throwing state function at the boundary as 500 and keeps answering requests', async () => {
			const dispatcher = createDispatcher<undefined>()
			dispatcher.add({ method: 'GET', path: '/ping', handler: () => new Response('pong') })
			const server = trackServer(
				running,
				createServer({
					dispatcher,
					state: () => {
						throw new Error('state boom')
					},
				}),
			)
			const port = await server.start()
			const first = await fetch(`http://127.0.0.1:${port}/ping`)
			expect(first.status).toBe(500)
			expect(server.status).toBe('listening')
			const second = await fetch(`http://127.0.0.1:${port}/ping`)
			expect(second.status).toBe(500)
		})

		it('answers a malformed Host header with 400 without crashing and keeps answering requests', async () => {
			const server = trackServer(
				running,
				createServer({ dispatcher: createPingDispatcher(), state: () => undefined }),
			)
			const port = await server.start()
			const raw = await rawRequest(port, 'GET / HTTP/1.1\r\nHost: foo bar\r\n\r\n')
			expect(raw).toMatch(/^HTTP\/1\.1 400/)
			expect(raw).toContain('invalid request')
			const response = await fetch(`http://127.0.0.1:${port}/ping`)
			expect(response.status).toBe(200)
			expect(await response.text()).toBe('pong')
		})

		it('fires the error event with the original error on an escaping handler throw', async () => {
			const errors = createRecorder<readonly [unknown]>()
			const dispatcher = createDispatcher<undefined>()
			dispatcher.add({
				method: 'GET',
				path: '/boom',
				handler: () => {
					throw new Error('original boom')
				},
			})
			const server = trackServer(running, createServer({ dispatcher, state: () => undefined }))
			server.emitter.on('error', errors.handler)
			const port = await server.start()
			const response = await fetch(`http://127.0.0.1:${port}/boom`)
			expect(response.status).toBe(500)
			expect(errors.count).toBe(1)
			const errorArg = errors.calls[0]?.[0]
			expect(errorArg).toBeInstanceOf(Error)
			expect(errorArg instanceof Error ? errorArg.message : undefined).toBe('original boom')
		})
	})

	describe('connection facts', () => {
		it('threads a peer ip and encrypted: false over plaintext into state', async () => {
			const dispatcher = createDispatcher<EchoState>()
			dispatcher.add({
				method: 'GET',
				path: '/who',
				handler: (_request, context) => Response.json(context.state),
			})
			const server = trackServer(
				running,
				createServer({
					dispatcher,
					state: (connection) => ({ ip: connection.ip, encrypted: connection.encrypted }),
				}),
			)
			const port = await server.start()
			const response = await fetch(`http://127.0.0.1:${port}/who`)
			await expect(response.json()).resolves.toEqual({
				ip: expect.any(String),
				encrypted: false,
			})
		})
	})

	describe('context body caching', () => {
		it('caches the body so multiple middleware reads return the same value, read exactly once', async () => {
			// `body()` is a MiddlewareContext concern — the terminal
			// `dispatcher.handle(request, context.state)` only threads `state`, not
			// `context` itself, so only middleware can read the body.
			const dispatcher = createDispatcher<undefined>()
			dispatcher.add({ method: 'POST', path: '/echo', handler: () => new Response('ok') })
			const firstRead = new ServerObservation<unknown>(undefined)
			const secondRead = new ServerObservation<unknown>(undefined)
			const server = trackServer(
				running,
				createServer({
					dispatcher,
					state: () => undefined,
					middleware: [
						async (_request, context, next) => {
							firstRead.value = await context.body()
							return next()
						},
						async (_request, context, next) => {
							// A second middleware reads it too — the same cached value, the
							// underlying stream is never read twice.
							secondRead.value = await context.body()
							return next()
						},
					],
				}),
			)
			const port = await server.start()
			const response = await fetch(`http://127.0.0.1:${port}/echo`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ n: 1 }),
			})
			expect(response.status).toBe(200)
			expect(firstRead.value).toEqual({ n: 1 })
			expect(secondRead.value).toEqual({ n: 1 })
			expect(firstRead.value).toBe(secondRead.value)
		})
	})

	describe('concurrency', () => {
		it('serves 20 parallel requests against a slow handler — none dropped', async () => {
			const dispatcher = createDispatcher<undefined>()
			dispatcher.add({
				method: 'GET',
				path: '/echo/:id',
				handler: async (request) => {
					await waitForDelay(40)
					const id = new URL(request.url).pathname.split('/').pop()
					return new Response(id)
				},
			})
			const server = trackServer(running, createServer({ dispatcher, state: () => undefined }))
			const port = await server.start()
			const ids = Array.from({ length: 20 }, (_value, index) => String(index))
			const bodies = await Promise.all(
				ids.map(async (id) => (await fetch(`http://127.0.0.1:${port}/echo/${id}`)).text()),
			)
			expect(bodies.sort((a, b) => Number(a) - Number(b))).toEqual(ids)
		})
	})

	describe('graceful drain', () => {
		it('lets an in-flight slow handler finish, then refuses new requests', async () => {
			const dispatcher = createDispatcher<undefined>()
			dispatcher.add({
				method: 'GET',
				path: '/slow',
				handler: async () => {
					await waitForDelay(120)
					return new Response('done')
				},
			})
			const server = createServer({ dispatcher, state: () => undefined, drain: 2_000 })
			const port = await server.start()
			const inflight = fetch(`http://127.0.0.1:${port}/slow`)
			await waitForDelay(30)
			const stopping = server.stop()
			const response = await inflight
			expect(await response.text()).toBe('done')
			await stopping
			expect(server.status).toBe('stopped')
			await expect(fetch(`http://127.0.0.1:${port}/slow`)).rejects.toBeDefined()
		})

		it('forces closed after the drain deadline when a handler hangs', async () => {
			const dispatcher = createDispatcher<undefined>()
			dispatcher.add({
				method: 'GET',
				path: '/hang',
				handler: async () => {
					await waitForDelay(10_000)
					return new Response('never')
				},
			})
			const server = createServer({ dispatcher, state: () => undefined, drain: 40 })
			const port = await server.start()
			const inflight = fetch(`http://127.0.0.1:${port}/hang`).catch((error: unknown) => error)
			await waitForDelay(20)
			await server.stop()
			expect(server.status).toBe('stopped')
			await inflight
		})
	})

	describe('clean stop ends each connection when no request exchange is open on it', () => {
		it('closes a connection that never sent a request, well inside the drain deadline', async () => {
			const server = trackServer(
				running,
				createServer({ dispatcher: createPingDispatcher(), state: () => undefined, drain: 10_000 }),
			)
			const port = await server.start()
			// What a client leaves behind after it aborts a fetch: a connection that sends nothing.
			// Node does not count it as idle, so `closeIdleConnections()` leaves it open.
			const silent = net.createConnection({ port, host: '127.0.0.1' })
			try {
				await once(silent, 'connect')
				// The listener accepts connections in arrival order, so a later connection's round trip
				// proves the server already holds the silent one before `stop()` runs.
				const reply = await rawRequest(
					port,
					'GET /ping HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
				)
				expect(reply).toContain('pong')
				const started = performance.now()
				const stopping = server.stop()
				await waitForSocketClose(silent, { budget: 1_000 })
				await stopping
				expect(performance.now() - started).toBeLessThan(1_000)
				expect(server.status).toBe('stopped')
			} finally {
				silent.destroy()
			}
		})

		it('finishes a request in flight across stop() before it ends the silent connection beside it', async () => {
			const arrived = Promise.withResolvers<void>()
			const release = Promise.withResolvers<void>()
			const dispatcher = createDispatcher<undefined>()
			dispatcher.add({
				method: 'GET',
				path: '/slow',
				handler: async () => {
					arrived.resolve()
					await release.promise
					return new Response('done')
				},
			})
			const order: string[] = []
			const drained = createRecorder<readonly [number, number]>()
			const server = trackServer(
				running,
				createServer({
					dispatcher,
					state: () => undefined,
					drain: 10_000,
					on: {
						drain: drained.handler,
						response: () => {
							order.push('response')
						},
					},
				}),
			)
			const port = await server.start()
			const silent = net.createConnection({ port, host: '127.0.0.1' })
			silent.once('close', () => {
				order.push('silent')
			})
			try {
				await once(silent, 'connect')
				const inflight = fetch(`http://127.0.0.1:${port}/slow`)
				await arrived.promise
				const started = performance.now()
				const stopping = server.stop()
				// The drain holds the close while `/slow` is parked, so nothing has ended across these turns.
				await waitForDelay(20)
				expect(order).toEqual([])
				expect(silent.destroyed).toBe(false)
				release.resolve()
				const response = await inflight
				expect(await response.text()).toBe('done')
				await waitForSocketClose(silent, { budget: 1_000 })
				await stopping
				expect(performance.now() - started).toBeLessThan(1_000)
				expect(order).toEqual(['response', 'silent'])
				// The drain settled with nothing pending, so the close that followed cut no request.
				expect(drained.calls).toEqual([[0, 0]])
			} finally {
				silent.destroy()
			}
		})

		it('counts a request a kept-alive connection sends during the drain, then closes that idle connection', async () => {
			const arrived = Promise.withResolvers<void>()
			const release = Promise.withResolvers<void>()
			const late = Promise.withResolvers<void>()
			const lateRelease = Promise.withResolvers<void>()
			const dispatcher = createDispatcher<undefined>()
			dispatcher.add({ method: 'GET', path: '/ping', handler: () => new Response('pong') })
			dispatcher.add({
				method: 'GET',
				path: '/slow',
				handler: async () => {
					arrived.resolve()
					await release.promise
					return new Response('done')
				},
			})
			dispatcher.add({
				method: 'GET',
				path: '/signal',
				handler: async (request) => {
					late.resolve()
					await lateRelease.promise
					return new Response(`aborted=${String(request.signal.aborted)}`)
				},
			})
			const drained = createRecorder<readonly [number, number]>()
			const server = trackServer(
				running,
				createServer({
					dispatcher,
					state: () => undefined,
					drain: 10_000,
					on: { drain: drained.handler },
				}),
			)
			const port = await server.start()
			const kept = net.createConnection({ port, host: '127.0.0.1' })
			const received = new ServerObservation('')
			kept.on('data', (chunk: Buffer) => {
				received.value += chunk.toString('utf8')
			})
			try {
				await once(kept, 'connect')
				kept.write('GET /ping HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n')
				await waitForCondition('the kept-alive reply before stop()', () =>
					received.value.includes('pong'),
				)
				// A request held in flight keeps the drain parked while the kept-alive connection sends.
				const inflight = fetch(`http://127.0.0.1:${port}/slow`)
				await arrived.promise
				const started = performance.now()
				const stopping = server.stop()
				kept.write('GET /signal HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n')
				await late.promise
				release.resolve()
				expect(await (await inflight).text()).toBe('done')
				// `/slow` has finished and the late request is still parked, so only its count holds the
				// drain open: an uncounted request would have let the drain settle before this reply arrived.
				expect(drained.count).toBe(0)
				expect(server.status).toBe('stopping')
				lateRelease.resolve()
				// The stopping state serves it as in-flight work whose stop signal has already fired.
				await waitForCondition('the kept-alive reply during the drain', () =>
					received.value.includes('aborted=true'),
				)
				await waitForSocketClose(kept, { budget: 1_000 })
				await stopping
				expect(performance.now() - started).toBeLessThan(1_000)
				expect(drained.calls).toEqual([[0, 0]])
			} finally {
				kept.destroy()
			}
		})

		it('destroys a connection whose header block has not fully arrived, because no request reached the server', async () => {
			const drained = createRecorder<readonly [number, number]>()
			const server = trackServer(
				running,
				createServer({
					dispatcher: createPingDispatcher(),
					state: () => undefined,
					drain: 10_000,
					on: { drain: drained.handler },
				}),
			)
			const port = await server.start()
			const partial = net.createConnection({ port, host: '127.0.0.1' })
			try {
				await once(partial, 'connect')
				partial.write('GET /ping HTTP/1.1\r\nHost: 127.0.0.1\r\n')
				// A later connection's round trip spans several event-loop turns, so the server has read
				// the partial header block it was sent first before `stop()` runs.
				const reply = await rawRequest(
					port,
					'GET /ping HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
				)
				expect(reply).toContain('pong')
				const started = performance.now()
				const stopping = server.stop()
				await waitForSocketClose(partial, { budget: 1_000 })
				await stopping
				expect(performance.now() - started).toBeLessThan(1_000)
				// A request whose headers never completed is not counted work, so the drain saw none.
				expect(drained.calls).toEqual([[0, 0]])
			} finally {
				partial.destroy()
			}
		})

		it('keeps a connection whose handler answered 413 while its body still uploads', async () => {
			const drained = createRecorder<readonly [number, number]>()
			const server = trackServer(
				running,
				createServer({
					dispatcher: createUploadDispatcher(),
					state: () => undefined,
					drain: 10_000,
					on: { drain: drained.handler },
				}),
			)
			const port = await server.start()
			// The rest of the body outsizes the client's socket send buffer, so writing it completes only
			// while the server keeps reading the connection; a destroyed peer resets it instead.
			const first = 64 * 1024
			const total = 64 * 1024 * 1024
			const request = `POST /upload HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${total}\r\n\r\n`
			const upload = net.createConnection({ port, host: '127.0.0.1' })
			const failures = createRecorder<readonly [unknown]>()
			upload.on('error', failures.handler)
			const received = new ServerObservation('')
			upload.on('data', (chunk: Buffer) => {
				received.value += chunk.toString('utf8')
			})
			try {
				await once(upload, 'connect')
				upload.write(request)
				upload.write(Buffer.alloc(first))
				await waitForCondition('the 413 before stop()', () => received.value.includes('too large'))
				expect(received.value).toMatch(/^HTTP\/1\.1 413 /)
				const stopping = server.stop()
				await waitForCondition('the clean drain', () => drained.count === 1)
				expect(drained.calls).toEqual([[0, 0]])
				// The connection the 413 answered stays open, so it holds `stop()` until it closes.
				expect(server.status).toBe('stopping')
				upload.end(Buffer.alloc(total - first))
				await streamFinished(upload, { readable: false })
				// Every body byte left the client, which a reset or an early close from the server prevents.
				expect(upload.bytesWritten).toBe(Buffer.byteLength(request) + total)
				await waitForSocketClose(upload, { budget: 1_000 })
				await stopping
				expect(failures.count).toBe(0)
				expect(server.status).toBe('stopped')
			} finally {
				upload.destroy()
			}
		})

		it('ends a 413 connection when its upload ends, while the client still holds the socket open', async () => {
			const drained = createRecorder<readonly [number, number]>()
			const server = trackServer(
				running,
				createServer({
					dispatcher: createUploadDispatcher(),
					state: () => undefined,
					drain: 10_000,
					on: { drain: drained.handler },
				}),
			)
			const port = await server.start()
			const first = 64 * 1024
			const total = 4 * 1024 * 1024
			const request = `POST /upload HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${total}\r\n\r\n`
			const upload = net.createConnection({ port, host: '127.0.0.1' })
			const failures = createRecorder<readonly [unknown]>()
			upload.on('error', failures.handler)
			const received = new ServerObservation('')
			upload.on('data', (chunk: Buffer) => {
				received.value += chunk.toString('utf8')
			})
			try {
				await once(upload, 'connect')
				upload.write(request)
				upload.write(Buffer.alloc(first))
				await waitForCondition('the 413 before stop()', () => received.value.includes('too large'))
				const stopping = server.stop()
				await waitForCondition('the clean drain', () => drained.count === 1)
				expect(drained.calls).toEqual([[0, 0]])
				expect(server.status).toBe('stopping')
				// The clock starts once the rest of the body has passed to the kernel: at `drain` when the write
				// buffered, or at once when the host's send buffer took it whole (Windows loopback does, read
				// 2026-10-07). The client keeps its side of the socket open, as a keep-alive client does.
				await (upload.write(Buffer.alloc(total - first))
					? Promise.resolve()
					: once(upload, 'drain'))
				const ended = performance.now()
				await waitForSocketClose(upload, { budget: 1_000 })
				await stopping
				expect(performance.now() - ended).toBeLessThan(1_000)
				expect(failures.count).toBe(0)
				expect(server.status).toBe('stopped')
			} finally {
				upload.destroy()
			}
		})

		it('destroys a kept-alive connection partway through its second header block', async () => {
			const drained = createRecorder<readonly [number, number]>()
			const server = trackServer(
				running,
				createServer({
					dispatcher: createPingDispatcher(),
					state: () => undefined,
					drain: 10_000,
					on: { drain: drained.handler },
				}),
			)
			const port = await server.start()
			const kept = net.createConnection({ port, host: '127.0.0.1' })
			const received = new ServerObservation('')
			kept.on('data', (chunk: Buffer) => {
				received.value += chunk.toString('utf8')
			})
			try {
				await once(kept, 'connect')
				kept.write('GET /ping HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n')
				await waitForCondition('the first kept-alive reply', () => received.value.includes('pong'))
				kept.write('GET /ping HTTP/1.1\r\nHost: 127.0.0.1\r\n')
				// A later connection's round trip spans several event-loop turns, so the server has read
				// the partial header block before `stop()` runs.
				const reply = await rawRequest(
					port,
					'GET /ping HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
				)
				expect(reply).toContain('pong')
				const started = performance.now()
				const stopping = server.stop()
				await waitForSocketClose(kept, { budget: 1_000 })
				await stopping
				expect(performance.now() - started).toBeLessThan(1_000)
				expect(drained.calls).toEqual([[0, 0]])
			} finally {
				kept.destroy()
			}
		})

		it('answers an unknown Expect value with 417 and ends that connection on the clean close', async () => {
			const drained = createRecorder<readonly [number, number]>()
			const requests = createRecorder<readonly [string, string]>()
			const server = trackServer(
				running,
				createServer({
					dispatcher: createUploadDispatcher(),
					state: () => undefined,
					drain: 10_000,
					on: { drain: drained.handler, request: requests.handler },
				}),
			)
			const port = await server.start()
			const expecting = net.createConnection({ port, host: '127.0.0.1' })
			const received = new ServerObservation('')
			expecting.on('data', (chunk: Buffer) => {
				received.value += chunk.toString('utf8')
			})
			try {
				await once(expecting, 'connect')
				// The body is withheld, so Node counts the connection as busy and its own idle close skips it.
				expecting.write(
					'POST /upload HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 1024\r\nExpect: unknown-value\r\n\r\n',
				)
				// Node answers the expectation itself, so the handler never sees this request.
				await waitForCondition('the 417 answer', () => received.value.includes('\r\n\r\n'))
				expect(received.value).toMatch(/^HTTP\/1\.1 417 /)
				const started = performance.now()
				const stopping = server.stop()
				await waitForSocketClose(expecting, { budget: 1_000 })
				await stopping
				expect(performance.now() - started).toBeLessThan(1_000)
				expect(received.value).not.toContain('too large')
				expect(requests.count).toBe(0)
				expect(drained.calls).toEqual([[0, 0]])
			} finally {
				expecting.destroy()
			}
		})

		it('drains a request whose POST body ended before its response, then ends its connection after that response', async () => {
			const arrived = Promise.withResolvers<string>()
			const release = Promise.withResolvers<void>()
			const dispatcher = createDispatcher<undefined>()
			dispatcher.add({
				method: 'POST',
				path: '/echo',
				handler: async (request) => {
					arrived.resolve(await request.text())
					await release.promise
					return new Response('echoed')
				},
			})
			const drained = createRecorder<readonly [number, number]>()
			const server = trackServer(
				running,
				createServer({
					dispatcher,
					state: () => undefined,
					drain: 10_000,
					on: { drain: drained.handler },
				}),
			)
			const port = await server.start()
			const posting = net.createConnection({ port, host: '127.0.0.1' })
			const received = new ServerObservation('')
			posting.on('data', (chunk: Buffer) => {
				received.value += chunk.toString('utf8')
			})
			const closed = new ServerObservation(false)
			posting.once('close', () => {
				closed.value = true
			})
			try {
				await once(posting, 'connect')
				posting.write('POST /echo HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 5\r\n\r\nhello')
				// The handler read the whole body, so only its pending response holds the drain open.
				expect(await arrived.promise).toBe('hello')
				const started = performance.now()
				const stopping = server.stop()
				await waitForDelay(20)
				expect(closed.value).toBe(false)
				expect(drained.count).toBe(0)
				release.resolve()
				await waitForSocketClose(posting, { budget: 1_000 })
				await stopping
				expect(performance.now() - started).toBeLessThan(1_000)
				// The whole response reached the client before the connection ended.
				expect(received.value).toMatch(/^HTTP\/1\.1 200 /)
				expect(received.value).toContain('echoed')
				expect(drained.calls).toEqual([[0, 0]])
			} finally {
				posting.destroy()
			}
		})

		it('serves a kept-alive request sent during the drain and keeps its connection open until the drain settles', async () => {
			const arrived = Promise.withResolvers<void>()
			const release = Promise.withResolvers<void>()
			const dispatcher = createPingDispatcher()
			dispatcher.add({
				method: 'GET',
				path: '/slow',
				handler: async () => {
					arrived.resolve()
					await release.promise
					return new Response('done')
				},
			})
			const drained = createRecorder<readonly [number, number]>()
			const server = trackServer(
				running,
				createServer({
					dispatcher,
					state: () => undefined,
					drain: 10_000,
					on: { drain: drained.handler },
				}),
			)
			const port = await server.start()
			const kept = net.createConnection({ port, host: '127.0.0.1' })
			const received = new ServerObservation('')
			kept.on('data', (chunk: Buffer) => {
				received.value += chunk.toString('utf8')
			})
			const closed = new ServerObservation(false)
			kept.once('close', () => {
				closed.value = true
			})
			const ping = 'GET /ping HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n'
			try {
				await once(kept, 'connect')
				kept.write(ping)
				await waitForCondition(
					'the first kept-alive reply',
					() => (received.value.match(/pong/g)?.length ?? 0) === 1,
				)
				// `/slow` holds the drain open while the kept-alive connection sends.
				const inflight = fetch(`http://127.0.0.1:${port}/slow`)
				await arrived.promise
				const stopping = server.stop()
				kept.write(ping)
				await waitForCondition(
					'the second reply, sent during the drain',
					() => (received.value.match(/pong/g)?.length ?? 0) === 2,
				)
				// A third request on the same connection is served only if the second left it open.
				kept.write(ping)
				await waitForCondition(
					'the third reply or the close',
					() => (received.value.match(/pong/g)?.length ?? 0) === 3 || closed.value,
				)
				expect(received.value.match(/pong/g)?.length ?? 0).toBe(3)
				expect(closed.value).toBe(false)
				expect(drained.count).toBe(0)
				const started = performance.now()
				release.resolve()
				expect(await (await inflight).text()).toBe('done')
				await waitForSocketClose(kept, { budget: 1_000 })
				await stopping
				expect(performance.now() - started).toBeLessThan(1_000)
				expect(drained.calls).toEqual([[0, 0]])
			} finally {
				kept.destroy()
			}
		})

		it('cuts a 413 upload that sends one more byte and stalls when the drain deadline expires', async () => {
			const drained = createRecorder<readonly [number, number]>()
			const server = trackServer(
				running,
				createServer({
					dispatcher: createUploadDispatcher(),
					state: () => undefined,
					drain: 300,
					on: { drain: drained.handler },
				}),
			)
			const port = await server.start()
			const total = 128 * 1024
			const upload = net.createConnection({ port, host: '127.0.0.1' })
			upload.on('error', () => undefined)
			const received = new ServerObservation('')
			upload.on('data', (chunk: Buffer) => {
				received.value += chunk.toString('utf8')
			})
			try {
				await once(upload, 'connect')
				upload.write(`POST /upload HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${total}\r\n\r\n`)
				await waitForCondition('the 413 before stop()', () => received.value.includes('too large'))
				// Each body byte the server reads restarts Node's keep-alive idle timer, which then runs its
				// 5 s default plus Node's 1 s buffer, past this test's budget.
				upload.write(Buffer.alloc(1))
				const started = performance.now()
				const stopping = server.stop()
				await waitForCondition('the clean drain', () => drained.count === 1)
				expect(drained.calls).toEqual([[0, 0]])
				await waitForSocketClose(upload, { budget: 2_000 })
				await stopping
				// The clean close held the open exchange until the 300 ms deadline rather than cutting it.
				expect(performance.now() - started).toBeGreaterThanOrEqual(250)
				expect(server.status).toBe('stopped')
			} finally {
				upload.destroy()
			}
		})

		it('cuts a 413 upload that keeps sending one byte at a time when the drain deadline expires', async () => {
			const drained = createRecorder<readonly [number, number]>()
			const server = trackServer(
				running,
				createServer({
					dispatcher: createUploadDispatcher(),
					state: () => undefined,
					drain: 300,
					timeouts: { keepalive: 100 },
					on: { drain: drained.handler },
				}),
			)
			const port = await server.start()
			const total = 128 * 1024
			const upload = net.createConnection({ port, host: '127.0.0.1' })
			upload.on('error', () => undefined)
			const received = new ServerObservation('')
			upload.on('data', (chunk: Buffer) => {
				received.value += chunk.toString('utf8')
			})
			const drip = new ServerObservation<ReturnType<typeof setInterval> | undefined>(undefined)
			try {
				await once(upload, 'connect')
				upload.write(`POST /upload HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${total}\r\n\r\n`)
				await waitForCondition('the 413 before stop()', () => received.value.includes('too large'))
				// Every byte restarts Node's keep-alive idle timer before it fires, so no Node timeout ends
				// this upload while it keeps sending.
				drip.value = setInterval(() => {
					if (upload.writable) upload.write(Buffer.alloc(1))
				}, 25)
				const started = performance.now()
				const stopping = server.stop()
				await waitForSocketClose(upload, { budget: 2_000 })
				await stopping
				expect(performance.now() - started).toBeGreaterThanOrEqual(250)
				expect(drained.calls).toEqual([[0, 0]])
				expect(server.status).toBe('stopped')
			} finally {
				clearInterval(drip.value)
				upload.destroy()
			}
		})

		it('returns the stop in flight to a concurrent stop() call, so both resolve after the close', async () => {
			const drained = createRecorder<readonly [number, number]>()
			const server = trackServer(
				running,
				createServer({
					dispatcher: createUploadDispatcher(),
					state: () => undefined,
					drain: 10_000,
					on: { drain: drained.handler },
				}),
			)
			const port = await server.start()
			const total = 128 * 1024
			const upload = net.createConnection({ port, host: '127.0.0.1' })
			upload.on('error', () => undefined)
			const received = new ServerObservation('')
			upload.on('data', (chunk: Buffer) => {
				received.value += chunk.toString('utf8')
			})
			try {
				await once(upload, 'connect')
				upload.write(`POST /upload HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${total}\r\n\r\n`)
				await waitForCondition('the 413 before stop()', () => received.value.includes('too large'))
				const settled: string[] = []
				const first = server.stop()
				await waitForCondition('the clean drain', () => drained.count === 1)
				// The 413 exchange still holds the close, so the second call lands while the first waits.
				const second = server.stop()
				const both = Promise.all([
					first.then(() => settled.push('first')),
					second.then(() => settled.push('second')),
				])
				await waitForDelay(20)
				expect(settled).toEqual([])
				expect(server.status).toBe('stopping')
				upload.write(Buffer.alloc(total))
				await waitForSocketClose(upload, { budget: 1_000 })
				await both
				expect(settled).toEqual(['first', 'second'])
				expect(second).toBe(first)
				expect(drained.count).toBe(1)
				expect(server.status).toBe('stopped')
			} finally {
				upload.destroy()
			}
		})

		it('returns the stop in flight to a stop() call made from a stop listener', async () => {
			const gate = Promise.withResolvers<void>()
			const entered = Promise.withResolvers<void>()
			const dispatcher = createDispatcher<undefined>()
			dispatcher.add({
				method: 'GET',
				path: '/hold',
				handler: async () => {
					entered.resolve()
					await gate.promise
					return new Response('held')
				},
			})
			const server = trackServer(
				running,
				createServer({ dispatcher, state: () => undefined, drain: 10_000 }),
			)
			const inner = new ServerObservation<Promise<void> | undefined>(undefined)
			server.emitter.on('stop', () => {
				inner.value = server.stop()
			})
			const port = await server.start()
			try {
				const inflight = fetch(`http://127.0.0.1:${port}/hold`)
				await entered.promise
				const settled = new ServerObservation(false)
				const outer = server.stop()
				void outer.then(() => {
					settled.value = true
				})
				expect(inner.value).toBe(outer)
				await waitForDelay(20)
				expect(settled.value).toBe(false)
				expect(server.status).toBe('stopping')
				gate.resolve()
				expect(await (await inflight).text()).toBe('held')
				await outer
				expect(settled.value).toBe(true)
				expect(server.status).toBe('stopped')
			} finally {
				gate.resolve()
			}
		})

		it('returns the stop in flight to a stop() call made from a stop-signal abort listener', async () => {
			const gate = Promise.withResolvers<void>()
			const entered = Promise.withResolvers<void>()
			const inner = new ServerObservation<Promise<void> | undefined>(undefined)
			const dispatcher = createDispatcher<undefined>()
			dispatcher.add({
				method: 'GET',
				path: '/hold',
				handler: async (request) => {
					request.signal.addEventListener('abort', () => {
						inner.value = server.stop()
					})
					entered.resolve()
					await gate.promise
					return new Response('held')
				},
			})
			const server = trackServer(
				running,
				createServer({ dispatcher, state: () => undefined, drain: 10_000 }),
			)
			const port = await server.start()
			try {
				const inflight = fetch(`http://127.0.0.1:${port}/hold`)
				await entered.promise
				const settled = new ServerObservation(false)
				const outer = server.stop()
				void outer.then(() => {
					settled.value = true
				})
				expect(inner.value).toBe(outer)
				await waitForDelay(20)
				expect(settled.value).toBe(false)
				expect(server.status).toBe('stopping')
				gate.resolve()
				expect(await (await inflight).text()).toBe('held')
				await outer
				expect(settled.value).toBe(true)
				expect(server.status).toBe('stopped')
			} finally {
				gate.resolve()
			}
		})

		it('settles a stop and a destroy() made during the clean close wait, and leaves no deadline timer armed', async () => {
			const drained = createRecorder<readonly [number, number]>()
			const server = createServer({
				dispatcher: createUploadDispatcher(),
				state: () => undefined,
				drain: 10_000,
				on: { drain: drained.handler },
			})
			const port = await server.start()
			const upload = net.createConnection({ port, host: '127.0.0.1' })
			upload.on('error', () => undefined)
			const received = new ServerObservation('')
			upload.on('data', (chunk: Buffer) => {
				received.value += chunk.toString('utf8')
			})
			try {
				await once(upload, 'connect')
				upload.write('POST /upload HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 131072\r\n\r\n')
				await waitForCondition('the 413 before stop()', () => received.value.includes('too large'))
				const stopping = server.stop()
				await waitForCondition('the clean drain', () => drained.count === 1)
				expect(drained.calls).toEqual([[0, 0]])
				// The 413 exchange holds the clean close, so the 10 s deadline is an armed ref'd timer here.
				// A timer an earlier test left can expire meanwhile, so the proof compares against this count.
				const armed = process
					.getActiveResourcesInfo()
					.filter((resource) => resource === 'Timeout').length
				const started = performance.now()
				await Promise.all([stopping, server.destroy()])
				expect(performance.now() - started).toBeLessThan(1_000)
				expect(server.status).toBe('stopped')
				expect(
					process.getActiveResourcesInfo().filter((resource) => resource === 'Timeout').length,
				).toBeLessThan(armed)
				await waitForSocketClose(upload, { budget: 1_000 })
			} finally {
				upload.destroy()
				await server.destroy()
			}
		})

		it('keeps stopped status when destroy() races an already-aborted start()', async () => {
			const server = trackServer(
				running,
				createServer({ dispatcher: createDispatcher<undefined>(), state: () => undefined }),
			)
			const controller = new AbortController()
			controller.abort(new Error('cancel'))
			const starting = server.start(controller.signal)
			const destroying = server.destroy()
			const [startResult, destroyResult] = await Promise.allSettled([starting, destroying])
			expect(startResult.status).toBe('rejected')
			expect(destroyResult.status).toBe('fulfilled')
			expect(server.status).toBe('stopped')
		})

		it('skips draining and emits no drain event when a stop listener calls destroy()', async () => {
			const drained = createRecorder<readonly [number, number]>()
			const server = trackServer(
				running,
				createServer({
					dispatcher: createDispatcher<undefined>(),
					state: () => undefined,
					drain: 10_000,
				}),
			)
			server.emitter.on('stop', () => {
				void server.destroy()
			})
			server.emitter.on('drain', drained.handler)
			await server.start()
			await server.stop()
			expect(drained.count).toBe(0)
			expect(server.status).toBe('stopped')
			expect(server.address).toBeUndefined()
		})

		it('leaves a server restarted after destroy() listening when a superseded stop() settles', async () => {
			const entered = Promise.withResolvers<void>()
			const gate = Promise.withResolvers<void>()
			const dispatcher = createDispatcher<undefined>()
			dispatcher.add({
				method: 'GET',
				path: '/hold',
				handler: async () => {
					entered.resolve()
					await gate.promise
					return new Response('held')
				},
			})
			dispatcher.add({
				method: 'GET',
				path: '/ok',
				handler: () => new Response('ok'),
			})
			const server = trackServer(
				running,
				createServer({ dispatcher, state: () => undefined, drain: 10_000 }),
			)
			const port1 = await server.start()
			const inflight = fetch(`http://127.0.0.1:${port1}/hold`).catch(() => undefined)
			try {
				await entered.promise
				const stopping = server.stop()
				await server.destroy()
				const port2 = await server.start()
				await stopping
				expect(server.status).toBe('listening')
				expect(server.address).toMatchObject({ port: port2 })
				const reply = await fetch(`http://127.0.0.1:${port2}/ok`)
				expect(await reply.text()).toBe('ok')
			} finally {
				gate.resolve()
				await inflight
				await server.destroy()
			}
		})

		it('skips drain emission when destroy() runs as the drain wait settles', async () => {
			const drained = createRecorder<readonly [number, number]>()
			const upgraded = Promise.withResolvers<Duplex>()
			const server = trackServer(
				running,
				createServer({
					dispatcher: createDispatcher<undefined>(),
					state: () => undefined,
					drain: 10_000,
					on: { drain: drained.handler },
				}),
			)
			server.upgrade((_request, socket) => {
				socket.write(
					'HTTP/1.1 101 Switching Protocols\r\nUpgrade: test\r\nConnection: Upgrade\r\n\r\n',
				)
				upgraded.resolve(socket)
				return true
			})
			const port = await server.start()
			const client = net.createConnection({ port, host: '127.0.0.1' })
			client.on('error', () => undefined)
			try {
				await once(client, 'connect')
				client.write(
					'GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: test\r\nConnection: Upgrade\r\n\r\n',
				)
				const serverSocket = await upgraded.promise
				serverSocket.once('close', () => {
					queueMicrotask(() => {
						void server.destroy()
					})
				})
				const stopping = server.stop()
				serverSocket.destroy()
				await stopping
				await server.destroy()
				expect(drained.count).toBe(0)
				expect(server.status).toBe('stopped')
			} finally {
				client.destroy()
				await server.destroy()
			}
		})

		it('refuses a request pipelined behind a 413 body that ends after the clean close', async () => {
			const drained = createRecorder<readonly [number, number]>()
			const requests = createRecorder<readonly [string, string]>()
			const server = trackServer(
				running,
				createServer({
					dispatcher: createUploadDispatcher(),
					state: () => undefined,
					drain: 10_000,
					on: { drain: drained.handler, request: requests.handler },
				}),
			)
			const port = await server.start()
			const first = 64 * 1024
			const total = 128 * 1024
			const upload = net.createConnection({ port, host: '127.0.0.1' })
			upload.on('error', () => undefined)
			const received = new ServerObservation('')
			upload.on('data', (chunk: Buffer) => {
				received.value += chunk.toString('utf8')
			})
			try {
				await once(upload, 'connect')
				upload.write(`POST /upload HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${total}\r\n\r\n`)
				upload.write(Buffer.alloc(first))
				await waitForCondition('the 413 before stop()', () => received.value.includes('too large'))
				const stopping = server.stop()
				await waitForCondition('the clean drain', () => drained.count === 1)
				expect(drained.calls).toEqual([[0, 0]])
				const started = performance.now()
				// The body's tail and the next request share one segment, so the parser reaches the request
				// while the 413 exchange is still open on the connection.
				upload.write(
					Buffer.concat([
						Buffer.alloc(total - first),
						Buffer.from('GET /ping HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n'),
					]),
				)
				await waitForSocketClose(upload, { budget: 1_000 })
				await stopping
				expect(performance.now() - started).toBeLessThan(1_000)
				expect(received.value).not.toContain('pong')
				expect(requests.calls).toEqual([['POST', '/upload']])
				expect(server.status).toBe('stopped')
			} finally {
				upload.destroy()
			}
		})

		it('refuses an upgrade pipelined behind a 413 body that ends after the clean close', async () => {
			const drained = createRecorder<readonly [number, number]>()
			const upgrades = createRecorder<readonly [IncomingMessage, boolean]>()
			const server = trackServer(
				running,
				createServer({
					dispatcher: createUploadDispatcher(),
					state: () => undefined,
					drain: 10_000,
					on: { drain: drained.handler, upgrade: upgrades.handler },
				}),
			)
			const claimed = claimUpgrades(server)
			const port = await server.start()
			const first = 64 * 1024
			const total = 128 * 1024
			const upload = net.createConnection({ port, host: '127.0.0.1' })
			upload.on('error', () => undefined)
			const received = new ServerObservation('')
			upload.on('data', (chunk: Buffer) => {
				received.value += chunk.toString('utf8')
			})
			try {
				await once(upload, 'connect')
				upload.write(`POST /upload HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${total}\r\n\r\n`)
				upload.write(Buffer.alloc(first))
				await waitForCondition('the 413 before stop()', () => received.value.includes('too large'))
				const stopping = server.stop()
				await waitForCondition('the clean drain', () => drained.count === 1)
				expect(drained.calls).toEqual([[0, 0]])
				const started = performance.now()
				upload.write(
					Buffer.concat([
						Buffer.alloc(total - first),
						Buffer.from(
							'GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
						),
					]),
				)
				await waitForSocketClose(upload, { budget: 1_000 })
				await stopping
				expect(performance.now() - started).toBeLessThan(1_000)
				expect(claimed).toHaveLength(0)
				expect(upgrades.count).toBe(0)
				expect(received.value).not.toContain('101 Switching Protocols')
				expect(server.status).toBe('stopped')
			} finally {
				upload.destroy()
			}
		})
	})

	describe('graceful drain with an upgraded socket', () => {
		it('drains a held socket to the deadline and cuts it, where the same stop with none is immediate', async () => {
			// CONTROL — identical configuration, nothing upgraded. Without it a
			// passing subject proves only that stop() returns eventually, not that
			// the held socket is what it waited on.
			const control = trackServer(
				running,
				createServer({ dispatcher: createPingDispatcher(), state: () => undefined, drain: 300 }),
			)
			await control.start()
			const idle = performance.now()
			await control.stop()
			const idleMs = performance.now() - idle
			expect(control.status).toBe('stopped')

			// SUBJECT — one claimed socket held open, the way a WebSocket peer holds it.
			const server = trackServer(
				running,
				createServer({ dispatcher: createPingDispatcher(), state: () => undefined, drain: 300 }),
			)
			const claimed = claimUpgrades(server)
			const port = await server.start()
			const held = await holdUpgrade(port, '/ws')
			const started = performance.now()
			await server.stop()
			const heldMs = performance.now() - started

			expect(server.status).toBe('stopped')
			expect(claimed).toHaveLength(1)
			expect(claimed[0]?.destroyed).toBe(true)
			// The peer really lost the connection — the cut reached the wire, not
			// only the server's own bookkeeping.
			await held.closed
			expect(held.done).toBe(true)
			// Stated as the relationship rather than one run's numbers: the held
			// socket cost a drain the idle control never paid, and that wait was
			// the configured budget rather than an accident.
			expect(heldMs).toBeGreaterThan(idleMs)
			expect(heldMs).toBeGreaterThanOrEqual(250)
		})

		it('settles the moment the claimant closes its socket, well inside the deadline', async () => {
			const server = trackServer(
				running,
				createServer({ dispatcher: createPingDispatcher(), state: () => undefined, drain: 10_000 }),
			)
			const claimed = claimUpgrades(server)
			// What the stop event is for: the claimant owns the protocol, so it
			// performs the clean close the server cannot speak.
			server.emitter.on('stop', () => {
				for (const socket of claimed) socket.end()
			})
			const port = await server.start()
			const held = await holdUpgrade(port, '/ws')
			const started = performance.now()
			await server.stop()
			const ms = performance.now() - started

			expect(server.status).toBe('stopped')
			// Far below the 10s budget, so the drain woke on the close event rather
			// than running the deadline out — a drain, not a timer.
			expect(ms).toBeLessThan(1_000)
			await held.closed
			held.release()
		})

		it('reports the cut on drain, and a clean drain as zero', async () => {
			const cut = createRecorder<readonly [number, number]>()
			const server = trackServer(
				running,
				createServer({
					dispatcher: createPingDispatcher(),
					state: () => undefined,
					drain: 100,
					on: { drain: cut.handler },
				}),
			)
			claimUpgrades(server)
			const port = await server.start()
			const held = await holdUpgrade(port, '/ws')
			await server.stop()
			// No request was pending; one upgraded socket was still attached, so the
			// close that followed was forced — the caller can tell.
			expect(cut.calls[0]).toEqual([0, 1])
			await held.closed

			const clean = createRecorder<readonly [number, number]>()
			const quiet = trackServer(
				running,
				createServer({
					dispatcher: createPingDispatcher(),
					state: () => undefined,
					drain: 100,
					on: { drain: clean.handler },
				}),
			)
			await quiet.start()
			await quiet.stop()
			expect(clean.calls[0]).toEqual([0, 0])
		})

		it('cuts a held socket immediately at the drain: 0 boundary', async () => {
			// The guide's escape hatch for a caller who wants no window at all — a
			// zero deadline must fire rather than park forever on a socket.
			const server = trackServer(
				running,
				createServer({ dispatcher: createPingDispatcher(), state: () => undefined, drain: 0 }),
			)
			const claimed = claimUpgrades(server)
			const port = await server.start()
			const held = await holdUpgrade(port, '/ws')
			await server.stop()
			expect(server.status).toBe('stopped')
			expect(claimed[0]?.destroyed).toBe(true)
			await held.closed
		})

		it('cuts a held socket on destroy instead of waiting on it', async () => {
			const server = trackServer(
				running,
				createServer({ dispatcher: createPingDispatcher(), state: () => undefined }),
			)
			const claimed = claimUpgrades(server)
			const port = await server.start()
			const held = await holdUpgrade(port, '/ws')
			// node detaches an upgraded socket from the set `closeAllConnections()`
			// walks, so the terminal teardown hangs on it too unless the server
			// destroys what it tracked.
			await server.destroy()
			expect(server.status).toBe('stopped')
			expect(claimed[0]?.destroyed).toBe(true)
			await held.closed
		})
	})

	describe('boundary mapping', () => {
		it('maps a thrown HTTPError to its status + message', async () => {
			const dispatcher = createDispatcher<undefined>()
			dispatcher.add({
				method: 'GET',
				path: '/boom',
				handler: () => {
					throw new HTTPError(404, 'not here')
				},
			})
			const server = trackServer(running, createServer({ dispatcher, state: () => undefined }))
			const port = await server.start()
			const response = await fetch(`http://127.0.0.1:${port}/boom`)
			expect(response.status).toBe(404)
			expect(await response.text()).toBe('not here')
		})

		it('silences error event and report calls for a thrown HTTPError', async () => {
			const errors = createRecorder<readonly [unknown]>()
			const reports = createRecorder<readonly [unknown]>()
			const dispatcher = createDispatcher<undefined>()
			dispatcher.add({
				method: 'GET',
				path: '/boom',
				handler: () => {
					throw new HTTPError(404, 'not found')
				},
			})
			const server = trackServer(
				running,
				createServer({
					dispatcher,
					state: () => undefined,
					report: reports.handler,
				}),
			)
			server.emitter.on('error', errors.handler)
			const port = await server.start()
			const response = await fetch(`http://127.0.0.1:${port}/boom`)
			expect(response.status).toBe(404)
			expect(await response.text()).toBe('not found')
			expect(errors.count).toBe(0)
			expect(reports.count).toBe(0)
		})

		it('maps any other throw to a 500 with a hidden message by default', async () => {
			const dispatcher = createDispatcher<undefined>()
			dispatcher.add({
				method: 'GET',
				path: '/boom',
				handler: () => {
					throw new Error('secret internals')
				},
			})
			const server = trackServer(running, createServer({ dispatcher, state: () => undefined }))
			const port = await server.start()
			const response = await fetch(`http://127.0.0.1:${port}/boom`)
			expect(response.status).toBe(500)
			expect(await response.text()).not.toContain('secret internals')
		})

		it('exposes the real message when expose is true', async () => {
			const dispatcher = createDispatcher<undefined>()
			dispatcher.add({
				method: 'GET',
				path: '/boom',
				handler: () => {
					throw new Error('visible internals')
				},
			})
			const server = trackServer(
				running,
				createServer({ dispatcher, state: () => undefined, expose: true }),
			)
			const port = await server.start()
			const response = await fetch(`http://127.0.0.1:${port}/boom`)
			expect(response.status).toBe(500)
			expect(await response.text()).toContain('visible internals')
		})

		it('invokes report and swallows its own throw', async () => {
			const reports = createRecorder<readonly [unknown]>()
			const dispatcher = createDispatcher<undefined>()
			dispatcher.add({
				method: 'GET',
				path: '/boom',
				handler: () => {
					throw new Error('reported')
				},
			})
			const server = trackServer(
				running,
				createServer({
					dispatcher,
					state: () => undefined,
					report: (error) => {
						reports.handler(error)
						throw new Error('reporting sink itself throws')
					},
				}),
			)
			const port = await server.start()
			const response = await fetch(`http://127.0.0.1:${port}/boom`)
			expect(response.status).toBe(500)
			expect(reports.count).toBe(1)
		})
	})

	describe('lifecycle and emit safety', () => {
		it('fires start / request / stop / drain through the emitter', async () => {
			const starts = createRecorder<readonly [number]>()
			const requests = createRecorder<readonly [string, string]>()
			const stops = createRecorder<readonly []>()
			const drains = createRecorder<readonly [number, number]>()
			const server = trackServer(
				running,
				createServer({
					dispatcher: createPingDispatcher(),
					state: () => undefined,
					on: {
						start: starts.handler,
						request: requests.handler,
						stop: stops.handler,
						drain: drains.handler,
					},
				}),
			)
			const port = await server.start()
			await fetch(`http://127.0.0.1:${port}/ping`)
			await server.stop()
			expect(starts.calls[0]?.[0]).toBe(port)
			expect(requests.calls).toContainEqual(['GET', '/ping'])
			expect(stops.count).toBe(1)
			expect(drains.count).toBe(1)
			expect(drains.calls[0]).toEqual([0, 0])
		})

		it('contains a throwing observer and routes it to the error option', async () => {
			const errors = createRecorder<readonly [unknown, string]>()
			const server = trackServer(
				running,
				createServer({
					dispatcher: createPingDispatcher(),
					state: () => undefined,
					error: errors.handler,
				}),
			)
			server.emitter.on('request', () => {
				throw new Error('bad observer')
			})
			const port = await server.start()
			const response = await fetch(`http://127.0.0.1:${port}/ping`)
			expect(await response.text()).toBe('pong')
			expect(errors.count).toBeGreaterThanOrEqual(1)
			expect(errors.calls[0]?.[1]).toBe('request')
		})
	})

	describe('response event', () => {
		it('fires exactly once per request with method/pathname/status and a non-negative ms, on success', async () => {
			const responses = createRecorder<
				readonly [
					{
						readonly method: string
						readonly pathname: string
						readonly status: number
						readonly ms: number
					},
				]
			>()
			const server = trackServer(
				running,
				createServer({ dispatcher: createPingDispatcher(), state: () => undefined }),
			)
			server.emitter.on('response', responses.handler)
			const port = await server.start()
			const response = await fetch(`http://127.0.0.1:${port}/ping`)
			expect(response.status).toBe(200)
			expect(responses.count).toBe(1)
			const event = responses.calls[0]?.[0]
			expect(event?.method).toBe('GET')
			expect(event?.pathname).toBe('/ping')
			expect(event?.status).toBe(200)
			expect(event?.ms).toBeGreaterThanOrEqual(0)
		})

		it('fires exactly once per request on the error/boundary path too, with the mapped status', async () => {
			const responses = createRecorder<
				readonly [
					{
						readonly method: string
						readonly pathname: string
						readonly status: number
						readonly ms: number
					},
				]
			>()
			const dispatcher = createDispatcher<undefined>()
			dispatcher.add({
				method: 'GET',
				path: '/boom',
				handler: () => {
					throw new Error('boundary boom')
				},
			})
			const server = trackServer(running, createServer({ dispatcher, state: () => undefined }))
			server.emitter.on('response', responses.handler)
			const port = await server.start()
			const response = await fetch(`http://127.0.0.1:${port}/boom`)
			expect(response.status).toBe(500)
			expect(responses.count).toBe(1)
			const event = responses.calls[0]?.[0]
			expect(event?.method).toBe('GET')
			expect(event?.pathname).toBe('/boom')
			expect(event?.status).toBe(500)
			expect(event?.ms).toBeGreaterThanOrEqual(0)
		})
	})

	describe('error and report request context', () => {
		it('carries { method, url } to both the error event and the report sink on a non-HTTPError throw', async () => {
			const errors =
				createRecorder<
					readonly [unknown, { readonly method: string; readonly url: URL } | undefined]
				>()
			const reports =
				createRecorder<
					readonly [unknown, { readonly method: string; readonly url: URL } | undefined]
				>()
			const dispatcher = createDispatcher<undefined>()
			dispatcher.add({
				method: 'GET',
				path: '/boom',
				handler: () => {
					throw new Error('context boom')
				},
			})
			const server = trackServer(
				running,
				createServer({ dispatcher, state: () => undefined, report: reports.handler }),
			)
			server.emitter.on('error', errors.handler)
			const port = await server.start()
			const response = await fetch(`http://127.0.0.1:${port}/boom`)
			expect(response.status).toBe(500)
			expect(errors.count).toBe(1)
			expect(reports.count).toBe(1)
			const errorRequest = errors.calls[0]?.[1]
			expect(errorRequest?.method).toBe('GET')
			expect(errorRequest?.url).toBeInstanceOf(URL)
			expect(errorRequest?.url.pathname).toBe('/boom')
			const reportRequest = reports.calls[0]?.[1]
			expect(reportRequest?.method).toBe('GET')
			expect(reportRequest?.url).toBeInstanceOf(URL)
			expect(reportRequest?.url.pathname).toBe('/boom')
		})
	})

	describe('upgrade seam', () => {
		it('fans a raw upgrade out to a handler that claims the socket', async () => {
			const upgrades = createRecorder<readonly [IncomingMessage, boolean]>()
			const seen = new ServerObservation<ServerUpgrade | undefined>(undefined)
			const server = trackServer(
				running,
				createServer({ dispatcher: createPingDispatcher(), state: () => undefined }),
			)
			server.emitter.on('upgrade', upgrades.handler)
			server.upgrade((request, socket, head) => {
				seen.value = { request, socket, head }
				socket.write(
					'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
				)
				socket.end()
				return true
			})
			const port = await server.start()
			const outcome = await upgradeRequest(`http://127.0.0.1:${port}`, '/ws', {
				'Sec-WebSocket-Key': 'abc123',
			})
			expect(outcome.claimed).toBe(true)
			expect(outcome.status).toBe(101)
			expect(seen.value?.request.url).toBe('/ws')
			expect(Buffer.isBuffer(seen.value?.head)).toBe(true)
			expect(upgrades.count).toBe(1)
			expect(upgrades.calls[0]?.[1]).toBe(true)
		})

		it('destroys the socket and fires upgrade(handled: false) with no handlers', async () => {
			const upgrades = createRecorder<readonly [IncomingMessage, boolean]>()
			const server = trackServer(
				running,
				createServer({ dispatcher: createPingDispatcher(), state: () => undefined }),
			)
			server.emitter.on('upgrade', upgrades.handler)
			const port = await server.start()
			const outcome = await upgradeRequest(`http://127.0.0.1:${port}`)
			expect(outcome.claimed).toBe(false)
			expect(upgrades.count).toBe(1)
			expect(upgrades.calls[0]?.[1]).toBe(false)
		})

		it('skips a declining handler so a later handler claims', async () => {
			const order: string[] = []
			const server = trackServer(
				running,
				createServer({ dispatcher: createPingDispatcher(), state: () => undefined }),
			)
			server.upgrade(() => {
				order.push('decline')
				return false
			})
			server.upgrade((_request, socket) => {
				order.push('claim')
				socket.write(
					'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
				)
				socket.end()
				return true
			})
			const port = await server.start()
			const outcome = await upgradeRequest(`http://127.0.0.1:${port}`, '/ws')
			expect(outcome.claimed).toBe(true)
			expect(order).toEqual(['decline', 'claim'])
		})

		it('lets the first claimer win so a later handler never runs', async () => {
			const order: string[] = []
			const server = trackServer(
				running,
				createServer({ dispatcher: createPingDispatcher(), state: () => undefined }),
			)
			server.upgrade((_request, socket) => {
				order.push('first')
				socket.write(
					'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
				)
				socket.end()
				return true
			})
			server.upgrade(() => {
				order.push('second')
				return true
			})
			const port = await server.start()
			const outcome = await upgradeRequest(`http://127.0.0.1:${port}`, '/ws')
			expect(outcome.claimed).toBe(true)
			expect(order).toEqual(['first'])
		})

		it('treats a throwing handler as declined so the next one still claims and the server survives', async () => {
			const order: string[] = []
			const errors = createRecorder<readonly [unknown]>()
			const server = trackServer(
				running,
				createServer({ dispatcher: createPingDispatcher(), state: () => undefined }),
			)
			server.emitter.on('error', errors.handler)
			server.upgrade(() => {
				order.push('throw')
				throw new Error('upgrade boom')
			})
			server.upgrade((_request, socket) => {
				order.push('claim')
				socket.write(
					'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
				)
				socket.end()
				return true
			})
			const port = await server.start()
			const outcome = await upgradeRequest(`http://127.0.0.1:${port}`, '/ws')
			expect(outcome.claimed).toBe(true)
			expect(order).toEqual(['throw', 'claim'])
			expect(errors.count).toBe(1)
			expect(errors.calls[0]?.[0]).toBeInstanceOf(Error)
			const response = await fetch(`http://127.0.0.1:${port}/ping`)
			expect(await response.text()).toBe('pong')
		})

		it('destroys the socket when a sole handler declines cleanly', async () => {
			const upgrades = createRecorder<readonly [IncomingMessage, boolean]>()
			const server = trackServer(
				running,
				createServer({ dispatcher: createPingDispatcher(), state: () => undefined }),
			)
			server.emitter.on('upgrade', upgrades.handler)
			server.upgrade(() => false)
			const port = await server.start()
			const outcome = await upgradeRequest(`http://127.0.0.1:${port}`, '/nope')
			expect(outcome.claimed).toBe(false)
			expect(upgrades.count).toBe(1)
			expect(upgrades.calls[0]?.[1]).toBe(false)
		})

		it('destroys the socket and fires upgrade handled: false when a sole throwing handler declines', async () => {
			const upgrades = createRecorder<readonly [IncomingMessage, boolean]>()
			const errors = createRecorder<readonly [unknown]>()
			const server = trackServer(
				running,
				createServer({ dispatcher: createPingDispatcher(), state: () => undefined }),
			)
			server.emitter.on('upgrade', upgrades.handler)
			server.emitter.on('error', errors.handler)
			server.upgrade(() => {
				throw new Error('sole boom')
			})
			const port = await server.start()
			const outcome = await upgradeRequest(`http://127.0.0.1:${port}`, '/nope')
			expect(outcome.claimed).toBe(false)
			expect(errors.count).toBe(1)
			expect(upgrades.count).toBe(1)
			expect(upgrades.calls[0]?.[1]).toBe(false)
		})
	})

	// Saturating a real kernel TCP send buffer takes seconds; the explicit timeouts below
	// cover that physical fill time, not slowness in the code under test.
	describe('stream backpressure', () => {
		it('parks a cooperative producer on a real slow TCP consumer and resumes after drain', async () => {
			const parked = Promise.withResolvers<{ readonly bytes: number; readonly writes: number }>()
			const resumed = Promise.withResolvers<void>()
			const finished = Promise.withResolvers<void>()
			const active = new ServerObservation<Promise<void> | undefined>(undefined)
			const sustained = new ServerObservation<Promise<void> | undefined>(undefined)
			const dispatcher = createDispatcher<undefined>()
			dispatcher.add({
				method: 'GET',
				path: '/events',
				handler: () => {
					const stream = createStream()
					void waitForDelay(10).then(async () => {
						const payload = 'x'.repeat(65_536)
						const flowing = new ServerObservation(false)
						try {
							for (const index of Array.from({ length: 1_024 }).keys()) {
								const ready = stream.write({ data: payload })
								const writes = index + 1
								const bytes = writes * (payload.length + 8)
								if (ready) {
									flowing.value = true
									continue
								}
								const draining = stream.drain()
								active.value = draining
								if (flowing.value) {
									void waitForDelay(50).then(() => {
										if (active.value !== draining) return
										sustained.value = draining
										parked.resolve({ bytes, writes })
									})
								}
								await draining
								flowing.value = true
								if (active.value === draining) active.value = undefined
								if (sustained.value === draining) {
									resumed.resolve()
									break
								}
							}
						} finally {
							stream.end()
							finished.resolve()
						}
					})
					return stream.response
				},
			})
			const server = trackServer(running, createServer({ dispatcher, state: () => undefined }))
			const port = await server.start()
			const client = await openPausedResponse(port, '/events')
			try {
				const outcome = await Promise.race([
					parked.promise.then(() => 'parked'),
					finished.promise.then(() => 'finished'),
				])
				expect(outcome).toBe('parked')
				if (outcome !== 'parked') throw new Error('expected stream producer to park')
				const snapshot = await parked.promise
				expect(snapshot.writes).toBeGreaterThan(1)
				expect(snapshot.bytes).toBeLessThan(16_777_216)
				expect(client.bytes).toBe(0)
				client.resume()
				await resumed.promise
				await finished.promise
				await client.closed
				expect(client.bytes).toBeGreaterThan(snapshot.bytes)
			} finally {
				client.destroy()
			}
		}, 30_000)

		it('preserves unconditional enqueue behavior when the producer ignores readiness', async () => {
			const produced = Promise.withResolvers<{
				readonly bytes: number
				readonly unavailable: number
			}>()
			const dispatcher = createDispatcher<undefined>()
			dispatcher.add({
				method: 'GET',
				path: '/events',
				handler: () => {
					const stream = createStream()
					const payload = 'y'.repeat(32_768)
					const unavailable = Array.from({ length: 32 }, () =>
						stream.write({ data: payload }),
					).filter((ready) => !ready).length
					stream.end()
					produced.resolve({ bytes: 32 * (payload.length + 8), unavailable })
					return stream.response
				},
			})
			const server = trackServer(running, createServer({ dispatcher, state: () => undefined }))
			const port = await server.start()
			const client = await openPausedResponse(port, '/events')
			try {
				const snapshot = await produced.promise
				expect(snapshot.unavailable).toBeGreaterThan(0)
				expect(client.bytes).toBe(0)
				client.resume()
				await client.closed
				expect(client.bytes).toBeGreaterThan(snapshot.bytes)
			} finally {
				client.destroy()
			}
		}, 30_000)
	})

	// ── Type-level: ServerOptions / ServerInterface TState flow ──────────────────

	describe('state type flow across options and interface', () => {
		it('threads TState from ServerOptions.state into the dispatcher and middleware', () => {
			interface AppState {
				readonly userId: string
			}
			expectTypeOf<ServerOptions<AppState>['dispatcher']>().toEqualTypeOf<
				DispatcherInterface<AppState>
			>()
			expectTypeOf<ServerOptions<AppState>['state']>().toEqualTypeOf<
				ConnectionStateFunction<AppState>
			>()
			expectTypeOf<ServerInterface<AppState>['dispatcher']>().toEqualTypeOf<
				DispatcherInterface<AppState>
			>()
		})

		it('exposes id, status, port, address, dispatcher, emitter, use, upgrade, start, stop, destroy', () => {
			expectTypeOf<ServerInterface<undefined>>().toHaveProperty('id')
			expectTypeOf<ServerInterface<undefined>>().toHaveProperty('status')
			expectTypeOf<ServerInterface<undefined>>().toHaveProperty('port')
			expectTypeOf<ServerInterface<undefined>>().toHaveProperty('address')
			expectTypeOf<ServerInterface<undefined>['address']>().toEqualTypeOf<AddressInfo | undefined>()
			expectTypeOf<ServerInterface<undefined>>().toHaveProperty('dispatcher')
			expectTypeOf<ServerInterface<undefined>>().toHaveProperty('emitter')
			expectTypeOf<ServerInterface<undefined>['use']>().toBeFunction()
			expectTypeOf<ServerInterface<undefined>['upgrade']>().toBeFunction()
			expectTypeOf<ServerInterface<undefined>['start']>().returns.toEqualTypeOf<Promise<number>>()
			expectTypeOf<ServerInterface<undefined>['start']>().toEqualTypeOf<
				(signal?: AbortSignal) => Promise<number>
			>()
			expectTypeOf<ServerInterface<undefined>['stop']>().returns.toEqualTypeOf<Promise<void>>()
			expectTypeOf<ServerInterface<undefined>['destroy']>().returns.toEqualTypeOf<Promise<void>>()
		})

		it('returns a ServerInterface<TState> matching its options from createServer', () => {
			interface AppState {
				readonly userId: string
			}
			const dispatcher = createDispatcher<AppState>()
			const server = createServer<AppState>({ dispatcher, state: () => ({ userId: 'me' }) })
			expectTypeOf(server).toEqualTypeOf<ServerInterface<AppState>>()
		})
	})

	// ── Capstone: one end-to-end round-trip over a real socket ───────────────────

	describe('capstone', () => {
		interface AppState {
			userId?: string
		}

		it('threads middleware state, response post-processing, and route params over a real fetch round-trip', async () => {
			const dispatcher = createDispatcher<AppState>()
			dispatcher.add({
				method: 'GET',
				path: '/users/:id',
				handler: (_request, context) =>
					Response.json({ id: context.params.id, userId: context.state.userId }),
			})
			const server = trackServer(
				running,
				createServer<AppState>({
					dispatcher,
					state: () => ({}),
					middleware: [
						async (_request, context, next) => {
							context.state.userId = 'capstone-user'
							const response = await next()
							response.headers.set('x-capstone', 'yes')
							return response
						},
					],
				}),
			)
			const port = await server.start()
			const response = await fetch(`http://127.0.0.1:${port}/users/7`)
			expect(response.status).toBe(200)
			expect(response.headers.get('x-capstone')).toBe('yes')
			await expect(response.json()).resolves.toEqual({ id: '7', userId: 'capstone-user' })
		})

		it('surfaces the boundary mapping through the wire for a thrown HTTPError behind middleware', async () => {
			const dispatcher = createDispatcher<AppState>()
			dispatcher.add({
				method: 'GET',
				path: '/users/:id',
				handler: () => {
					throw new HTTPError(404, 'user not found')
				},
			})
			const server = trackServer(
				running,
				createServer<AppState>({
					dispatcher,
					state: () => ({}),
					middleware: [async (_request, _context, next) => next()],
				}),
			)
			const port = await server.start()
			const response = await fetch(`http://127.0.0.1:${port}/users/missing`)
			expect(response.status).toBe(404)
			expect(await response.text()).toBe('user not found')
		})

		it('streams an SSE route through createStream incrementally to fetch', async () => {
			const dispatcher = createDispatcher<AppState>()
			dispatcher.add({
				method: 'GET',
				path: '/events',
				handler: () => {
					const stream = createStream()
					stream.write({ event: 'greeting', data: 'hello' })
					void waitForDelay(30).then(() => {
						stream.write({ event: 'greeting', data: 'world' })
						stream.end()
					})
					return stream.response
				},
			})
			const server = trackServer(running, createServer<AppState>({ dispatcher, state: () => ({}) }))
			const port = await server.start()
			const response = await fetch(`http://127.0.0.1:${port}/events`)
			expect(response.headers.get('content-type')).toContain('text/event-stream')
			const reader = requireValue(response.body, 'SSE response carries a body').getReader()
			const decoder = new TextDecoder()
			const reads: string[] = []
			for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
				reads.push(decoder.decode(chunk.value))
			}
			const text = reads.join('')
			expect(reads.length).toBeGreaterThan(1)
			expect(text).toContain('event: greeting\ndata: hello\n\n')
			expect(text).toContain('event: greeting\ndata: world\n\n')
		})
	})

	describe('report containment', () => {
		it.each([
			{
				label: 'returns a rejected promise',
				sink: async (): Promise<void> => {
					throw new Error('the reporting sink rejects')
				},
			},
			{
				label: 'throws',
				sink: (): void => {
					throw new Error('the reporting sink throws')
				},
			},
			{
				label: 'returns a thenable whose then throws',
				sink: (): object => ({
					then: () => {
						throw new Error('the reporting sink then throws')
					},
				}),
			},
			{
				label: 'returns a rejected native promise whose own then throws',
				sink: (): Promise<void> =>
					Object.defineProperty(Promise.reject(new Error('the reporting sink rejects')), 'then', {
						value: () => {
							throw new Error('the own then throws')
						},
					}),
			},
			{
				label: 'returns a native promise whose constructor getter throws',
				sink: (): Promise<void> =>
					Object.defineProperty(Promise.resolve(), 'constructor', {
						get: () => {
							throw new Error('the constructor getter throws')
						},
					}),
			},
		])('contains a report that $label, and still sends the 500', async ({ sink }) => {
			const rejections = createRecorder<readonly [unknown]>()
			process.on('unhandledRejection', rejections.handler)
			try {
				const reports = createRecorder<readonly [unknown, RequestLine | undefined]>()
				const server = trackServer(
					running,
					createServer({
						dispatcher: createBoundaryDispatcher([]),
						state: () => undefined,
						host: '127.0.0.1',
						report: (error, line) => {
							reports.handler(error, line)
							return sink()
						},
					}),
				)
				const port = await server.start()
				const reply = await readBoundaryReply(port, '/boom')
				expect([reply.status, reply.body, reply.complete]).toEqual([500, BOUNDARY_HIDDEN, true])
				expect((await readBoundaryReply(port, '/ping')).body).toBe('pong')
				await waitForDelay(10)
				expect(reports.count).toBe(1)
				expect(rejections.calls).toEqual([])
			} finally {
				process.off('unhandledRejection', rejections.handler)
			}
		})

		it('hands report and the error event the same error and RequestLine, and neither an HTTPError', async () => {
			const reports = createRecorder<readonly [unknown, RequestLine | undefined]>()
			const errors = createRecorder<readonly [unknown, RequestLine | undefined]>()
			const server = trackServer(
				running,
				createServer({
					dispatcher: createBoundaryDispatcher([]),
					state: () => undefined,
					host: '127.0.0.1',
					report: reports.handler,
				}),
			)
			server.emitter.on('error', errors.handler)
			const port = await server.start()
			expect((await readBoundaryReply(port, '/throw/418')).status).toBe(418)
			expect((await readBoundaryReply(port, '/boom?probe=1')).status).toBe(500)
			const [reported] = reports.calls
			expect(reports.count).toBe(1)
			expect(errors.calls).toEqual(reports.calls)
			expect(reported?.[0]).toBeInstanceOf(Error)
			expect(reported?.[1]?.method).toBe('GET')
			expect(reported?.[1]?.url).toBeInstanceOf(URL)
			expect(reported?.[1]?.url.href).toBe(`http://127.0.0.1:${port}/boom?probe=1`)
		})
	})
})
