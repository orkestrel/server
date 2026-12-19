import type {
	IncomingMessage,
	Server as NodeHTTPServer,
	ServerOptions as NodeHTTPServerOptions,
	ServerResponse,
} from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import type { AbortInterface } from '@orkestrel/abort'
import type { TimeoutInterface } from '@orkestrel/timeout'
import type { EmitterInterface } from '@orkestrel/emitter'
import type { DispatcherInterface } from '@orkestrel/router'
import type {
	Connection,
	ConnectionStateFunction,
	MiddlewareContext,
	MiddlewareHandler,
	RequestLine,
	ServerEventMap,
	ServerInterface,
	ServerOptions,
	ServerStatus,
	UpgradeHandler,
} from './types.js'
import { addAbortListener, once } from 'node:events'
import { createServer as createHTTPServer } from 'node:http'
import { createAbort, linkSignal } from '@orkestrel/abort'
import { createTimeout, isTimeoutDuration } from '@orkestrel/timeout'
import { buildRequest, isEncryptedSocket, sendResponse } from '@orkestrel/router/server'
import { Emitter } from '@orkestrel/emitter'
import {
	attempt,
	isFiniteNumber,
	isFunction,
	isInteger,
	isPromise,
	refuseValue,
	settle,
} from '@orkestrel/contract'
import { buildErrorResponse, compose, iterateRequestBody } from './helpers.js'
import { isAddressInfo } from './validators.js'
import {
	DEFAULT_BODY_LIMIT,
	DEFAULT_DRAIN_MS,
	DEFAULT_HEADERS_TIMEOUT_MS,
	DEFAULT_REQUEST_TIMEOUT_MS,
} from './constants.js'
import { HTTPError, isHTTPError, ServerError } from './errors.js'
import { ServerBinding } from './ServerBinding.js'

/**
 * Represents the HTTP server facade — an observable `node:http` lifecycle composing this
 * module's own middleware onion around a consumed `@orkestrel/router`
 * dispatcher. Implements exactly {@link ServerInterface}.
 *
 * @typeParam TState - The consumer's opaque per-request state type
 *
 * @remarks
 * - **Lifecycle.** `start(signal?)` builds the underlying `node:http`
 *   server, binds the configured {@link ServerOptions.host} / {@link
 *   ServerOptions.port} (omitted/`0` port ⇒ ephemeral, resolved from the
 *   bound address), exposes that {@link AddressInfo} through `address`, observes
 *   caller cancellation plus the configured `timeouts.start` deadline while the
 *   bind is pending, and transitions `idle → starting → listening`. A
 *   cancelled or expired bind closes its partial server and resets to `idle` for
 *   another start. `stop()` transitions
 *   to `stopping`: aborts the signal of every in-flight request so handlers
 *   observe cancellation (a request that arrives during the drain is served
 *   with its signal already aborted), drains in-flight requests and
 *   claimed upgraded sockets up to the `drain` deadline (event-driven, no
 *   busy-loop), then closes → `stopped`. After a clean drain the close
 *   destroys every connection that carries no open request exchange, and a
 *   connection that still carries one ends when its last exchange completes
 *   or the same `drain` deadline expires, whichever comes first.
 *   A request or an upgrade that such a connection sends after the listener
 *   closes is refused: its connection is destroyed before the request is
 *   counted or a handler sees it, so the `stop()` call waits only on work
 *   counted before the close. After an expired drain the close destroys every
 *   socket. A `stop()` call made while a stop runs returns that stop's
 *   promise. `destroy()` is the idempotent final teardown.
 * - **Per request.** The exchange's own `AbortController` joins the
 *   in-flight registry until the response's `close`; the one
 *   `Request` of the exchange is built through the router's `buildRequest`
 *   with that controller's signal, so `request.signal` aborts on a peer
 *   disconnect, on `context.abort(reason)`, or on `stop()`, and no request
 *   signal links to a signal that outlives the exchange; `context.state` is
 *   built through {@link ServerOptions.state} from the connection facts, which
 *   `context.connection` carries as the same object; the composed middleware
 *   onion runs, terminating in `dispatcher.handle`; the result is written
 *   back through `sendResponse`.
 * - **The built-in boundary** wraps the whole per-request chain, including
 *   setup: `buildRequest` runs behind its own inner boundary that maps a
 *   throw (for example, a malformed `Host` header) to a silent `400` with no
 *   `error` emit; everything after (connection
 *   facts, `state`, the composed onion, and `dispatcher.handle`) runs
 *   behind the outer boundary, which renders a throw through
 *   `buildErrorResponse`: an `HTTPError` whose status `Response` admits
 *   keeps that status, with no body for 204, 205, and 304, and every other
 *   throw renders `500` (message hidden unless `expose`). Each fault, every
 *   throw except an `HTTPError` whose status the response carries and a
 *   throw after a peer disconnect the server read first (the peer's FIN or a
 *   reset), reaches `error` and `report` with its
 *   `RequestLine`; a fault on the inner phase's `400` path carries none,
 *   because no `Request` exists there. A `report` that throws or rejects is
 *   contained, except a rejected native promise whose species constructor
 *   cannot build a promise, which reaches `unhandledRejection` (see
 *   `ServerOptions.report`). A write that fails destroys the connection and is a fault, unless the peer disconnected first,
 *   and a terminal catch over the whole exchange, the `400` path included,
 *   holds a throw from any step.
 * - **Upgrade fan-out** — verbatim old semantics (first-claimer-wins, a
 *   throwing handler is treated as declined and surfaced on `error`, an
 *   unclaimed upgrade destroys the socket), bound per-run to this instance.
 *   A claimed socket joins `#upgraded` until it closes: the claimant still
 *   owns it, and the tracking exists because Node detaches an upgraded socket
 *   from the set its own close calls walk, so nothing else can end it.
 * - **Observable.** Owns an {@link Emitter} over {@link ServerEventMap}
 *   exposed as `readonly emitter`; the emitter isolates a listener throw and
 *   routes it to the `error` option rather than to the domain `error` event.
 */
export class Server<TState> implements ServerInterface<TState> {
	readonly #id: string
	readonly #dispatcher: DispatcherInterface<TState>
	readonly #state: ConnectionStateFunction<TState>
	readonly #middleware: Array<MiddlewareHandler<TState>>
	readonly #upgradeHandlers: UpgradeHandler[] = []
	readonly #upgraded = new Set<Duplex>()
	readonly #requests = new Set<AbortController>()
	readonly #exchanges = new Map<Socket, Map<ServerResponse, () => void>>()
	readonly #emitter: Emitter<ServerEventMap>
	readonly #host: string | undefined
	readonly #configuredPort: number | undefined
	readonly #drain: number
	readonly #limit: number
	readonly #expose: boolean
	readonly #report: ((error: unknown, request?: RequestLine) => void) | undefined
	readonly #startup: number | undefined
	readonly #options: NodeHTTPServerOptions
	readonly #sockets: {
		readonly connections?: number
		readonly headers?: number
		readonly requests?: number
	}
	#http: NodeHTTPServer | undefined
	#binding: AbortInterface | undefined
	#wakeup: AbortInterface = createAbort()
	#status: ServerStatus = 'idle'
	#port: number | undefined
	#stopping: Promise<void> | undefined

	constructor(options: ServerOptions<TState>) {
		refuseValue(options.state, isFunction, 'Server', {
			path: ['options', 'state'],
			limit: 'a function',
			code: 'placement',
		})
		if (options.report !== undefined) {
			refuseValue(options.report, isFunction, 'Server', {
				path: ['options', 'report'],
				limit: 'a function',
				code: 'placement',
			})
		}
		const drain = options.drain ?? DEFAULT_DRAIN_MS
		refuseValue(drain, isTimeoutDuration, 'Server', {
			path: ['options', 'drain'],
			limit: 'an integer from 0 through 2_147_483_647',
			code: 'range',
		})
		const limit = options.limit ?? DEFAULT_BODY_LIMIT
		refuseValue(limit, (value): value is number => isFiniteNumber(value) && value >= 0, 'Server', {
			path: ['options', 'limit'],
			limit: 'a non-negative finite number',
			code: 'range',
		})
		const timeouts = options.timeouts ?? {}
		for (const [name, value] of Object.entries(timeouts)) {
			// Node arms `keepalive` plus its default 1_000 ms `keepAliveTimeoutBuffer` as one timer.
			if (value === undefined) continue
			if (name === 'keepalive') {
				refuseValue(
					value,
					(candidate): candidate is number =>
						isTimeoutDuration(candidate) && isTimeoutDuration(candidate + 1_000),
					'Server',
					{
						path: ['options', 'timeouts', name],
						limit: 'an integer from 0 through 2_147_482_647',
						code: 'range',
					},
				)
			} else {
				refuseValue(value, isTimeoutDuration, 'Server', {
					path: ['options', 'timeouts', name],
					limit: 'an integer from 0 through 2_147_483_647',
					code: 'range',
				})
			}
		}
		// Node's own defaults, so the relation and the checking interval read the values Node enforces.
		const request = timeouts.request ?? DEFAULT_REQUEST_TIMEOUT_MS
		const headers = timeouts.headers ?? Math.min(DEFAULT_HEADERS_TIMEOUT_MS, request)
		refuseValue(
			headers,
			(value): value is number => !(request > 0 && Number(value) > request),
			'Server',
			{
				path: ['options', 'timeouts', 'headers'],
				limit:
					'no greater than options.timeouts.request (300_000 when omitted) while it is positive',
				code: 'range',
			},
		)
		const checked = [headers, request].filter((ms) => ms > 0)
		const sockets = options.sockets ?? {}
		for (const [name, value] of Object.entries(sockets)) {
			if (value === undefined) continue
			refuseValue(
				value,
				(candidate): candidate is number => isInteger(candidate) && candidate >= 0,
				'Server',
				{
					path: ['options', 'sockets', name],
					limit: 'a non-negative integer',
					code: 'range',
				},
			)
		}
		this.#id = crypto.randomUUID()
		this.#dispatcher = options.dispatcher
		this.#state = options.state
		this.#middleware = options.middleware === undefined ? [] : [...options.middleware]
		this.#host = options.host
		this.#configuredPort = options.port
		this.#drain = drain
		this.#limit = limit
		this.#expose = options.expose ?? false
		this.#report = options.report
		this.#startup = timeouts.start
		this.#options = {
			headersTimeout: headers,
			requestTimeout: request,
			...(timeouts.keepalive === undefined ? {} : { keepAliveTimeout: timeouts.keepalive }),
			...(checked.length === 0
				? {}
				: { connectionsCheckingInterval: Math.ceil(Math.min(...checked) / 2) }),
		}
		this.#sockets = sockets
		this.#emitter = new Emitter<ServerEventMap>({
			...(options.on === undefined ? {} : { on: options.on }),
			...(options.error === undefined ? {} : { error: options.error }),
		})
	}

	get id(): string {
		return this.#id
	}

	get status(): ServerStatus {
		return this.#status
	}

	get port(): number | undefined {
		return this.#port
	}

	get address(): AddressInfo | undefined {
		const address = this.#http?.address()
		return isAddressInfo(address) ? address : undefined
	}

	get dispatcher(): DispatcherInterface<TState> {
		return this.#dispatcher
	}

	get emitter(): EmitterInterface<ServerEventMap> {
		return this.#emitter
	}

	use(middleware: MiddlewareHandler<TState>): void
	use(middleware: ReadonlyArray<MiddlewareHandler<TState>>): void
	use(middleware: MiddlewareHandler<TState> | ReadonlyArray<MiddlewareHandler<TState>>): void {
		if (typeof middleware === 'function') this.#middleware.push(middleware)
		else this.#middleware.push(...middleware)
	}

	upgrade(handler: UpgradeHandler): void {
		this.#upgradeHandlers.push(handler)
	}

	start(signal?: AbortSignal): Promise<number> {
		if (this.#status !== 'idle' && this.#status !== 'stopped') {
			return Promise.reject(
				new ServerError('STATUS', `server cannot start from '${this.#status}'`, {
					status: this.#status,
				}),
			)
		}
		this.#status = 'starting'
		const server = createHTTPServer(this.#options, (request, response) =>
			this.#handle(request, response),
		)
		if (this.#sockets.connections !== undefined) server.maxConnections = this.#sockets.connections
		if (this.#sockets.headers !== undefined) server.maxHeadersCount = this.#sockets.headers
		if (this.#sockets.requests !== undefined) server.maxRequestsPerSocket = this.#sockets.requests
		// Bound to this run's server instance, discarded with it on stop/restart —
		// no manual removal needed (the same per-run lifecycle as the request
		// handler `createHTTPServer` takes).
		server.on('upgrade', (request, socket, head) => this.#onUpgrade(request, socket, head))
		server.on('connection', (socket) => this.#trackConnection(socket))
		this.#http = server
		return this.#listen(server, signal)
	}

	// A call during a stop returns the stop in flight, so every caller resolves
	// after the same close; the field is released only by the stop that set it.
	// The promise is published before the stop's synchronous prologue, because
	// that prologue emits `stop` and aborts every in-flight request's signal, and
	// a listener on either can call this method.
	stop(): Promise<void> {
		if (this.#status !== 'listening') return this.#stopping ?? Promise.resolve()
		const { promise, resolve, reject } = Promise.withResolvers<void>()
		this.#stopping = promise
		void this.#stopGracefully()
			.finally(() => {
				if (this.#stopping === promise) this.#stopping = undefined
			})
			.then(resolve, reject)
		return promise
	}

	async destroy(): Promise<void> {
		if (this.#status === 'stopped' && this.#http === undefined) {
			this.#emitter.destroy()
			return
		}
		this.#status = 'stopped'
		this.#binding?.abort(
			new ServerError('STATUS', 'server destroyed while starting', { status: 'starting' }),
		)
		for (const exchange of this.#requests) exchange.abort()
		const server = this.#http
		if (server !== undefined) await this.#close(server, true)
		this.#http = undefined
		this.#port = undefined
		this.#emitter.destroy()
	}

	// One `drain` deadline bounds the whole stop: it bounds the drain, then
	// stays armed through the clean close's wait on open exchanges, and its
	// expiry cuts what is still held as an expired drain does. It is a pure
	// clock rather than a child of any signal, because a parent abort clears
	// a `Timeout` instead of expiring it.
	async #stopGracefully(): Promise<void> {
		this.#status = 'stopping'
		const server = this.#http
		this.#emitter.emit('stop')
		if (this.#status !== 'stopping') {
			if (server !== undefined && this.#http === server) await this.#close(server, true)
			return
		}
		for (const exchange of this.#requests) exchange.abort()
		const deadline: TimeoutInterface = createTimeout({ ms: this.#drain })
		deadline.start()
		try {
			await this.#drainPending(deadline.signal)
			if (this.#status !== 'stopping' || this.#http !== server) {
				if (server !== undefined && this.#http === server) await this.#close(server, true)
				return
			}
			const pending = this.#requests.size
			const upgraded = this.#upgraded.size
			this.#emitter.emit('drain', pending, upgraded)
			if (server !== undefined) {
				const relay = addAbortListener(deadline.signal, () => this.#cut(server))
				try {
					await this.#close(server, pending + upgraded > 0)
				} finally {
					relay[Symbol.dispose]()
				}
			}
		} finally {
			deadline.clear()
		}
		if (this.#status === 'stopping' && this.#http === server) {
			this.#http = undefined
			this.#port = undefined
			this.#status = 'stopped'
		}
	}

	// Register the exchange's abort handle for draining first — before anything
	// that can throw — so the sync listener itself never throws; the rest of
	// setup (which can throw on a malformed request) is deferred into the async
	// `#accept` entry, kept behind the built-in boundary. A request that arrives
	// while the drain runs is registered already aborted. A request parsed after
	// the close on a connection an open exchange still holds is not counted
	// work, so its connection is destroyed before the request counts or runs.
	#handle(message: IncomingMessage, response: ServerResponse): void {
		if (this.#closed) {
			message.socket.destroy()
			return
		}
		const exchange = new AbortController()
		const disconnect = new AbortController()
		const release = this.#register(exchange)
		if (this.#status === 'stopping') exchange.abort()
		// Only the connection tells a peer disconnect from a close the server or Node made.
		const socket = message.socket
		response.once('close', () => this.#latch(socket, response, disconnect, release))
		void this.#trackExchange(message, response, () => {
			this.#latch(socket, response, disconnect, release)
			exchange.abort()
		})
		void this.#accept(message, response, exchange, disconnect.signal)
	}

	// Latch the peer disconnect the socket shows, then release the exchange. An error on an active
	// response is ignored, but Node's `abortOutgoing` destruction of an unassigned queued response
	// (`response.socket === null`) still latches when the socket shows a peer FIN or a distinct `ECONNRESET`.
	#latch(
		socket: Socket,
		response: ServerResponse,
		disconnect: AbortController,
		release: () => void,
	): void {
		const failure = socket.errored
		const reset =
			failure !== null &&
			failure !== response.errored &&
			'code' in failure &&
			failure.code === 'ECONNRESET'
		if (
			!response.writableEnded &&
			(response.errored === null || response.socket === null) &&
			(socket.readableEnded || reset)
		)
			disconnect.abort()
		release()
	}

	// The terminal catch: a throw here, the inner phase's `400` included, has no `RequestLine`.
	async #accept(
		message: IncomingMessage,
		response: ServerResponse,
		exchange: AbortController,
		disconnect: AbortSignal,
	): Promise<void> {
		try {
			const created = attempt(() => buildRequest(message, { response, signal: exchange.signal }))
			if (created.success) await this.#serve(created.value, message, response, exchange, disconnect)
			else
				await this.#respond(
					buildErrorResponse(new HTTPError(400, 'invalid request'), false),
					response,
				)
		} catch (error) {
			response.destroy()
			this.#fault(error, undefined)
		}
	}

	// The terminal catch of an exchange whose `Request` exists, so its faults carry the line.
	async #serve(
		request: Request,
		message: IncomingMessage,
		response: ServerResponse,
		exchange: AbortController,
		disconnect: AbortSignal,
	): Promise<void> {
		const line: RequestLine = { method: request.method, url: new URL(request.url) }
		const start = performance.now()
		try {
			this.#emitter.emit('request', line.method, line.url.pathname)
			const result = await this.#run(request, line, message, exchange, disconnect)
			const sent = await this.#respond(result, response, line, disconnect)
			// A body-less answer after a disconnect still reaches `finish`, so the latch decides.
			if (sent && !disconnect.aborted) {
				this.#emitter.emit('response', {
					method: line.method,
					pathname: line.url.pathname,
					status: result.status,
					ms: Math.round(performance.now() - start),
				})
			}
		} catch (error) {
			response.destroy()
			this.#fault(error, line)
		}
	}

	// A returned status no `Response` carries, as from `Response.error()`, is thrown to render 500.
	async #run(
		request: Request,
		line: RequestLine,
		message: IncomingMessage,
		exchange: AbortController,
		disconnect: AbortSignal,
	): Promise<Response> {
		try {
			const ip = message.socket.remoteAddress
			const connection: Connection = {
				...(ip === undefined ? {} : { ip }),
				encrypted: isEncryptedSocket(message.socket),
			}
			const context: MiddlewareContext<TState> = {
				url: line.url,
				method: line.method,
				state: this.#state(connection),
				connection,
				body: this.#createBody(request),
				abort: exchange.abort.bind(exchange),
			}
			const runner = compose(this.#middleware, (currentRequest, currentContext) =>
				this.#dispatcher.handle(currentRequest, currentContext.state),
			)
			const result = await runner(request, context)
			const status = result.status
			if (isInteger(status) && status >= 200 && status <= 599) return result
			throw new HTTPError(status, `a handler returned status ${String(status)}`)
		} catch (error) {
			return this.#boundary(error, line, disconnect.aborted)
		}
	}

	// A failed write destroys the connection and is a fault, unless the peer disconnected first.
	async #respond(
		result: Response,
		response: ServerResponse,
		line?: RequestLine,
		disconnect?: AbortSignal,
	): Promise<boolean> {
		const sent = await settle(() => sendResponse(result, response))
		if (!sent.success) {
			response.destroy()
			if (disconnect?.aborted !== true) this.#fault(sent.error, line)
			return false
		}
		return response.writableFinished
	}

	#boundary(error: unknown, line: RequestLine, disconnected: boolean): Response {
		const rendered = buildErrorResponse(error, this.#expose)
		const carried = attempt(() => isHTTPError(error) && error.status === rendered.status)
		if (!disconnected && !(carried.success && carried.value)) this.#fault(error, line)
		return rendered
	}

	// `then.call` skips a promise's own `then`; `attempt` holds a throwing `constructor` getter.
	#fault(error: unknown, line: RequestLine | undefined): void {
		if (line === undefined) this.#emitter.emit('error', error)
		else this.#emitter.emit('error', error, line)
		const report = this.#report
		if (report === undefined) return
		const reported = attempt((): unknown => report(error, line))
		if (!reported.success) return
		const value = reported.value
		attempt(() =>
			isPromise(value)
				? Promise.prototype.then.call(value, undefined, () => undefined)
				: Promise.resolve(value).catch(() => undefined),
		)
	}

	// Fan a raw protocol-upgrade out to the registered handlers in
	// registration order: the first to return `true` claims the socket. A
	// throwing handler is treated as declined — surfaced on `error` — and the
	// fan-out continues so a later handler can still claim. Unclaimed ⇒ the
	// socket is destroyed so an unhandled upgrade never leaks a connection.
	// An upgrade parsed after the close is refused the way the `#handle` method
	// refuses a request: its socket is destroyed before any handler sees it.
	#onUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
		if (this.#closed) {
			socket.destroy()
			return
		}
		const handled = Iterator.from(this.#upgradeHandlers).some((handler) => {
			try {
				return handler(request, socket, head)
			} catch (error) {
				this.#emitter.emit('error', error)
				return false
			}
		})
		if (handled) this.#trackSocket(socket)
		else socket.destroy()
		this.#emitter.emit('upgrade', request, handled)
	}

	async #listen(server: NodeHTTPServer, signal?: AbortSignal): Promise<number> {
		const deadline = this.#startup === undefined ? undefined : createTimeout({ ms: this.#startup })
		const startup = deadline === undefined ? signal : linkSignal(deadline.signal, signal)
		const binding = createAbort()
		this.#binding = binding
		const relay =
			startup === undefined
				? undefined
				: addAbortListener(startup, () => binding.abort(startup.reason))
		const operation = new ServerBinding()
		// The bound port, read inside the `try` so an address carrying none takes
		// the same cleanup path a failed bind takes. `0` is this package's request
		// for an ephemeral port, so it can never stand in for an unknown one.
		try {
			signal?.throwIfAborted()
			deadline?.start()
			if (deadline?.ms === 0 && startup !== undefined) await once(startup, 'abort')
			startup?.throwIfAborted()
			const listening = operation.subscribe(server, binding.signal)
			if (startup === undefined) server.listen(this.#configuredPort ?? 0, this.#host)
			else {
				server.listen({
					port: this.#configuredPort ?? 0,
					...(this.#host === undefined ? {} : { host: this.#host }),
					signal: binding.signal,
				})
			}
			await listening
			if (this.#status !== 'starting') {
				throw new ServerError('STATUS', 'server destroyed while starting', {
					status: this.#status,
				})
			}
			operation.record(server.address())
		} catch (error) {
			const destroyed = this.#status === 'stopped'
			const expired = deadline?.expired === true
			const cancelled = startup?.aborted === true
			// A cancellation removes `events.once`'s temporary error listener. Keep
			// the discarded server guarded while a simultaneous late bind error
			// settles so it cannot escape as an uncaught process error.
			server.on('error', () => undefined)
			binding.abort(error)
			const listening = operation.pending
			if (listening !== undefined) await listening.catch(() => undefined)
			if (!destroyed) {
				await this.#close(server, true)
				if (this.#status === 'starting' && this.#http === server) {
					this.#http = undefined
					this.#port = undefined
					this.#status = 'idle'
				}
			}
			if (destroyed) {
				throw new ServerError('STATUS', 'server destroyed while starting', { status: 'starting' })
			}
			if (expired && deadline !== undefined) {
				throw new DOMException(
					`Server startup exceeded ${deadline.ms} milliseconds`,
					'TimeoutError',
				)
			}
			if (cancelled && startup !== undefined) throw startup.reason
			throw error
		} finally {
			if (this.#binding === binding) this.#binding = undefined
			relay?.[Symbol.dispose]()
			deadline?.clear()
		}
		const port = operation.port
		this.#port = port
		this.#status = 'listening'
		this.#emitter.emit('start', port)
		return port
	}

	#createBody(request: Request): () => Promise<unknown> {
		const bodies = iterateRequestBody(request, this.#limit)
		return () => bodies.next().value
	}

	// Close the underlying server, resolving after the listener closes, which
	// Node does only after every connection has closed. A clean close (the
	// drain settled) destroys every connection with no open exchange: one that
	// never sent a request, one partway through a header block, and an idle
	// keep-alive one. That covers every connection `closeIdleConnections()`
	// ends, which `server.close()` also calls itself. A connection with an open
	// exchange, such as one whose body still uploads after its response, stays
	// open, because destroying it can reset the connection and lose that
	// response; the `#trackExchange` method ends it when its count returns to
	// zero, and the stop's deadline cuts it if that comes first. A forced close
	// (the drain deadline expired, `destroy`, or a failed bind) cuts at once.
	#close(server: NodeHTTPServer, force: boolean): Promise<void> {
		return new Promise<void>((resolve) => {
			server.close(() => resolve())
			if (force) this.#cut(server)
			else for (const [socket, open] of this.#exchanges) if (open.size === 0) socket.destroy()
		})
	}

	// Destroy every socket. A protocol-upgraded socket needs the extra loop:
	// Node detaches it from the connection set `closeAllConnections()` walks,
	// so that call never reaches it while `server.close()` still waits on it.
	#cut(server: NodeHTTPServer): void {
		server.closeAllConnections()
		for (const socket of this.#upgraded) socket.destroy()
	}

	// Count a connection's open exchanges from its accept to its close, so a
	// clean close can find the connections that carry none.
	// The socket's close settles each queued exchange that still has no socket assigned, whether or not Node
	// has destroyed its unassigned response through `abortOutgoing`; an active response settles from its own close.
	#trackConnection(socket: Socket): void {
		const open = new Map<ServerResponse, () => void>()
		this.#exchanges.set(socket, open)
		socket.once('close', () => {
			for (const [response, release] of open) if (response.socket === null) release()
			this.#exchanges.delete(socket)
		})
	}

	// Count one exchange open on its connection until both its request message
	// and its response have closed; a count, not a flag, because a pipelining
	// client holds several at once. Each closes after it ends or is destroyed,
	// so one `close` listener apiece covers both paths and leaves when it fires.
	// While a clean close waits, the connection ends as its count returns to
	// zero. Node's `requestTimeout` bounds an upload that keeps sending after
	// its response unless `timeouts.request` is 0; then only the stop's
	// deadline does.
	async #trackExchange(
		message: IncomingMessage,
		response: ServerResponse,
		release: () => void,
	): Promise<void> {
		const socket = message.socket
		const open = this.#exchanges.get(socket)
		if (open === undefined) return
		open.set(response, release)
		await Promise.all([
			new Promise((resolve) => message.once('close', resolve)),
			new Promise((resolve) => response.once('close', resolve)),
		])
		open.delete(response)
		if (open.size === 0 && this.#exchanges.get(socket) === open && this.#closed) socket.destroy()
	}

	// The listener has closed while the server stops, so the drain has settled
	// and no further request or upgrade is counted work. Derived, so it cannot
	// drift from the status and the listener it reads.
	get #closed(): boolean {
		return this.#status === 'stopping' && this.#http?.listening === false
	}

	// Everything `stop()` has to drain: in-flight requests plus the upgraded
	// sockets handlers claimed. Derived, so the two counters can never drift
	// out of step with a third stored flag.
	get #inflight(): number {
		return this.#requests.size + this.#upgraded.size
	}

	// Arm a fresh drain wakeup when the server goes from settled to busy.
	// Called before the new unit is counted, so a zero here means nothing was
	// in flight yet. The invariant this pair holds — `#wakeup` is un-aborted
	// whenever `#inflight` is positive — is what lets `#drainPending` park on
	// it without racing a wakeup that already fired.
	#enter(): void {
		if (this.#inflight === 0) this.#wakeup = createAbort()
	}

	// Fire the current drain wakeup after the last unit of drainable work has
	// left. Called after that unit is uncounted — event-driven, never a
	// busy-loop.
	#settle(): void {
		if (this.#inflight === 0) this.#wakeup.abort()
	}

	// Register one in-flight exchange's abort handle; returns the idempotent
	// removal its response's `close` runs.
	#register(exchange: AbortController): () => void {
		this.#enter()
		this.#requests.add(exchange)
		return () => {
			if (this.#requests.delete(exchange)) this.#settle()
		}
	}

	// Track one claimed upgraded socket for the duration of its life. The
	// claiming handler still owns the socket — this only watches it, so the
	// stop path can drain it like a request and cut it if the deadline wins.
	// An already-dead socket never enters (nothing would ever untrack it).
	#trackSocket(socket: Duplex): void {
		if (socket.destroyed || this.#upgraded.has(socket)) return
		this.#enter()
		this.#upgraded.add(socket)
		socket.once('close', () => {
			this.#upgraded.delete(socket)
			this.#settle()
		})
	}

	// Park until every in-flight request and claimed upgraded socket is gone
	// OR `signal` fires — event-driven (wake-park), no polling.
	async #drainPending(signal: AbortSignal): Promise<void> {
		if (this.#inflight === 0 || signal.aborted) return
		await once(AbortSignal.any([signal, this.#wakeup.signal]), 'abort')
	}
}
