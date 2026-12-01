import type { DistributionCase } from './setupDistribution.js'
import { cpSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
	buildDistributionCases,
	createDistributionSuite,
	readDistributionOutput,
	runDistributionNode,
	writeDistributionFile,
} from './setupDistribution.js'

const DISTRIBUTION_SUITE = createDistributionSuite()

describe('installed package consumer', () => {
	const cases = buildDistributionCases(DISTRIBUTION_SUITE).map(
		(row): readonly [string, DistributionCase] => [row.label, row],
	)

	beforeAll(() => DISTRIBUTION_SUITE.start())

	afterAll(() => DISTRIBUTION_SUITE.destroy())

	it.for(cases)('proves the package %s', async ([, row], context) => {
		const observation = await row.observe(context)
		expect(observation.actual).toStrictEqual(observation.expected)
	})

	it('publishes no browser face this proof cannot drive [requires the registry]', (context) => {
		const faces = DISTRIBUTION_SUITE.read(context).entries.filter((entry) => entry.browsable)
		expect(faces.map((entry) => entry.subpath)).toStrictEqual([])
	})

	it('recognizes branded errors across independent installed copies and module formats', (context) => {
		const stage = DISTRIBUTION_SUITE.read(context)
		const copy = join(stage.consumer, 'server-copy')
		cpSync(stage.installed, copy, { recursive: true })
		const driver = join(stage.consumer, 'server-errors.mjs')
		writeDistributionFile(
			driver,
			`import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const copy = process.argv[2]
const modules = [
	await import('@orkestrel/server'),
	require('@orkestrel/server'),
	await import(pathToFileURL(join(copy, 'dist/src/server/index.js')).href),
	require(join(copy, 'dist/src/server/index.cjs')),
]
for (const [name, guard, brand, args] of [
	['HTTPError', 'isHTTPError', 'HTTP_ERROR_BRAND', [404, 'missing']],
	['ContentTooLargeError', 'isContentTooLargeError', 'CONTENT_TOO_LARGE_ERROR_BRAND', [1024]],
	['ServerError', 'isServerError', 'SERVER_ERROR_BRAND', ['STATUS', 'refused']],
	['ServerError', 'isServerError', 'SERVER_ERROR_BRAND', ['SECRET', 'refused']],
]) {
	assert.equal(new Set(modules.map((module) => module[name])).size, modules.length)
	for (const origin of modules) {
		const error = new origin[name](...args)
		const descriptor = Object.getOwnPropertyDescriptor(error, origin[brand])
		assert.equal(descriptor.value, error)
		assert.equal(descriptor.enumerable, false)
		assert.equal(descriptor.writable, false)
		const Subclass = class extends origin[name] {}
		const subclass = new Subclass(...args)
		subclass.name = 'ConsumerError'
		const lookalike = Object.assign(new Error('lookalike'), { code: error.code, status: error.status })
		const branded = {}
		Object.defineProperty(branded, origin[brand], { value: branded })
		for (const reader of modules) {
			assert.equal(reader[guard](error), true)
			assert.equal(reader[guard](subclass), true)
			assert.equal(reader[guard](lookalike), false)
			assert.equal(reader[guard](new Proxy(error, {})), false)
			assert.equal(reader[guard](branded), false)
			error.context = () => undefined
			assert.equal(reader[guard](error), true)
			error.context = new (class Context {})()
			assert.equal(reader[guard](error), true)
			error.context = 1
			assert.equal(reader[guard](error), false)
			delete error.context
		}
	}
}
`,
		)
		const result = runDistributionNode([driver, copy], stage.consumer)
		expect(readDistributionOutput(result)).toBe('')
		expect(result.status).toBe(0)
	})
})
