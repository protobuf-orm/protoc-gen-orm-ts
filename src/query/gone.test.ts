/**
 * What a drawn answer holds of a row that is gone, for an entity with a version
 * and for one without: nothing, whoever said so and however the row was asked
 * for.
 */

import { create, createFileRegistry, type DescMethodUnary, type Message } from '@bufbuild/protobuf'
import { FileDescriptorProtoSchema } from '@bufbuild/protobuf/wkt'
import { createRouterTransport } from '@connectrpc/connect'
import { describe, expect, it } from 'vitest'

import { until } from '../fixture/server.js'
import type { EntityDesc } from '../desc.js'
import { Store } from '../store/index.js'
import { Queries } from './index.js'

// Two entities that differ in the one thing that is asked about, with a method
// that answers a set of each.
const bytes = { type: 12, label: 1 } as const
const text = { type: 9, label: 1 } as const
const entity = (name: string, version: boolean) => [
	{
		name,
		field: [{ name: 'id', number: 1, ...bytes }, { name: 'name', number: 2, ...text }, ...(version ? [{ name: 'rev', number: 3, type: 3, label: 1 } as const] : [])],
	},
	{ name: `${name}Ref`, field: [{ name: 'id', number: 1, ...bytes, oneofIndex: 0 }], oneofDecl: [{ name: 'key' }] },
	{ name: `${name}GetRequest`, field: [{ name: 'ref', number: 1, type: 11, typeName: `.t.${name}Ref`, label: 1 } as const] },
	{ name: `${name}ListResponse`, field: [{ name: 'items', number: 1, type: 11, typeName: `.t.${name}`, label: 3 } as const] },
]
const service = (name: string) => ({
	name: `${name}Service`,
	method: [
		{ name: 'Get', inputType: `.t.${name}GetRequest`, outputType: `.t.${name}` },
		{ name: 'Erase', inputType: `.t.${name}Ref`, outputType: '.t.Done' },
		{ name: 'List', inputType: '.t.Done', outputType: `.t.${name}ListResponse` },
	],
})
const registry = createFileRegistry(
	create(FileDescriptorProtoSchema, {
		name: 't.proto',
		package: 't',
		syntax: 'proto3',
		messageType: [...entity('Plain', false), ...entity('Dated', true), { name: 'Done' }],
		service: [service('Plain'), service('Dated')],
	}),
	() => undefined,
)
const declared = (name: string, version?: string): EntityDesc => ({
	typeName: `t.${name}`,
	schema: registry.getMessage(`t.${name}`)!,
	key: 'id',
	...(version === undefined ? {} : { version }),
	ref: registry.getMessage(`t.${name}Ref`)!,
	service: registry.getService(`t.${name}Service`)!,
})
const entities = [declared('Plain'), declared('Dated', 'rev')]

const id = new Uint8Array(16).fill(3)
const erase = { key: { case: 'id', value: id } } as never

async function page(desc: EntityDesc) {
	let there = true
	let gate = Promise.resolve()
	const calls: string[] = []
	const row = () => ({ id, name: 'one', ...(desc.version === undefined ? {} : { rev: 1n }) })
	const over = createRouterTransport((r) =>
		r.service(desc.service!, {
			get: () => (calls.push('Get'), row()),
			list: async () => {
				calls.push('List')
				await gate

				return { items: there ? [row()] : [] }
			},
			erase: () => (calls.push('Erase'), (there = false), {}),
		} as never),
	)
	const store = Store.open(entities.map((v) => (v.typeName === desc.typeName ? desc : v)), { name: 'gone', identity: 'me' })
	const q = new Queries(store, over)
	const method = (name: string) => desc.service!.method[name] as DescMethodUnary
	const get = () => q.get(method('get'), { ref: erase } as never)
	const list = () => q.get(method('list'), {} as never)
	const see = () => ({
		stored: store.row(desc.typeName, id) !== undefined,
		get: (get().data as (Message & { name: string }) | undefined)?.name,
		list: (list().data as (Message & { items: { name: string }[] }) | undefined)?.items.map((v) => v.name),
	})
	for (const e of [get(), list()]) q.subscribe(e.key, () => {})
	await until(() => get().state === 'ok' && list().state === 'ok')
	expect(see()).toEqual({ stored: true, get: 'one', list: ['one'] })
	calls.length = 0

	return { store, q, see, calls, erase: method('erase'), hold: (v: Promise<void>) => (gate = v) }
}

const GONE = { stored: false, get: undefined, list: [] }

describe.each(entities.map((v) => [v.version === undefined ? 'no version' : 'a version', v] as const))('a row of an entity with %s', (_, desc) => {
	it('erased by a call is gone at once, before the lists are read again and after', async () => {
		const p = await page(desc)
		let open = (): void => {}
		p.hold(new Promise((ok) => (open = ok)))
		await p.q.call(p.erase, erase)
		expect(p.see()).toEqual(GONE)

		open()
		await until(() => p.calls.join() === 'Erase,List')
		expect(p.see()).toEqual(GONE)
	})

	it('erased by a call that reads nothing again is gone', async () => {
		const p = await page(desc)
		await p.q.call(p.erase, erase, { revalidate: false })
		expect(p.see()).toEqual(GONE)
		expect(p.calls).toEqual(['Erase'])
	})

	it('erased by a write that was kept is gone', async () => {
		const p = await page(desc)
		await p.q.send(p.erase, erase)
		await p.q.flush()
		expect(p.see()).toEqual(GONE)
	})

	it('erased by its key is read again where its declaration has no reference to read that by', async () => {
		const { ref: _, ...bare } = desc
		const p = await page(bare)
		await p.q.call(p.erase, erase)
		await until(() => p.see().list?.length === 0)
		expect(p.calls.sort()).toEqual(['Erase', 'Get', 'List'])
	})

	it('said to be gone to the store is gone', async () => {
		const p = await page(desc)
		p.store.apply(desc.typeName, [{ key: id }])
		expect(p.see()).toEqual(GONE)
	})

	it('is gone with its caller', async () => {
		const p = await page(desc)
		await p.store.forget()
		expect(p.see()).toEqual(GONE)
	})
})
