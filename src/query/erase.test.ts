/**
 * A row that is erased, by whatever names it, and a `Get` that finds none.
 *
 * `Erase` answers whether it erased and not what, so which row to stop drawing
 * is read off the request. What is checked is what is drawn before anything is
 * read again, and which calls are made after.
 */

import { create, type MessageInitShape } from '@bufbuild/protobuf'
import { Code, ConnectError, type Transport } from '@connectrpc/connect'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { entities, Item, Shelf } from '../fixture/gen/entities.g.js'
import { CatalogService } from '../fixture/gen/fixture/catalog_pb.js'
import type { Item as ItemMsg, Shelf as ShelfMsg } from '../fixture/gen/fixture/fixture_pb.js'
import { ItemService, ShelfService, ItemGetRequestSchema, type ItemRefSchema } from '../fixture/gen/fixture/fixture_svc.g_pb.js'
import { Server, tick, until } from '../fixture/server.js'
import { Store } from '../store/index.js'
import { Queries, type Entry } from './index.js'

type ItemRef = MessageInitShape<typeof ItemRefSchema>
type Select = MessageInitShape<typeof ItemGetRequestSchema>['select']

const { get, erase } = ItemService.method
const { list } = CatalogService.method

let server: Server
let store: Store
let queries: Queries
let shelf: ShelfMsg
let saw: ItemMsg
let n = 0

/** What a call waits for before its answer is told; settled unless a test holds it. */
let gate: Promise<void>
const transport: Transport = {
	unary: async (...args) => {
		const got = server.transport.unary(...args)
		await Promise.all([got.catch(() => {}), gate])

		return got
	},
	stream: () => Promise.reject(new Error('this server streams nothing')),
}

beforeEach(() => {
	server = new Server()
	gate = Promise.resolve()
	shelf = server.put(Shelf, { name: 'tools' }) as ShelfMsg
	saw = added('saw', { serial: 's-1' })
	store = Store.open(entities, { name: 'erase', identity: `t${n++}` })
	queries = new Queries(store, transport)
})
afterEach(() => queries.close())

function added(name: string, more: Record<string, unknown> = {}): ItemMsg {
	return server.put(Item, { name, shelf: { id: shelf.id }, ...more }) as ItemMsg
}

const byId = (v: { id: Uint8Array }) => ({ key: { case: 'id' as const, value: v.id as Uint8Array<ArrayBuffer> } })
const bySerial = (value: string) => ({ key: { case: 'serial' as const, value } })
const byName = (name: string, at: ReturnType<typeof byId> | { key: { case: 'name'; value: string } }) => ({
	key: { case: 'name' as const, value: { name, shelf: at } },
})

/** drawn draws a query until it is answered, goes on drawing it, and answers with what it is now. */
async function drawn<T>(now: () => Entry<T & never>): Promise<() => Entry<T & never>> {
	queries.subscribe(now().key, () => {})
	await until(() => now().state === 'ok')

	return now
}
const one = (ref: ItemRef, select?: Select) => drawn(() => queries.get(get, { ref, ...(select === undefined ? {} : { select }) }) as never) as Promise<() => Entry<ItemMsg>>
const all = () => drawn(() => queries.get(list, {}) as never) as Promise<() => Entry<ItemMsg & { items: ItemMsg[] }>>
const names = (now: () => Entry<ItemMsg & { items: ItemMsg[] }>) => now().data?.items.map((v) => v.name)

/** erased erases by a call, or by a write that is kept and then sent. */
async function erased(how: 'call' | 'send', ref: ItemRef): Promise<void> {
	if (how === 'call') await queries.call(erase, ref)
	else {
		await queries.send(erase, ref)
		await queries.flush()
	}
}

/** asking is the `Get` of a row, for `forget`. */
const asking = (ref: ItemRef) => create(ItemGetRequestSchema, { ref })

/** calls is what is sent from now on. */
function calls(): string[] {
	return (server.way.calls = [])
}

describe.each(['call', 'send'] as const)('a row erased by a %s', (how) => {
	const refs: Record<string, () => ItemRef> = {
		'its key': () => byId(saw),
		'a unique field': () => bySerial('s-1'),
		'a unique index': () => byName('saw', byId(shelf)),
	}

	describe.each(Object.keys(refs))('by %s', (by) => {
		it.each(Object.keys(refs))('is gone at once from a Get by %s, and from the store', async (drawnBy) => {
			const now = await one(refs[drawnBy]!())
			const listed = await all()
			const sent = calls()
			let open = (): void => {}

			// Nothing read after the erase is answered until the end.
			const was = transport.unary
			transport.unary = async (method, ...rest) => {
				if (method.name !== 'Erase') gate = new Promise((ok) => (open = ok))

				return was(method, ...rest)
			}
			try {
				await erased(how, refs[by]!())
				expect(now()).toMatchObject({ state: 'ok', data: undefined })
				expect(names(listed)).toEqual([])
				expect(store.row(Item.typeName, saw.id)).toBeUndefined()
			} finally {
				transport.unary = was
			}

			open()
			await tick(20)
			expect(now().data).toBeUndefined()
			expect(sent).toEqual(['Erase', 'List'])
		})
	})

	it('by an index over a neighbour the store has, named by its own unique field', async () => {
		const now = await one(byId(saw))
		await queries.call(ShelfService.method.patch, { ref: byId(shelf), labels: { a: 'b' } })
		const sent = calls()
		await erased(how, byName('saw', { key: { case: 'name', value: 'tools' } }))
		expect(now().data).toBeUndefined()
		expect(sent).toEqual(['Erase'])
	})

	it('that the store cannot pick out goes when what draws one is read again', async () => {
		// Held without its serial, so nothing here says that it is the one.
		const now = await one(byId(saw), { name: true })
		const other = await one(byId(added('axe')))
		const sent = calls()
		await erased(how, bySerial('s-1'))
		await until(() => now().state === 'error')
		expect(now()).toMatchObject({ error: { code: Code.NotFound }, data: undefined })
		expect(store.row(Item.typeName, saw.id)).toBeUndefined()
		expect(store.blob(now().key), 'the answer kept for the next page').toBeUndefined()
		expect(other().data?.name).toBe('axe')
		expect(sent).toEqual(['Erase', 'Get', 'Get'])
	})

	it('under a name two held rows have is told by the server, and no row is guessed at', async () => {
		const now = await one(byId(saw))

		// Somebody gave the name to another, and this side heard only the half.
		server.set(Item, saw, { serial: 's-2' })
		const axe = await one(byId(added('axe', { serial: 's-1' })))
		expect(store.all(Item.typeName).map((v) => v['serial'])).toEqual(['s-1', 's-1'])

		await erased(how, bySerial('s-1'))
		expect([now().data?.name, axe().data?.name]).toEqual(['saw', 'axe'])
		await until(() => axe().state === 'error' && now().data?.serial === 's-2')
		expect([now().data?.name, axe().data]).toEqual(['saw', undefined])
	})

	it('under a name nobody has by now is not the row held under it', async () => {
		const now = await one(byId(saw))
		server.set(Item, saw, { serial: 's-2' })
		await erased(how, bySerial('s-1'))
		expect(now().data?.name).toBe('saw')
		await until(() => now().data?.serial === 's-2')
		expect(server.row(Item, store.all(Item.typeName)[0]!['id'] as string)).toBeDefined()
	})

	it('is not another of the same name elsewhere', async () => {
		const other = server.put(Shelf, { name: 'attic' }) as ShelfMsg
		const now = await one(byId(added('saw', { shelf: { id: other.id } })))
		const mine = await one(byId(saw))
		await erased(how, byName('saw', byId(shelf)))
		expect([mine().data, now().data?.name]).toEqual([undefined, 'saw'])
	})
})

describe('an erase that is to read nothing again', () => {
	it('does not, whether or not the row was picked out', async () => {
		const now = await one(byId(saw), { name: true })
		const sent = calls()
		await queries.call(erase, bySerial('s-1'), { revalidate: false })
		await tick(20)
		expect(sent).toEqual(['Erase'])
		expect(now().data?.name).toBe('saw')
	})
})

describe('a Get that finds no such row', () => {
	it('draws none, and by its key takes the row from everywhere', async () => {
		const now = await one(byId(saw))
		const other = await one(bySerial('s-1'))
		const listed = await all()
		expect(store.blob(now().key)).toBeDefined()
		server.drop(Item, saw)

		queries.forget(get, asking(byId(saw)))
		await until(() => now().state === 'error')
		expect(now()).toMatchObject({ error: { code: Code.NotFound }, data: undefined })
		expect(store.blob(now().key)).toBeUndefined()
		expect(store.row(Item.typeName, saw.id)).toBeUndefined()
		expect([other().data, names(listed)]).toEqual([undefined, []])

		// And draws it again when there is one again.
		server.put(Item, { ...saw })
		queries.forget(get, asking(byId(saw)))
		await until(() => now().state === 'ok')
		expect(now().data?.name).toBe('saw')
	})

	it('by another name draws none, and leaves the row to who has it by its key', async () => {
		const now = await one(bySerial('s-1'))
		const other = await one(byId(saw))
		server.set(Item, saw, { serial: 's-2' })
		queries.forget(get, asking(bySerial('s-1')))
		await until(() => now().state === 'error')
		expect([now().data, other().data?.name]).toEqual([undefined, 'saw'])
	})

	it('leaves a row that was written while it was asked', async () => {
		const now = await one(byId(saw))
		const listed = await all()
		server.drop(Item, saw)
		let open = (): void => {}
		gate = new Promise((ok) => (open = ok))
		queries.forget(get, asking(byId(saw)))
		await tick(5)
		store.put(Item.typeName, server.put(Item, { ...saw, name: 'new' }))
		open()
		await until(() => now().state === 'error')
		expect(names(listed)).toEqual(['new'])
	})

	it('is not one that failed otherwise, nor another read refused the same', async () => {
		const now = await one(byId(saw))
		const listed = await all()
		server.way.refusals = [new ConnectError('down', Code.Unavailable), new ConnectError('no shelf', Code.NotFound)]
		queries.forget(get)
		queries.forget(list)
		await until(() => now().state === 'error' && listed().state === 'error')
		expect([now().data?.name, names(listed)]).toEqual(['saw', ['saw']])
	})
})
