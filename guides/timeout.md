# Timeout

> The time-bound half of the substrate's time-and-cancellation pair: a
> controllable `setTimeout` wrapper carrying a trace `id` and a deadline `ms`,
> whose native `AbortSignal` aborts on expiry.

Arm the deadline with `start()`, then race its `signal` against work to bound
how long that work may run; `clear()` cancels the deadline without firing it,
and a `start()` after an expiry swaps in a fresh signal, so one handle serves a
sequence of deadlines without re-construction. The package is deliberately
thin: not a scheduler, not a debounce, not a retry policy — one `setTimeout`
made re-armable, clearable, and parent-linkable. The native signal is the
complete observation surface, so there is no separate event map. Source:
[`src/core`](../src/core). Surfaced through the `@src/core` barrel.

## Surface

Create a deadline handle, arm it, and hand its `signal` to deadline-aware
work — call `clear()` on the deadline if the work finishes first:

```ts
import { createTimeout } from '@orkestrel/timeout'

const timeout = createTimeout({ ms: 5_000 })
timeout.start()

// `signal` aborts on expiry — pass it anywhere a native AbortSignal is accepted:
const response = await fetch(url, { signal: timeout.signal })

timeout.clear() // work finished first — cancel the deadline
```

Construction is a strict JavaScript boundary. Options must be a plain readable
record; a defined `id` must be a string; `ms` must be an integer in the
inclusive range from `0` through `MAX_TIMEOUT_MS`; and a defined parent
`signal` must be a genuine native `AbortSignal`. Invalid input throws
`ContractError` from `@orkestrel/contract`: malformed or unreadable options use
code `bound`, while invalid `id`, `ms`, and `signal` values use `literal`,
`range`, and `placement`, respectively. Each error carries safe `path`, `limit`,
and `received` context. The package does not re-export `ContractError`.

An optional parent signal clears the timeout rather than expiring it if it
aborts before the deadline. An optional `id` labels the handle for tracing and
defaults to a random UUID.

After a deadline, `signal.reason` is a `TimeoutError` coded `'expire'` with the
fixed message `timeout reached its deadline`, and its `context` holds the
timeout's `id` and `ms`. Each expiry builds a fresh error, so a restarted handle
aborts its fresh signal with a fresh reason. Narrow the reason with
`isTimeoutError` to tell a deadline from another abort; the guard recognizes an
error built by another copy of this package through `TIMEOUT_ERROR_BRAND`. A
parent abort clears the timeout without aborting, so it never produces a
`TimeoutError`.

### Factories

| Name            | Kind     | Signature                                       | Summary                                                                                           |
| --------------- | -------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `createTimeout` | function | `(options: TimeoutOptions) => TimeoutInterface` | Creates a deadline handle from validated `TimeoutOptions` and returns it as a `TimeoutInterface`. |

### Classes

| Name           | Kind  | Signature                                                             | Summary                                                                                                                                                       |
| -------------- | ----- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Timeout`      | class | `new (options: TimeoutOptions) => TimeoutInterface`                   | Implements `TimeoutInterface` exactly, as a controllable `setTimeout` wrapper over one owned `AbortController` whose signal aborts when the deadline expires. |
| `TimeoutError` | class | `new (message: string, options: TimeoutErrorOptions) => TimeoutError` | Reports a deadline that elapsed — the abort reason of a timeout's own `signal`, carrying a machine-readable `code` and the timeout's `id` and `ms` readings.  |

### Constants

| Name                  | Kind  | Signature       | Summary                                                                                      |
| --------------------- | ----- | --------------- | -------------------------------------------------------------------------------------------- |
| `MAX_TIMEOUT_MS`      | const | `2147483647`    | Names the largest timeout duration the package accepts, `2_147_483_647` milliseconds.        |
| `TIMEOUT_ERROR_BRAND` | const | `unique symbol` | Holds the registry-global key used to recognize `TimeoutError` values across package copies. |

### Validators

| Name                | Kind     | Signature                                   | Summary                                                                                                                                      |
| ------------------- | -------- | ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `isTimeoutDuration` | function | `(value: unknown) => value is number`       | Determines whether a value is an integer in the inclusive range from `0` through `MAX_TIMEOUT_MS`, staying total for every input.            |
| `isTimeoutSignal`   | function | `(value: unknown) => value is AbortSignal`  | Determines whether a value is a genuine native `AbortSignal`, staying total for a structural spoof and for a hostile or revoked proxy.       |
| `isTimeoutError`    | function | `(value: unknown) => value is TimeoutError` | Checks whether an unknown value is a `TimeoutError` built by any copy of this package, so an abort reason can be read as a timeout's expiry. |

### Helpers

| Name                     | Kind     | Signature                                     | Summary                                                                                                             |
| ------------------------ | -------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `validateTimeoutOptions` | function | `(options: TimeoutOptions) => TimeoutOptions` | Validates once-read timeout construction options and returns a fresh normalized copy omitting absent optional keys. |

### Types

| Name                  | Kind      | Signature                                       | Summary                                                                                                   |
| --------------------- | --------- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `TimeoutOptions`      | interface | `{ id?, ms, signal? }`                          | Represents the options `createTimeout` and the `Timeout` constructor accept.                              |
| `TimeoutInterface`    | interface | `{ id, ms, signal, expired, start(), clear() }` | Represents a controllable deadline exposing a native `AbortSignal` that aborts on expiry.                 |
| `TimeoutCode`         | type      | `'expire'`                                      | Represents the machine-readable condition a `TimeoutError` reports: `'expire'`, the deadline elapsed.     |
| `TimeoutErrorContext` | interface | `{ id, ms }`                                    | Represents the readings a `TimeoutError` carries: the expired timeout's trace `id` and its deadline `ms`. |
| `TimeoutErrorOptions` | interface | `{ code, context, cause? }`                     | Represents the construction options for a `TimeoutError`.                                                 |

The `id`, `ms`, `signal`, and `expired` members of `TimeoutInterface` are
`readonly` data members (Shape cell, earlier) — its call-signature methods are
documented under [Methods](#methods). `expired` derives directly from the
owned signal's `aborted` state rather than storing a duplicate lifecycle flag.

## Methods

The public methods of `TimeoutInterface` — every call-signature member listed
(its `readonly` members `id` / `ms` / `signal` / `expired` have no method row).
`Timeout` implements the interface exactly, so this doubles as the class's
instance-method surface (AGENTS.md, Documentation contract).

#### `TimeoutInterface`

The call-signature members, each with the type it returns:

| Method  | Returns | Summary                                                                                                                                           |
| ------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start` | `void`  | Arms or re-arms the deadline for `ms`, installing a fresh `signal` when the current one has already aborted.                                      |
| `clear` | `void`  | Cancels an armed deadline without aborting its `signal`, and resets expiry by installing a fresh signal when the current one has already aborted. |

## Contract

These invariants hold across `src/core` ↔ `timeout.md`:

1. **DOC ↔ SOURCE bijection.** Every `function` / `class` / `const` /
   `interface` row in the `## Surface` tables is a real export of the timeout
   source, and every export appears as a Surface row — exhaustive, both
   directions (AGENTS.md, Documentation contract).
2. **Strict construction boundary.** `validateTimeoutOptions` requires a plain
   readable record, reads `id`, `ms`, and `signal` exactly once inside a
   contained boundary, validates them, and returns a fresh normalized copy that
   omits absent optional keys. Defined identifiers must be strings, durations
   must be integers in inclusive `[0, MAX_TIMEOUT_MS]`, and defined parent
   signals must pass the native brand check. `Timeout` calls this helper before
   allocating its controller or listener. Negative zero and zero are valid;
   zero intentionally expires on the next turn. Invalid inputs throw the coded
   `ContractError` taxonomy described under Surface.
3. **Deadline signal and derived expiry.** The exposed `signal` fires (aborts)
   on expiry with a fresh `TimeoutError` reason holding the timeout's `id` and
   `ms`. `expired` derives from that owned signal's `aborted` state, so
   `expired` and `aborted` cannot drift apart.
4. **Signal identity swaps only on a real expiry.** A cleared-but-never-fired
   timeout keeps its original `signal` (not aborted); the identity is only
   swapped for a fresh, non-aborted controller after the current controller has
   fired — whether that swap happens inside `clear()` or at the next `start()`.
5. **Parent linking clears, never expires.** A parent `options.signal` abort
   clears the timeout — it does not expire the timeout, abort the timeout's own
   signal, or forward the parent reason. The parent listener is attached only
   while a timer is armed (added on `start()`, removed on expiry or `clear()`);
   once the parent has aborted, a later `start()` is a no-op.
6. **Identifiers are strict.** Omitted `id` values generate a random UUID and an
   empty string is retained, but every other defined non-string value throws a
   `literal`-coded `ContractError` rather than being coerced or replaced.
7. **Native observation.** Consumers observe expiry through the complete native
   `AbortSignal`; `Timeout` adds no `Emitter` or parallel event system.

## Patterns

### Race work against a deadline

Builds a deadline handle, arms it, and clears it in a `finally` once the race resolves:

```ts
import { createTimeout } from '@orkestrel/timeout'

async function fetchWithDeadline(url: string, ms: number): Promise<Response> {
	const timeout = createTimeout({ ms })
	timeout.start()

	try {
		return await fetch(url, { signal: timeout.signal })
	} finally {
		timeout.clear() // cancels the still-armed deadline when the fetch won the race
	}
}
```

### Link a parent signal

A parent `AbortSignal` clears the deadline instead of letting it expire — so
an outer cancellation (a request abort, a shutdown signal) short-circuits the
timer cleanly without aborting the timeout's own signal:

```ts
import { createTimeout } from '@orkestrel/timeout'

function withDeadline(parent: AbortSignal, ms: number) {
	const timeout = createTimeout({ id: 'request-deadline', ms, signal: parent })
	timeout.start()

	timeout.signal.addEventListener(
		'abort',
		() => {
			if (timeout.expired) giveUp() // only a real timeout expiry reaches this listener
		},
		{ once: true },
	)

	return timeout
}
```

### Trace an expiry

Narrows the abort reason with `isTimeoutError` to read which timeout stopped the work and its deadline:

```ts
import { createTimeout, isTimeoutError } from '@orkestrel/timeout'

const timeout = createTimeout({ id: 'request', ms: 0 })
timeout.start()
await new Promise((resolve) => timeout.signal.addEventListener('abort', resolve, { once: true }))
const reason = timeout.signal.reason
if (isTimeoutError(reason)) reason.context // { id: 'request', ms: 0 }
```

### Reuse a handle across deadlines

Clears an armed deadline before it fires, then arms the same handle again for a fresh window:

```ts
import { createTimeout } from '@orkestrel/timeout'

const timeout = createTimeout({ ms: 100 })

timeout.start()
timeout.clear() // cancels before firing — expired stays false

timeout.start() // re-armed; a fresh deadline window begins
```

### Practices

- **Race, don't poll** — attach a listener to `signal` (or pass it straight to
  an API that accepts an `AbortSignal`, for example `fetch`) rather than
  polling `expired`.
- **`clear()` is always safe to call** — clearing an idle or already-cleared
  handle is a no-op; after expiry it installs a fresh non-aborted signal. Call
  it unconditionally in a `finally`.
- **Keep parent cancellation distinct** — a parent abort clears the timer but
  does not abort the timeout signal or forward the parent reason.
- **Reuse, don't reconstruct** — call `start()` again on the same handle for a
  new deadline window instead of constructing a fresh `Timeout`.

## Tests

- [`tests/guides.test.ts`](../tests/guides.test.ts) — the `## Surface` ↔
  `src/core` bijection over value and type exports, the `TimeoutInterface` ↔
  `Timeout` method bijection, and the equality gate: every `Summary` cell
  against its declaration's description paragraph, the titled fence against the
  `@example` block of that title (pinned so the titled pair cannot be retired
  silently), and the README pitch against this guide's tagline. It also runs the
  flagship fences and asserts the values their comments claim.
- [`tests/src/core/Timeout.test.ts`](../tests/src/core/Timeout.test.ts) —
  public-constructor integration, real expiry / clear / replacement / churn
  behavior, signal identity and derived expiry, the `TimeoutError` expiry reason
  for an explicit and a generated `id` and after a restart, and the intentional
  parent-clear lifecycle.
- [`tests/src/core/errors.test.ts`](../tests/src/core/errors.test.ts) —
  `TimeoutError` construction, its frozen context copy, cause forwarding, and
  brand stamp, and `isTimeoutError` recognition: a subclass, a second source
  copy in both directions, and refusals of a plain `Error`, a plain object coded
  `'expire'`, `undefined`, an unbranded look-alike, a native `DOMException`, a
  transparent proxy, a self-branded plain object, recoded and reshaped genuine
  errors, a revoked proxy, and a throwing getter.
- [`tests/distribution.test.ts`](../tests/distribution.test.ts) — the packed
  package installed into a scratch consumer, including `isTimeoutError`
  recognizing errors and expiry reasons across the ESM entry, the CommonJS
  entry, and a copied installation.
- [`tests/src/core/helpers.test.ts`](../tests/src/core/helpers.test.ts) — fresh
  normalized copies, omitted optional keys, exactly-once property reads, hostile
  getter containment, duration boundaries, and exact structured errors.
- [`tests/src/core/validators.test.ts`](../tests/src/core/validators.test.ts) —
  total duration and native-signal validation, including spoofed values and a
  revoked proxy.
- [`tests/src/core/factories.test.ts`](../tests/src/core/factories.test.ts) —
  `createTimeout` returns a working `TimeoutInterface` and preserves the strict
  construction boundary.

## See also

- [`AGENTS.md`](../AGENTS.md) — the rules, including the documentation contract
  and the fixed lifecycle meanings of `start` and `clear`.
- [`contract.md`](contract.md) — the mirrored guide for `@orkestrel/contract`,
  the source of the validation primitives and `ContractError` used at the
  construction boundary.
- [`guide.md`](guide.md) — the mirrored guide for `@orkestrel/guide`, the
  devDependency powering this repo's guides-parity test suite.
- [`README.md`](README.md) — the guides index.
