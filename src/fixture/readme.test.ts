/**
 * The README's example of the runtime.
 *
 * Every TypeScript block under "The runtime" is in this file line for line,
 * which the last test checks, so what a reader copies has been compiled and
 * run.
 */

import { readFileSync } from 'node:fs'

import 'fake-indexeddb/auto'
import { expect, it } from 'vitest'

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

it('is what the README shows', () => {
	const lines = (s: string): string => `\n${s.split('\n').map((v) => v.trim()).join('\n')}\n`

	const here = lines(readFileSync(new URL(import.meta.url), 'utf8'))
	const runtime = readFileSync(new URL('../../README.md', import.meta.url), 'utf8').split('\n## The runtime\n')[1] ?? ''
	const blocks = [...runtime.matchAll(/^```ts\n(.*?)\n```$/gms)].map((m) => m[1]!)

	expect(blocks).toHaveLength(4)
	for (const block of blocks) expect(here).toContain(lines(block))
})
