import type { LoopbackInterface } from '@orkestrel/test/server'
import type { MiddlewareContext } from '@src/server'
import type { ServerRangeScan } from './setupServer.js'
import type { Duplex } from 'node:stream'
import crypto, { createHmac } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import http from 'node:http'
import net from 'node:net'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createRecorder, readProperty, requireValue, waitForCondition } from '@orkestrel/test'
import { createLoopback } from '@orkestrel/test/server'
import { decodeBase64URL } from '@orkestrel/codec'
import { seededRandom } from '@orkestrel/contract'
import { createServer, decompressRequestBody, HTTPError, isHTTPError } from '@src/server'
import { compose } from '../src/server/helpers.js'
import { buildContext } from './setup.js'
import {
	abandonBoundaryBody,
	abandonBoundaryRequest,
	abandonBoundaryUpload,
	arrangeAbortedStartup,
	arrangeListeningGate,
	arrangeServerLifecycle,
	arrangeStreamLifecycle,
	BIG_BODY_BYTES,
	BOUNDARY_HIDDEN,
	BOUNDARY_REFUSED_REQUEST,
	buildBoundaryResponse,
	TLA_CASES,
	TLA_FIXTURES_DIRECTORY,
	buildControlOptions,
	buildMalformedSignatures,
	buildMalformedTokens,
	buildRevokedProxy,
	buildServerBoundaryCases,
	buildServerBoundarySubjects,
	buildServerCycle,
	buildServerLifecycleCases,
	buildServerLifecycleScenarios,
	buildServerLifecycleSubjects,
	buildServerRangePopulation,
	buildServerRangeWalk,
	buildStreamLifecycleCases,
	buildStreamLifecycleScenarios,
	buildStreamLifecycleSubjects,
	buildThrowingHTTPError,
	claimUpgrades,
	compareServerCost,
	compressServerFixture,
	connectServerClient,
	countLiveObjects,
	countRequestConstructions,
	countServerListeners,
	createAbortLayer,
	createAnsweringPeer,
	createArgumentLayer,
	createBodyLayer,
	createBoundaryDispatcher,
	createCountingDispatcher,
	createDeadlineLayer,
	createEchoDispatcher,
	createMatrixControl,
	createMatrixDispatcher,
	createObservedRefusal,
	createPassLayer,
	createPingDispatcher,
	createRawPeer,
	createResponseHeader,
	createResponseLayer,
	createRetryLayer,
	createRoutedControl,
	createRoutedDispatcher,
	createRouterControl,
	createSeamDispatcher,
	createSeenLayer,
	createServerLifecycleContext,
	createStreamLifecycleContext,
	createTraceLayer,
	createUpgradePeer,
	createUploadDispatcher,
	decodeServerChunks,
	describeSeamReason,
	driveSeamRequests,
	driveServerDrip,
	driveServerIdle,
	filterServerHeaders,
	frameServerBody,
	frameServerInput,
	holdUpgrade,
	inferBoundaryReply,
	isServerDigits,
	listServerStrings,
	loadServerErrors,
	measureServerGrowth,
	openPausedResponse,
	parseResponses,
	pickServer,
	probeConnectionDrop,
	probeLoopback,
	probeSocketSends,
	raceServerNext,
	rawRequest,
	readBoundaryRaw,
	readBoundaryReplies,
	readBoundaryReply,
	readStreamLifecycleState,
	recognizeServerRange,
	recordSignerCrypto,
	refuseServerRequest,
	repeatServerNext,
	sendSeamRequest,
	SERVER_FRAMING_INPUTS,
	ServerExchanges,
	ServerObservation,
	ServerRawClient,
	ServerUserState,
	SignerOutage,
	stashServerUser,
	stepServerLifecycle,
	stepServerRange,
	stepStreamLifecycle,
	subtractServerListeners,
	timeServerBatch,
	trackLoopback,
	trackServer,
	upgradeRequest,
	WORKSPACE_ROOT,
} from './setupServer.js'

// `tests/setupServer.ts` is the Node-only test infrastructure the `src:server` suites drive their
// real sockets through. Each case here puts one exported contract against a real peer bound to
// `127.0.0.1` on an ephemeral port, and reads the outcome from the peer's own observation rather
// than from the helper that produced it, so a helper that reported an outcome it never achieved
// fails. The production server face is proven by `tests/src/server/Server.test.ts`; nothing here
// asserts it.

/** The raw request text `fetch` refuses to send: the malformed `Host` field a suite probes with. */
const MALFORMED_REQUEST = 'GET / HTTP/1.1\r\nHost: foo bar\r\n\r\n'
/** The raw answer the fixture peer writes back to a complete request. */
const RAW_ANSWER = 'HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'
/** An address block reserved for documentation, so no host has it assigned to an interface. */
const UNBINDABLE_HOST = '192.0.2.1'

const bound: LoopbackInterface[] = []
const opened: Array<{ destroy(): void }> = []
const running: Array<{ stop(): Promise<void> }> = []

describe('setupServer', () => {
	afterEach(async () => {
		for (const socket of opened.splice(0)) socket.destroy()
		await Promise.all(bound.splice(0).map((loopback) => loopback.destroy()))
		await Promise.all(running.splice(0).map((server) => server.stop().catch(() => undefined)))
	})

	describe('workspace root', () => {
		it('anchors the workspace root at this package manifest', () => {
			const manifest: unknown = JSON.parse(
				readFileSync(join(WORKSPACE_ROOT, 'package.json'), 'utf8'),
			)
			expect(readProperty<string>(manifest, 'name')).toBe('@orkestrel/server')
		})
	})

	describe('raw requests', () => {
		it('puts bytes fetch refuses on the wire and returns the peer answer', async () => {
			const requests = createRecorder<[string]>()
			const loopback = trackLoopback(
				bound,
				await createLoopback(createRawPeer(opened, requests, RAW_ANSWER)),
			)
			const answer = await rawRequest(loopback.port, MALFORMED_REQUEST)
			expect(requests.calls).toEqual([[MALFORMED_REQUEST]])
			expect(answer).toBe(RAW_ANSWER)
		})
	})

	describe('paused responses', () => {
		it('parks the answer bytes until the reader resumes', async () => {
			const paths = createRecorder<[string | undefined]>()
			const loopback = trackLoopback(bound, await createLoopback(createAnsweringPeer(paths)))
			const paused = await openPausedResponse(loopback.port, '/events')
			await waitForCondition('the peer answered the paused request', () => paths.count === 1)
			expect(paths.calls).toEqual([['/events']])
			expect(paused.bytes).toBe(0)
			paused.resume()
			await paused.closed
			expect(paused.bytes).toBeGreaterThan(0)
		})

		it('tears down a paused response that was never resumed', async () => {
			const paths = createRecorder<[string | undefined]>()
			const loopback = trackLoopback(bound, await createLoopback(createAnsweringPeer(paths)))
			const paused = await openPausedResponse(loopback.port)
			await waitForCondition('the peer answered the paused request', () => paths.count === 1)
			paused.destroy()
			await paused.closed
			expect(paused.bytes).toBe(0)
		})
	})

	describe('connection drops', () => {
		it('reports a drop when the peer cuts the connection inside the window', async () => {
			const peer = net.createServer((socket) => socket.destroy())
			const loopback = trackLoopback(bound, await createLoopback(peer))
			expect(await probeConnectionDrop(loopback.port, 500)).toBe(true)
		})

		it('reports no drop when the peer holds the connection through the window', async () => {
			const peer = net.createServer((socket) => {
				opened.push(socket)
			})
			const loopback = trackLoopback(bound, await createLoopback(peer))
			expect(await probeConnectionDrop(loopback.port, 150)).toBe(false)
		})
	})

	describe('loopback families', () => {
		it('agrees with a real bind on the family this host accepts', async () => {
			const loopback = trackLoopback(bound, await createLoopback(net.createServer()))
			expect(loopback.url).toBe(`http://127.0.0.1:${loopback.port}`)
			expect(await probeLoopback('127.0.0.1')).toBe(true)
		})

		it('refuses an address this host cannot bind', async () => {
			expect(await probeLoopback(UNBINDABLE_HOST)).toBe(false)
		})
	})

	describe('held upgrades', () => {
		it('completes the handshake and holds the socket until the peer cuts it', async () => {
			const handshakes = createRecorder<[string | undefined, unknown]>()
			const claimed: Duplex[] = []
			const loopback = trackLoopback(
				bound,
				await createLoopback(createUpgradePeer(opened, handshakes, claimed)),
			)
			const held = await holdUpgrade(loopback.port, '/ws')
			expect(handshakes.calls).toEqual([['/ws', 'aGVsZA==']])
			expect(held.done).toBe(false)
			requireValue(claimed.at(0), 'the peer claimed the upgrade').destroy()
			await held.closed
			await waitForCondition('the client socket is gone', () => held.done)
		})

		it('closes the client end on release, which the peer observes', async () => {
			const handshakes = createRecorder<[string | undefined, unknown]>()
			const claimed: Duplex[] = []
			const loopback = trackLoopback(
				bound,
				await createLoopback(createUpgradePeer(opened, handshakes, claimed)),
			)
			const held = await holdUpgrade(loopback.port)
			const departures = createRecorder<[]>()
			requireValue(claimed.at(0), 'the peer claimed the upgrade').once('end', departures.handler)
			held.release()
			await held.closed
			expect(held.done).toBe(true)
			await waitForCondition('the peer read the end of the client stream', () => {
				return departures.count === 1
			})
		})
	})

	describe('upgrade outcomes', () => {
		it('reports a claim with the handshake status and merges the extra headers', async () => {
			const handshakes = createRecorder<[string | undefined, unknown]>()
			const loopback = trackLoopback(
				bound,
				await createLoopback(createUpgradePeer(opened, handshakes, [])),
			)
			const outcome = await upgradeRequest(loopback.url, '/ws', { 'Sec-WebSocket-Key': 'cHJvb2Y=' })
			expect(outcome).toEqual({ claimed: true, status: 101 })
			expect(handshakes.calls).toEqual([['/ws', 'cHJvb2Y=']])
		})

		it('reports no claim with the status when the peer answers as plain HTTP', async () => {
			const server = http.createServer()
			server.on('upgrade', (_request, socket) => {
				opened.push(socket)
				socket.end(
					'HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
				)
			})
			const loopback = trackLoopback(bound, await createLoopback(server))
			expect(await upgradeRequest(loopback.url, '/ws')).toEqual({ claimed: false, status: 426 })
		})

		it('reports no claim without a status when the peer destroys the socket', async () => {
			const server = http.createServer()
			server.on('upgrade', (_request, socket) => socket.destroy())
			const loopback = trackLoopback(bound, await createLoopback(server))
			expect(await upgradeRequest(loopback.url, '/ws')).toEqual({ claimed: false, status: 0 })
		})
	})

	describe('parseResponses', () => {
		it('frames a HEAD response and a 204 at the blank line whatever their framing headers say', () => {
			const bytes = Buffer.from(
				'HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nHTTP/1.1 204 No Content\r\nContent-Length: 3\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok',
			)
			expect(parseResponses(bytes, false, ['HEAD', 'DELETE', 'GET'])).toEqual([
				{ status: 200, headers: { 'content-length': '5' }, body: '', complete: true },
				{ status: 204, headers: { 'content-length': '3' }, body: '', complete: true },
				{ status: 200, headers: { 'content-length': '2' }, body: 'ok', complete: true },
			])
		})

		it('frames an interim 100 as answering the same request as the response after it', () => {
			const bytes = Buffer.from(
				'HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nokHTTP/1.1 200 OK\r\n\r\n',
			)
			expect(
				parseResponses(bytes, false, ['POST', 'HEAD']).map((response) => [
					response.status,
					response.body,
					response.complete,
				]),
			).toEqual([
				[100, '', true],
				[200, 'ok', true],
				[200, '', true],
			])
		})

		it('decodes a chunked body through its trailer section, and holds an unfinished one incomplete', () => {
			const whole = Buffer.from(
				'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n2\r\nde\r\n0\r\nX-Sum: 5\r\n\r\n',
			)
			const cut = Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n')
			expect(
				parseResponses(whole, false, []).map((response) => [response.body, response.complete]),
			).toEqual([['abcde', true]])
			expect(
				parseResponses(cut, false, []).map((response) => [response.body, response.complete]),
			).toEqual([['abc', false]])
		})

		it('completes a close-delimited body only after the connection closed', () => {
			const bytes = Buffer.from('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\nrest')
			expect(parseResponses(bytes, false, []).map((response) => response.complete)).toEqual([false])
			expect(
				parseResponses(bytes, true, []).map((response) => [response.body, response.complete]),
			).toEqual([['rest', true]])
		})

		it('frames nothing from bytes that hold no complete header block', () => {
			expect(parseResponses(Buffer.from('HTTP/1.1 200 OK\r\nContent-Le'), false, [])).toEqual([])
		})
	})

	describe('raw client', () => {
		it('reads the framing class and the close of what a real peer answered', async () => {
			const loopback = trackLoopback(
				bound,
				await createLoopback(http.createServer((_request, response) => response.end('ok'))),
			)
			const client = await connectServerClient(loopback.port, ['GET'])
			try {
				client.write('GET / HTTP/1.1\r\nHost: x\r\nX-Folded: a\r\n b\r\n\r\n')
				expect(await client.classify(1, 'the folded request')).toEqual({
					statuses: [400],
					closed: true,
				})
			} finally {
				client.destroy()
			}
		})

		it('resets the connection so the peer socket reads ECONNRESET', async () => {
			const failures = createRecorder<readonly [unknown]>()
			const requests = createRecorder<readonly []>()
			const loopback = trackLoopback(
				bound,
				await createLoopback(
					http.createServer((request) => {
						request.socket.on('error', failures.handler)
						requests.handler()
					}),
				),
			)
			const client = await connectServerClient(loopback.port, ['GET'])
			client.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n')
			await waitForCondition('the peer reads the request', () => requests.count > 0)
			client.reset()
			await client.ended
			await waitForCondition('the peer reads the reset', () => failures.count > 0)
			expect(failures.calls[0]?.[0]).toMatchObject({ code: 'ECONNRESET' })
		})

		it('reports the error code a bare socket reads from the same peer reset as its fault', async () => {
			const peer = net.createServer((socket) => socket.resetAndDestroy())
			const loopback = trackLoopback(bound, await createLoopback(peer))
			const codes = createRecorder<readonly [unknown]>()
			const bare = net.createConnection({ port: loopback.port, host: '127.0.0.1' })
			opened.push(bare)
			bare.on('error', (error) => codes.handler(readProperty<unknown>(error, 'code')))
			const client = await connectServerClient(loopback.port)
			opened.push(client)
			await client.ended
			await waitForCondition('the bare socket closes', () => bare.closed)
			expect(codes.calls).toEqual([[expect.any(String)]])
			expect(client.fault).toBe(codes.calls[0]?.[0])
		})

		it('reports no fault when the peer closes with a FIN', async () => {
			const peer = net.createServer((socket) => socket.end())
			const loopback = trackLoopback(bound, await createLoopback(peer))
			const client = await connectServerClient(loopback.port)
			opened.push(client)
			await client.ended
			expect(client.closed).toBe(true)
			expect(client.fault).toBeUndefined()
		})
	})

	describe('probeSocketSends', () => {
		it('counts every send a paused peer absorbs up to the limit', async () => {
			expect(await probeSocketSends(1, 3)).toBe(3)
		})

		it('stops at the first send a paused peer leaves held, which the peer drains after it resumes', async () => {
			const limit = 8
			const sends = await probeSocketSends(BIG_BODY_BYTES, limit)
			expect(sends).toBeLessThan(limit)
			const accepted = Promise.withResolvers<net.Socket>()
			const loopback = trackLoopback(
				bound,
				await createLoopback(net.createServer((socket) => accepted.resolve(socket))),
			)
			const client = net.createConnection({ port: loopback.port, host: '127.0.0.1' })
			opened.push(client)
			client.on('error', () => undefined)
			client.pause()
			await once(client, 'connect')
			const socket = await accepted.promise
			opened.push(socket)
			for (const index of Array.from({ length: sends }, (_, position) => position)) {
				socket.write(Buffer.alloc(BIG_BODY_BYTES))
				await waitForCondition(`send ${index} flushes`, () => socket.writableLength === 0)
			}
			socket.write(Buffer.alloc(BIG_BODY_BYTES))
			await expect(
				waitForCondition('the held send flushes', () => socket.writableLength === 0, {
					budget: 600,
				}),
			).rejects.toThrow('the held send flushes')
			client.resume()
			await waitForCondition('the resumed peer drains the held send', () => {
				return socket.writableLength === 0
			})
		})
	})

	describe('subtractServerListeners', () => {
		it('keeps each event either side holds', () => {
			expect(subtractServerListeners({ close: 3, end: 1 }, { close: 1, finish: 1 })).toEqual({
				close: 2,
				end: 1,
				finish: -1,
			})
		})
	})

	describe('signer fixtures', () => {
		const valid = createHmac('sha256', 'fixture-secret').update('fixture').digest('base64url')

		it('builds only signatures that do not decode to the 32 bytes of an HMAC-SHA256', () => {
			const cases = buildMalformedSignatures(valid)
			expect(decodeBase64URL(valid)?.byteLength).toBe(32)
			expect(
				cases.filter(({ signature }) => decodeBase64URL(signature)?.byteLength === 32),
			).toEqual([])
		})

		it('builds malformed tokens over the valid token it was given', () => {
			const cases = buildMalformedTokens(`payload.${valid}`)
			expect(cases.map(({ token }) => token)).toContain(`payloadx.${valid}`)
			expect(cases.map(({ token }) => token)).not.toContain(`payload.${valid}`)
		})

		it('records calls to the wrapped export while the run lasts, and restores the export after', async () => {
			const before = crypto.createHmac
			const { value, calls } = await recordSignerCrypto('createHmac', async () =>
				createHmac('sha256', 'fixture-secret').update('fixture').digest('base64url'),
			)
			createHmac('sha256', 'outside').digest()
			expect([value, calls.map(([algorithm, key]) => [algorithm, key])]).toEqual([
				valid,
				[['sha256', 'fixture-secret']],
			])
			expect(crypto.createHmac).toBe(before)
		})

		it('builds an outage signer whose sign resolves and whose verify rejects with the reason', async () => {
			const outage = new SignerOutage('key service unavailable')
			await expect(outage.sign()).resolves.toBe('signature')
			await expect(outage.verify()).rejects.toThrow('key service unavailable')
		})

		it('restores the export when the run rejects', async () => {
			const before = crypto.createSecretKey
			await expect(
				recordSignerCrypto('createSecretKey', async () => Promise.reject(new Error('run failed'))),
			).rejects.toThrow('run failed')
			expect(crypto.createSecretKey).toBe(before)
		})
	})

	describe('observations and fixtures', () => {
		it('stores and updates values in ServerObservation and ServerUserState', () => {
			const observation = new ServerObservation('initial')
			expect(observation.value).toBe('initial')
			observation.value = 'updated'
			expect(observation.value).toBe('updated')

			const userState = new ServerUserState()
			expect(userState.userId).toBeUndefined()
			userState.userId = 'user-1'
			expect(userState.userId).toBe('user-1')
		})

		it('loads an independent server errors module whose HTTPError shares the cross-copy brand', async () => {
			const loaded = await loadServerErrors()
			expect(loaded.HTTPError).not.toBe(HTTPError)
			const foreign = new loaded.HTTPError(418, 'teapot')
			expect(isHTTPError(foreign)).toBe(true)
		})

		it('compresses fixture text into gzip bytes that decompress back to the source', async () => {
			const compressed = await compressServerFixture('fixture payload')
			const decoded = await decompressRequestBody(compressed, 'gzip', 1024)
			expect(new TextDecoder().decode(decoded)).toBe('fixture payload')
		})

		it('builds a bounded self-referencing cycle that stops after the configured read count', () => {
			const reads = new ServerObservation(0)
			const cycle = buildServerCycle(3, reads)
			const first = readProperty<object>(cycle, 'self')
			const second = readProperty<object>(first, 'self')
			const terminal = readProperty<number>(second, 'self')
			expect(first).toBe(cycle)
			expect(second).toBe(cycle)
			expect(terminal).toBe(0)
			expect(reads.value).toBe(3)
		})
	})

	describe('range and cost helpers', () => {
		it('steps through every phase of the Range grammar scanner', () => {
			const initial: ServerRangeScan = { phase: 'lead', unit: [0, 0], start: 0, elements: [] }
			const scan = ' bytes=0-1, 2-3 '.split('').reduce(stepServerRange, initial)
			expect(scan.phase).toBe('tail')
			expect(scan.unit).toEqual([1, 6])
			expect(scan.elements).toEqual([
				[7, 10],
				[12, 15],
			])
			expect(stepServerRange(initial, '=', 0).phase).toBe('reject')
		})

		it('recognizes ASCII digits and Range headers against resource sizes', () => {
			expect(isServerDigits('0123456789')).toBe(true)
			expect(isServerDigits('')).toBe(false)
			expect(isServerDigits('12a')).toBe(false)
			expect(recognizeServerRange('bytes=10-19', 100)).toEqual({
				satisfiable: true,
				start: 10,
				end: 19,
			})
			expect(recognizeServerRange('bytes=-5', 10)).toEqual({
				satisfiable: true,
				start: 5,
				end: 9,
			})
			expect(recognizeServerRange('bytes=0-1', -1)).toBeUndefined()
		})

		it('enumerates fixed-length strings and builds deterministic range populations', () => {
			expect(listServerStrings(['a', 'b'], 2)).toEqual(['aa', 'ba', 'ab', 'bb'])
			const walk = buildServerRangeWalk()
			expect(walk.length).toBe(52_484)
			const random = seededRandom(123)
			expect(['x', 'y']).toContain(pickServer(random, ['x', 'y']))
			expect(() => pickServer(random, [])).toThrow('pickServer needs a non-empty list')
			expect(buildServerRangePopulation(42, 5)).toEqual(buildServerRangePopulation(42, 5))
		})

		it('times batches, measures growth, and compares call costs with positive finite readings', () => {
			const elapsed = timeServerBatch(() => 1 + 1, 10)
			const growth = measureServerGrowth((size) => () => 'x'.repeat(size).trim(), 200)
			const ratio = compareServerCost(
				() => 'a'.repeat(500).toUpperCase(),
				() => 'a'.repeat(50).toUpperCase(),
			)
			expect(elapsed).toBeGreaterThanOrEqual(0)
			expect(Number.isFinite(growth) && growth > 0).toBe(true)
			expect(Number.isFinite(ratio) && ratio > 0).toBe(true)
		})
	})

	describe('middleware and seam helpers', () => {
		it('executes trace, pass, response-header, refusal, and user-state middleware layers', async () => {
			const order: string[] = []
			const seen: Array<readonly [Request, MiddlewareContext<Record<string, never>>]> = []
			const responses: Response[] = []
			const handle = compose(
				[
					createPassLayer<Record<string, never>>(),
					createTraceLayer(order, 'outer'),
					createResponseHeader('x-header', 'ok'),
					createSeenLayer(seen),
					createResponseLayer(responses, 'x-seen'),
				],
				async () => new Response('done'),
			)
			const response = await handle(new Request('http://localhost/'), buildContext({}))
			expect(order).toEqual(['outer-before', 'outer-after'])
			expect(seen).toHaveLength(1)
			expect(responses).toHaveLength(1)
			expect(response.headers.get('x-header')).toBe('ok')
			expect(response.headers.get('x-seen')).toBe('set')

			const observed = new ServerObservation(false)
			const refused = await createObservedRefusal(observed)(
				new Request('http://localhost/'),
				buildContext({}),
				refuseServerRequest,
			)
			expect(observed.value).toBe(true)
			expect(refused.status).toBe(403)
			expect((await refuseServerRequest()).status).toBe(403)

			const userState = new ServerUserState()
			const userResponse = await stashServerUser(
				new Request('http://localhost/'),
				buildContext(userState),
				async () => new Response('ok'),
			)
			expect(userState.userId).toBe('user-42')
			expect(userResponse.status).toBe(200)
		})

		it('drives deadline, body, abort, argument, retry, repeat, and race middleware layers', async () => {
			const bodyResponse = await createBodyLayer()(
				new Request('http://localhost/', { method: 'POST', body: '{"ok":true}' }),
				{
					...buildContext({}),
					body: async () => ({ ok: true }),
				},
				async () => new Response('ignored'),
			)
			await expect(bodyResponse.json()).resolves.toEqual({ body: { ok: true } })

			const controller = new AbortController()
			const deadline = compose([createDeadlineLayer(10)], async (request) => {
				await once(request.signal, 'abort')
				return new Response('timed-out')
			})
			const timed = await deadline(
				new Request('http://localhost/', { signal: controller.signal }),
				buildContext({}, controller),
			)
			expect(await timed.text()).toBe('timed-out')

			const abortedController = new AbortController()
			const abortResult = await compose(
				[createAbortLayer('/stop', ['first', 'second'])],
				async () => new Response(abortedController.signal.aborted ? 'aborted' : 'open'),
			)(new Request('http://localhost/stop'), {
				...buildContext({}, abortedController),
				url: new URL('http://localhost/stop'),
			})
			expect(await abortResult.text()).toBe('aborted')

			const argRefusal = new ServerObservation<unknown>(undefined)
			await expect(
				compose([createArgumentLayer((req) => req, argRefusal)], async () => new Response('ok'))(
					new Request('http://localhost/'),
					buildContext({}),
				),
			).rejects.toThrow(/next/)
			expect(argRefusal.value).toBeInstanceOf(Error)

			const retryRefusal = new ServerObservation<unknown>(undefined)
			await expect(
				compose([createRetryLayer(retryRefusal)], async () => new Response('ok'))(
					new Request('http://localhost/'),
					buildContext({}),
				),
			).rejects.toThrow(/next/)
			expect(retryRefusal.value).toBeInstanceOf(Error)

			await expect(
				compose([repeatServerNext], async () => new Response('ok'))(
					new Request('http://localhost/'),
					buildContext({}),
				),
			).rejects.toThrow(/next/)

			const raced = await compose([raceServerNext], async () => new Response('ok'))(
				new Request('http://localhost/'),
				buildContext({}),
			)
			expect(await raced.text()).toContain('next')
		})

		it('counts Request constructions, counts live heap objects, and formats abort reasons', async () => {
			const constructions = createRecorder<[]>()
			const restore = countRequestConstructions(constructions)
			const urls: string[] = []
			try {
				urls.push(new Request('http://localhost/probe').url)
			} finally {
				restore()
			}
			urls.push(new Request('http://localhost/after').url)
			expect(urls).toEqual(['http://localhost/probe', 'http://localhost/after'])
			expect(constructions.count).toBe(1)
			expect(await countLiveObjects(ServerObservation)).toBeGreaterThanOrEqual(0)
			expect(describeSeamReason(new Error('boom'))).toBe('boom')
			expect(describeSeamReason('plain')).toBe('plain')
		})
	})

	describe('dispatchers, upgrade tracking, and seam requests', () => {
		it('routes requests through echo, ping, upload, seam, matrix, and routed dispatchers', async () => {
			const echo = createEchoDispatcher()
			const ping = createPingDispatcher()
			const upload = createUploadDispatcher()
			const matrix = createMatrixDispatcher<undefined>()
			const cancels = createRecorder<[unknown]>()
			const routed = createRoutedDispatcher<undefined>(cancels)

			expect(
				await (
					await echo.handle(new Request('http://localhost/ping'), {
						ip: undefined,
						encrypted: false,
					})
				).text(),
			).toBe('pong')
			expect(
				await (await ping.handle(new Request('http://localhost/ping'), undefined)).text(),
			).toBe('pong')
			expect(
				(await upload.handle(new Request('http://localhost/upload', { method: 'POST' }), undefined))
					.status,
			).toBe(413)
			expect(await (await matrix.handle(new Request('http://localhost/a'), undefined)).text()).toBe(
				'ok',
			)
			const items = await routed.handle(new Request('http://localhost/items'), undefined)
			expect(items.headers.get('x-items')).toBe('listed')
			expect(await items.text()).toBe('items')

			const requests: Request[] = []
			const gate = Promise.withResolvers<void>()
			const seam = createSeamDispatcher<undefined>(requests, gate.promise)
			expect(
				await (await seam.handle(new Request('http://localhost/plain'), undefined)).text(),
			).toBe('plain')
			expect(
				await (await seam.handle(new Request('http://localhost/state'), undefined)).text(),
			).toBe('open')
			expect(
				await (
					await seam.handle(
						new Request('http://localhost/a', { method: 'POST', body: 'hi' }),
						undefined,
					)
				).text(),
			).toBe('/a:hi')
		})

		it('tracks servers, claims upgrades, and drives seam requests over a keep-alive agent', async () => {
			const server = trackServer(
				running,
				createServer({
					dispatcher: createPingDispatcher(),
					state: () => undefined,
					host: '127.0.0.1',
					drain: 100,
				}),
			)
			const claimed = claimUpgrades(server)
			const port = await server.start()
			const outcome = await upgradeRequest(`http://127.0.0.1:${port}`, '/ws')
			expect(outcome).toEqual({ claimed: true, status: 101 })
			expect(claimed).toHaveLength(1)
			for (const socket of claimed) socket.destroy()

			const agent = new http.Agent({ keepAlive: true, maxSockets: 2 })
			try {
				const reply = await sendSeamRequest(port, '/ping', agent)
				expect(reply.status).toBe(200)
				expect(reply.body).toBe('pong')
				expect(await driveSeamRequests(port, '/ping', 4, agent)).toBe(0)
			} finally {
				agent.destroy()
			}
		})

		it('serves matrix, router, and routed controls, and records exchanges and listeners', async () => {
			const matrixCalls = createRecorder<[string | undefined]>()
			const matrixPeer = trackLoopback(
				bound,
				await createLoopback(
					createMatrixControl(buildControlOptions({ keepalive: 200 }, 50), matrixCalls),
				),
			)
			const routerPeer = trackLoopback(
				bound,
				await createLoopback(createRouterControl(createPingDispatcher())),
			)
			const routedPeer = trackLoopback(bound, await createLoopback(createRoutedControl()))

			expect(
				await (await fetch(`${matrixPeer.url}/test`, { method: 'POST', body: 'ok' })).text(),
			).toBe('ok')
			expect(matrixCalls.calls).toEqual([['/test']])
			expect(await (await fetch(`${routerPeer.url}/ping`)).text()).toBe('pong')
			expect(await (await fetch(`${routedPeer.url}/items`)).text()).toBe('items')
			expect((await fetch(`${routedPeer.url}/items`, { method: 'HEAD' })).status).toBe(200)

			const emitter = new EventEmitter()
			emitter.on('ping', () => undefined)
			expect(countServerListeners(emitter)).toEqual({ ping: 1 })
			expect(
				filterServerHeaders({
					date: 'Mon',
					'transfer-encoding': 'chunked',
					'content-length': '2',
					'x-items': 'listed',
				}),
			).toEqual({ 'x-items': 'listed' })

			const exchanges = new ServerExchanges()
			const readings = createRecorder<
				[
					string,
					{
						readonly message: Readonly<Record<string, number>>
						readonly response: Readonly<Record<string, number>>
					},
				]
			>()
			const countingServer = trackServer(
				running,
				createServer({
					dispatcher: createCountingDispatcher(exchanges, readings),
					state: () => undefined,
					host: '127.0.0.1',
				}),
			)
			try {
				const port = await countingServer.start()
				expect(await (await fetch(`http://127.0.0.1:${port}/count/a`)).text()).toBe('counted')
				expect(exchanges.exchange('/count/a')).toBeDefined()
				expect(exchanges.server('/count/a')).toBeInstanceOf(http.Server)
				expect(readings.count).toBe(1)
			} finally {
				exchanges.destroy()
			}
		})
	})

	describe('boundary, framing, and timeout drivers', () => {
		it('infers and builds boundary responses and hostile error shapes', async () => {
			expect(inferBoundaryReply(404)).toEqual({
				status: 404,
				body: 'status under test',
				reports: 0,
			})
			expect(inferBoundaryReply(204)).toEqual({ status: 204, body: '', reports: 0 })
			expect(inferBoundaryReply(600)).toEqual({
				status: 500,
				body: BOUNDARY_HIDDEN,
				reports: 1,
			})

			expect(buildBoundaryResponse(0).status).toBe(0)
			expect(buildBoundaryResponse(204).status).toBe(204)
			expect(buildBoundaryResponse(200).status).toBe(200)
			expect(buildBoundaryResponse(600).status).toBe(600)

			const badStatus = buildThrowingHTTPError('status', 404)
			expect(() => badStatus.status).toThrow('the status accessor throws')
			const revoked = buildRevokedProxy()
			expect(() => 'message' in revoked).toThrow(/revoked/)
		})

		it('reads raw, single, batch, and abandoned boundary requests against a live server', async () => {
			const entered: string[] = []
			const server = trackServer(
				running,
				createServer({
					dispatcher: createBoundaryDispatcher(entered),
					state: () => undefined,
					host: '127.0.0.1',
				}),
			)
			const port = await server.start()

			const raw = await readBoundaryRaw(port, BOUNDARY_REFUSED_REQUEST)
			expect(raw.text).toContain('400 Bad Request')
			expect(raw.idle).toBe(false)

			const ping = await readBoundaryReply(port, '/ping')
			expect(ping.status).toBe(200)
			expect(ping.body).toBe('pong')

			const batch = await readBoundaryReplies(port, ['/ping', '/answer-empty'])
			expect(batch.map((entry) => entry.status)).toEqual([200, 200])

			await abandonBoundaryRequest(port, '/hang', entered)
			await abandonBoundaryUpload(port, entered)
			expect(await abandonBoundaryBody(port)).toBe('part1;')
		})

		it('decodes chunks, frames bodies, constructs ServerRawClient, and drives timeout peers', async () => {
			const chunked = Buffer.from('3\r\nabc\r\n0\r\n\r\n')
			expect(decodeServerChunks(chunked, 0)).toEqual({ body: 'abc', complete: true, end: 13 })
			expect(
				frameServerBody(Buffer.from('hi'), 0, 200, { 'content-length': '2' }, false, false),
			).toEqual({
				body: 'hi',
				complete: true,
				end: 2,
			})

			const server = trackServer(
				running,
				createServer({
					dispatcher: createMatrixDispatcher<undefined>(),
					state: () => undefined,
					host: '127.0.0.1',
				}),
			)
			const port = await server.start()
			const input = requireValue(SERVER_FRAMING_INPUTS[0], 'first framing input exists')
			const framing = await frameServerInput(port, input)
			expect(framing).toEqual({ statuses: [200, 200], closed: false })

			const socket = net.createConnection({ port, host: '127.0.0.1' })
			opened.push(socket)
			await once(socket, 'connect')
			const directClient = new ServerRawClient(socket, ['GET'])
			directClient.write('GET /a HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')
			expect(await directClient.classify(1, 'direct client')).toEqual({
				statuses: [200],
				closed: true,
			})

			const timedPeer = trackLoopback(
				bound,
				await createLoopback(
					createMatrixControl(
						buildControlOptions({ headers: 120, request: 300, keepalive: 100 }, 20),
						createRecorder(),
					),
				),
			)
			const dripped = await driveServerDrip(
				timedPeer.port,
				'GET /a HTTP/1.1\r\n',
				'X-Pad: 1\r\n',
				2_000,
			)
			expect(dripped.framing.closed).toBe(true)
			const idled = await driveServerIdle(timedPeer.port, 2_500)
			expect(idled.framing).toEqual({ statuses: [200], closed: true })
		})
	})

	describe('matrix and scenario helpers', () => {
		it('builds subjects, drives lifecycle contexts, and collects real matrix cases', async () => {
			expect(buildServerLifecycleSubjects()).toHaveLength(30)
			expect(buildServerBoundarySubjects()).toHaveLength(40)
			expect(buildStreamLifecycleSubjects()).toHaveLength(36)

			const lifecycleContext = createServerLifecycleContext()
			try {
				await arrangeServerLifecycle(lifecycleContext, 'listening')
				expect(lifecycleContext.server.status).toBe('listening')
				expect(await stepServerLifecycle(lifecycleContext, 'destroy')).toBe('tears_down')
			} finally {
				await lifecycleContext.server.destroy()
			}

			const abortedContext = createServerLifecycleContext()
			try {
				arrangeAbortedStartup(abortedContext)
				expect(await stepServerLifecycle(abortedContext, 'listen_fail')).toBe('resets')
			} finally {
				await abortedContext.server.destroy()
			}

			const gatedContext = createServerLifecycleContext()
			try {
				await arrangeListeningGate(gatedContext)
				expect(await stepServerLifecycle(gatedContext, 'stop')).toBe('drains')
				expect(await stepServerLifecycle(gatedContext, 'drain_done')).toBe('closes')
			} finally {
				gatedContext.gate.resolve()
				await gatedContext.server.destroy()
			}

			expect((await buildServerLifecycleCases()).length).toBe(30)
			expect(buildServerLifecycleScenarios().length).toBeGreaterThan(0)
			expect((await buildServerBoundaryCases()).length).toBe(17)

			const streamContext = createStreamLifecycleContext()
			await arrangeStreamLifecycle(streamContext, 'open_ready')
			expect(readStreamLifecycleState(streamContext)).toBe('open_ready')
			await stepStreamLifecycle(streamContext, 'end')
			expect(readStreamLifecycleState(streamContext)).toBe('closed')
			expect((await buildStreamLifecycleCases()).length).toBeGreaterThan(0)
			expect(buildStreamLifecycleScenarios().length).toBeGreaterThan(0)
			expect(existsSync(TLA_FIXTURES_DIRECTORY)).toBe(true)
			expect(TLA_CASES).toHaveLength(2)
			expect(TLA_CASES.every((entry) => entry.controls.length > 0)).toBe(true)
		})
	})
})
