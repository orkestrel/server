// Traces: src/server/Server.ts:290-390
// Traces: src/server/Server.ts:600-665

interface ServerLifecycleTeardownState {
	gen: 0 | 1 | 2
	status: 'idle' | 'starting' | 'listening' | 'stopping' | 'stopped'
	httpGen: 0 | 1 | 2
	listenCatchGen: 0 | 1 | 2
	stopGen: 0 | 1 | 2
	stopPhase: 'none' | 'emitStop' | 'draining' | 'closing'
	resetAtStatus: 'none' | 'idle' | 'starting' | 'listening' | 'stopping' | 'stopped'
	drainStartAtStatus: 'none' | 'idle' | 'starting' | 'listening' | 'stopping' | 'stopped'
	drainEmitAtStatus: 'none' | 'idle' | 'starting' | 'listening' | 'stopping' | 'stopped'
	closeClearedStatus: 'none' | 'idle' | 'starting' | 'listening' | 'stopping' | 'stopped'
}

const state: ServerLifecycleTeardownState = {
	gen: 0,
	status: 'idle',
	httpGen: 0,
	listenCatchGen: 0,
	stopGen: 0,
	stopPhase: 'none',
	resetAtStatus: 'none',
	drainStartAtStatus: 'none',
	drainEmitAtStatus: 'none',
	closeClearedStatus: 'none',
}

export function start(): void {
	if (state.status !== 'idle' && state.status !== 'stopped') return
	if (state.gen >= 2) return
	const next: 1 | 2 = state.gen === 0 ? 1 : 2
	state.gen = next
	state.httpGen = next
	state.status = 'starting'
}

export function listenSucceed(): void {
	if (state.status !== 'starting' || state.listenCatchGen === state.gen) return
	state.status = 'listening'
}

export function listenFailEnterCatch(): void {
	if (state.status !== 'starting' || state.listenCatchGen !== 0) return
	state.listenCatchGen = state.gen
}

export function listenCatchFinishClose(): void {
	if (state.listenCatchGen === 0) return
	if (state.status === 'starting' && state.httpGen === state.listenCatchGen) {
		state.resetAtStatus = state.status
		state.httpGen = 0
		state.status = 'idle'
	}
	state.listenCatchGen = 0
}

export function stopBegin(): void {
	if (state.status !== 'listening' || state.stopPhase !== 'none') return
	state.status = 'stopping'
	state.stopGen = state.gen
	state.stopPhase = 'emitStop'
}

export function stopAfterEmit(): void {
	if (state.stopPhase !== 'emitStop') return
	if (state.status !== 'stopping' || state.httpGen !== state.stopGen) {
		state.stopGen = 0
		state.stopPhase = 'none'
		return
	}
	state.drainStartAtStatus = state.status
	state.stopPhase = 'draining'
}

export function stopFinishDrain(): void {
	if (state.stopPhase !== 'draining') return
	if (state.status !== 'stopping' || state.httpGen !== state.stopGen) {
		state.stopGen = 0
		state.stopPhase = 'none'
		return
	}
	state.drainEmitAtStatus = state.status
	state.stopPhase = 'closing'
}

export function stopFinishClose(): void {
	if (state.stopPhase !== 'closing') return
	if (state.status === 'stopping' && state.httpGen === state.stopGen) {
		state.closeClearedStatus = state.status
		state.httpGen = 0
		state.status = 'stopped'
	}
	state.stopGen = 0
	state.stopPhase = 'none'
}

export function destroy(): void {
	if (state.status === 'stopped' && state.httpGen === 0) return
	state.status = 'stopped'
	state.httpGen = 0
}

export function destroyedNeverRevertsToIdle(): boolean {
	return state.resetAtStatus !== 'stopped'
}

export function noDrainStartedAfterDestroy(): boolean {
	return state.drainStartAtStatus !== 'stopped'
}

export function noDrainEmitAfterDestroy(): boolean {
	return state.drainEmitAtStatus !== 'stopped'
}

export function staleStopNeverClobbersRestart(): boolean {
	return state.closeClearedStatus !== 'listening' && state.closeClearedStatus !== 'starting'
}

export function listeningHasActiveHttp(): boolean {
	return state.status !== 'listening' || state.httpGen > 0
}
