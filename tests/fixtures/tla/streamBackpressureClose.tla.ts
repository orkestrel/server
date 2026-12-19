// Traces: src/server/Stream.ts:102-181

interface StreamBackpressureCloseState {
	attached: boolean
	closed: boolean
	queued: number
	drainParked: boolean
	controllerClosedCount: number
	enqueuedWhenClosed: boolean
}

const state: StreamBackpressureCloseState = {
	attached: false,
	closed: false,
	queued: 0,
	drainParked: false,
	controllerClosedCount: 0,
	enqueuedWhenClosed: false,
}

export function attach(): void {
	if (state.attached) return
	state.attached = true
	state.queued = 1
}

export function writeEvent(): void {
	if (state.closed || !state.attached) return
	if (state.queued >= 2) return
	state.enqueuedWhenClosed = state.closed
	state.queued = state.queued + 1
}

export function commentWrite(): void {
	if (state.closed || !state.attached) return
	if (state.queued >= 2) return
	state.queued = state.queued + 1
}

export function callDrain(): void {
	if (state.closed || (state.attached && state.queued < 2)) return
	state.drainParked = true
}

export function consumerPull(): void {
	if (!state.attached || state.closed || state.queued === 0) return
	state.queued = state.queued - 1
	if (state.queued < 2) {
		state.drainParked = false
	}
}

export function producerEnd(): void {
	if (state.closed) return
	state.closed = true
	if (state.attached) {
		state.controllerClosedCount = state.controllerClosedCount + 1
	}
	state.drainParked = false
}

export function consumerCancel(): void {
	if (state.closed) return
	state.closed = true
	state.drainParked = false
}

export function noWriteEnqueuedAfterClose(): boolean {
	return !state.enqueuedWhenClosed
}

export function drainSettledWhenClosed(): boolean {
	return !state.closed || !state.drainParked
}

export function noDoubleCloseController(): boolean {
	return state.controllerClosedCount <= 1
}
