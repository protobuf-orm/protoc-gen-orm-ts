/**
 * The README's example of the runtime.
 *
 * Every `ts` block under "The runtime" is in this file line for line,
 * which the last test checks, so what a reader copies has been compiled and
 * run.
 */

import { readFileSync } from 'node:fs'

import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'

import { Queries } from '@protobuf-orm/runtime/query'

import { CatalogService } from './gen/fixture/catalog_pb.js'
import { ItemService } from './gen/fixture/fixture_svc.g_pb.js'

import { Shelf } from './gen/entities.g.js'
import { newId } from './id.js'
import { Server, tick, until } from './server.js'

import { create } from '@bufbuild/protobuf'
import { timestampFromDate } from '@bufbuild/protobuf/wkt'
import { entityMap, keyOf, patchOf, picks, refOf, uuid } from '@protobuf-orm/runtime'
import { digest, Store } from '@protobuf-orm/runtime/store'
import { deleteOtherDisks, openDisk } from '@protobuf-orm/runtime/store/idb'

import { entities, Item } from './gen/entities.g.js'
import { ItemSchema, type Item as ItemMessage } from './gen/fixture/fixture_pb.js'
import { ItemPatchRequestSchema, ItemSelectSchema } from './gen/fixture/fixture_svc.g_pb.js'

const id = uuid.bytes('6f1c1f0e-3f52-4a57-9d0b-0c1f3c1b7a11')!
const item = create(ItemSchema, {
	id,
	name: 'saw',
	keeper: 'ann',
	dateUpdated: timestampFromDate(new Date('2026-01-01T00:00:00Z')),
})

const token = 'a credential'

it('names and patches a row', () => {
	const key = keyOf(Item, item) // '6f1c1f0e3f524a579d0b0c1f3c1b7a11'
	const ref = refOf(Item, item) // an ItemRef: { key: { case: 'id', value: id } }
	const same = picks(Item, ref, item, entityMap(entities)) // true

	// An ItemPatchRequest: the ref, the new name, `binNull`, and the version `item`
	// holds, so that the server refuses it if the row has moved since.
	const patch = patchOf(Item, ItemPatchRequestSchema, item, { name: 'hand saw' }, { clear: ['bin'] })

	expect(key).toBe('6f1c1f0e3f524a579d0b0c1f3c1b7a11')
	expect(ref).toMatchObject({ $typeName: 'fixture.ItemRef', key: { case: 'id', value: id } })
	expect(same).toBe(true)
	expect(patch).toMatchObject({ ref, name: 'hand saw', binNull: true, dateUpdated: item.dateUpdated })
})

it('holds rows', async () => {
	const store = Store.open(entities, { name: 'workshop', identity: await digest(token) })
	const stop = store.subscribe([store.rowKey(Item.typeName, id)], () => console.log('the item changed'))

	// The reply to a request with no select is the whole row.
	store.put(Item.typeName, item)

	// The reply to one with a select is written as what was asked for.
	const select = create(ItemSelectSchema, { name: true, dateUpdated: true })
	const reply = create(ItemSchema, { id, name: 'hand saw', dateUpdated: timestampFromDate(new Date()) })
	store.answer(Item.typeName, { schema: ItemSelectSchema, select }, reply)

	const held = store.get<ItemMessage>(Item.typeName, id)
	held?.name // 'hand saw'
	held?.keeper // 'ann', which the select did not ask for

	stop()

	expect(held?.name).toBe('hand saw')
	expect(held?.keeper).toBe('ann')
})

it('comes back from the mirror', async () => {
	const at = { name: 'workshop', identity: await digest(token), prefix: 'acme' }
	const store = Store.open(entities, { ...at, disk: await openDisk(entities, at) })
	await store.hydrate() // the rows the last page held
	void deleteOtherDisks(at) // what other callers left in this browser

	store.put(Item.typeName, item) // written to the mirror behind this call
	await store.close() // once the mirror has it; `store.forget()` first, to sign out

	expect((await indexedDB.databases()).map((v) => v.name)).toEqual([`acme/workshop:${at.identity}`])

	const next = Store.open(entities, { ...at, disk: await openDisk(entities, at) })
	await next.hydrate()
	expect(next.get<ItemMessage>(Item.typeName, id)?.name).toBe('saw')
	await next.close()
})

it('asks, writes, and keeps a write', async () => {
	const server = new Server()
	const { transport } = server
	const store = Store.open(entities, { name: 'workshop', identity: await digest(token) })
	const on = server.put(Shelf, { name: 'tools' }) as unknown as { id: Uint8Array<ArrayBuffer> }
	const shelf = { key: { case: 'id' as const, value: on.id } }
	const other = newId()
	server.put(Item, { ...item })
	vi.spyOn(console, 'log').mockImplementation(() => {})

	const queries = new Queries(store, transport)

	// One entry for one question, however many ask it, drawn for as long as anybody subscribes.
	const list = () => queries.get(CatalogService.method.list, {})
	const stop = queries.subscribe(list().key, () => console.log(list().state, list().data?.items))

	// The answer is put in the store, and the lists of items are read again.
	await queries.call(ItemService.method.patch, { ref: { key: { case: 'id', value: id } }, name: 'hand saw', dateUpdatedForce: true })

	// Kept, on disk where the store has a mirror, and sent once there is a network.
	await queries.send(ItemService.method.add, { id: other, name: 'plane', shelf })
	queries.writes() // each is 'waiting', or 'refused' with the error

	await until(() => list().data?.items.length === 2)
	expect(list().data?.items.map((v) => v.name)).toEqual(['hand saw', 'plane'])
	expect(console.log).toHaveBeenCalled()

	stop()
	queries.close()
	vi.restoreAllMocks()
})

it('says why a write was made, and follows a stream', async () => {
	const server = new Server()
	const { transport } = server
	const store = Store.open<string>(entities, { name: 'workshop', identity: await digest(token) })
	const row = server.put(Item, { ...item }) as ItemMessage

	let push = (_: ItemMessage): void => {}
	async function* changes(signal: { readonly aborted: boolean }, onOpen: () => void): AsyncIterable<ItemMessage> {
		onOpen()
		while (!signal.aborted) yield await new Promise<ItemMessage>((ok) => (push = ok))
	}

	const queries = new Queries(store, transport, {
		context: {
			// What a caller may say of a write, and what is kept of it.
			meta: (said: { reason: string } | undefined) => said?.reason,
			headers: (call) => (call.kind === 'write' && call.meta !== undefined ? { 'x-reason': call.meta } : {}),
		},
		live: {
			// A list is watched by whatever this server has for it. A change is the whole row, or none for one that is gone.
			source: ({ method }) =>
				method !== CatalogService.method.list ? undefined : {
					async *open({ signal, onOpen }) {
						for await (const row of changes(signal, onOpen)) yield [{ typeName: Item.typeName, key: row.id, value: row }]
					},
				},
		},
	})

	const list = () => queries.get(CatalogService.method.list, {})
	queries.subscribe(list().key, () => {})
	await until(() => list().state === 'ok')
	await tick(5)
	push(server.set(Item, row, { name: 'hand saw' }) as ItemMessage)
	await until(() => list().data?.items[0]?.name === 'hand saw')
	expect(list().live).toBe(true)

	await queries.call(ItemService.method.erase, { key: { case: 'id', value: id } }, { reason: 'broken' })

	expect(server.way.heads[server.way.calls.indexOf('Erase')]).toMatchObject({ 'x-reason': 'broken' })
	expect(list().data?.items).toEqual([])
	queries.close()
})

it('is what the README shows', () => {
	const lines = (s: string): string => `\n${s.split('\n').map((v) => v.trim()).join('\n')}\n`

	const here = lines(readFileSync(new URL(import.meta.url), 'utf8'))
	const runtime = readFileSync(new URL('../../README.md', import.meta.url), 'utf8').split('\n## The runtime\n')[1] ?? ''
	const blocks = [...runtime.matchAll(/^```ts\n(.*?)\n```$/gms)].map((m) => m[1]!)

	expect(blocks).toHaveLength(8)
	for (const block of blocks) expect(here).toContain(lines(block))
})
