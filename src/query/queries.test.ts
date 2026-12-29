/**
 * The query layer, over a server in this process.
 *
 * What is worth checking here is the claim the whole layer exists for: a
 * component draws a row, this knows it drew that row because the call went
 * through it, and when the row changes everything drawing it is told -- with
 * nothing declared anywhere. So the assertions are about **who was told**, and
 * about which calls were made, and not about what a request looks like.
 */

import { create, createFileRegistry, type DescMessage, type DescMethodUnary, type Message, type MessageInitShape } from '@bufbuild/protobuf'
import { FileDescriptorProtoSchema, timestampFromDate, type Timestamp } from '@bufbuild/protobuf/wkt'
import { Code, ConnectError, createClient, createRouterTransport } from '@connectrpc/connect'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { Bin, entities, Item, Shelf } from '../fixture/gen/entities.g.js'
import { CatalogService } from '../fixture/gen/fixture/catalog_pb.js'
import type { Bin as BinMsg, Item as ItemMsg, Shelf as ShelfMsg } from '../fixture/gen/fixture/fixture_pb.js'
import { BinService, ItemService, type ItemPatchRequestSchema } from '../fixture/gen/fixture/fixture_svc.g_pb.js'
import { newId } from '../fixture/id.js'
import { Server, tick, until } from '../fixture/server.js'
import type { EntityDesc } from '../desc.js'
import { key, Store } from '../store/index.js'
import { keyOf, Queries, type CallContext, type LiveSource, type RowChange } from './index.js'

let server: Server
let store: Store
let queries: Queries
let shelf: ShelfMsg
let n = 0

const list = CatalogService.method.list
const ref = (v: { id: Uint8Array }) => ({ key: { case: 'id' as const, value: v.id as Uint8Array<ArrayBuffer> } })

beforeEach(() => {
	server = new Server()
	shelf = server.put(Shelf, { name: 'tools' }) as ShelfMsg
	store = Store.open(entities, { name: 'q', identity: `t${n++}` })
	queries = new Queries(store, server.transport, { live: server.live })
})
afterEach(() => queries.close())

/** added is an item somebody else made. */
function added(name: string, more: Record<string, unknown> = {}): ItemMsg {
	return server.put(Item, { name, shelf: { id: shelf.id }, ...more }) as ItemMsg
}

/** drawn draws a query until it is answered, and goes on drawing it. */
async function drawn<I extends DescMessage, O extends DescMessage>(
	method: DescMethodUnary<I, O>,
	input: MessageInitShape<I>,
	opts: { watch?: boolean } = { watch: false },
) {
	const now = () => queries.get(method, input, opts)
	const e = now()
	queries.subscribe(e.key, () => {})
	await until(() => now().state === 'ok')

	return now
}

const count = (name: string) => server.way.calls.filter((v) => v === name).length

describe('a query names the rows it drew', () => {
	it('answers, and puts what it carried in the store', async () => {
		const made = added('saw')

		expect(queries.get(list, { shelf: ref(shelf) }).state).toBe('pending')
		const now = await drawn(list, { shelf: ref(shelf) })
		expect(now().data?.items.map((v) => v.name)).toEqual(['saw'])

		// A row, not a reply: the store holds it by its key, which is what makes
		// it the same row when something else asks for it.
		expect(store.row(Item.typeName, made.id)).toMatchObject({ name: 'saw', shelf: key(shelf.id) })
	})

	it('asks once for the same question twice', () => {
		const a = queries.get(list, { shelf: ref(shelf) })

		// Built again, field by field, which is what a component re-rendering
		// does. The same question is the same entry.
		expect(queries.get(list, { shelf: ref(shelf) })).toBe(a)
	})

	it('tells two questions apart by what is in them', () => {
		const patch = (labels: Record<string, string>) => keyOf(shelfPatch, create(shelfPatch.input, { labels }))
		const shelfPatch = Shelf.service.method.patch
		expect(patch({ a: 'x', b: 'y' })).toBe(patch({ b: 'y', a: 'x' }))
		expect(patch({ a: 'x', b: 'y' })).not.toBe(patch({ 'a:"x",b': 'y' }))
		expect(patch({ a: 'x', b: 'y' })).not.toBe(patch({ 'a":"x","b': 'y' }))

		const add = Item.service.method.add
		const width = (v: number) => keyOf(add, create(add.input, { size: { width: v } }))
		expect(new Set([width(NaN), width(Infinity), width(-Infinity), width(0)]).size).toBe(4)
	})
})

describe('a row changing re-renders everything drawing it', () => {
	it('tells two queries about one row', async () => {
		const made = added('saw')

		// Two different questions whose answers both carry this row: the list it
		// is in, and the row itself. On a page these are two components.
		const one = await drawn(ItemService.method.get, { ref: ref(made) })
		const all = await drawn(list, { shelf: ref(shelf) }, {})
		await until(() => all().live === true)

		let toldList = 0
		let toldOne = 0
		queries.subscribe(all().key, () => toldList++)
		queries.subscribe(one().key, () => toldOne++)

		// Somebody else changes it, and the list's stream says so.
		server.set(Item, made, { name: 'hand saw' })
		await until(() => store.get<ItemMsg>(Item.typeName, made.id)?.name === 'hand saw')

		// Nothing here told either of them about the other. What did is that
		// both answers named the same row, and the change went into one store.
		expect(toldList).toBeGreaterThan(0)
		expect(toldOne).toBeGreaterThan(0)
		expect(all().data?.items[0]?.name).toBe('hand saw')
		expect(one().data?.name).toBe('hand saw')
	})
})

describe('a write lands where everything is reading', () => {
	it('stores what it answered with, without a stream bringing it back', async () => {
		const made = await queries.call(ItemService.method.add, { shelf: ref(shelf), name: 'saw' })
		expect(store.get<ItemMsg>(Item.typeName, made.id)?.name).toBe('saw')
	})

	it('grows a list somebody is drawing, one that came back empty too', async () => {
		const now = await drawn(list, { shelf: ref(shelf) })
		expect(now().data?.items).toEqual([])

		// The list is read again because the write touched an entity it answers
		// with a set of. Nothing declared that.
		await queries.call(ItemService.method.add, { shelf: ref(shelf), name: 'saw' })
		await until(() => now().data?.items.length === 1)
		expect(now().data?.items[0]?.name).toBe('saw')
		expect(count('List')).toBe(2)
	})

	it('does not read a single row again, whose set cannot change', async () => {
		const made = added('saw')
		await drawn(ItemService.method.get, { ref: ref(made) })
		await queries.call(ItemService.method.patch, { ref: ref(made), name: 'hand saw' })
		await tick(20)
		expect(server.way.calls).toEqual(['Get', 'Patch'])
	})

	it('does not read again for a write to another entity', async () => {
		await drawn(list, { shelf: ref(shelf) })
		await queries.call(BinService.method.add, { shelf: ref(shelf), name: 'b' })
		await tick(20)
		expect(count('List')).toBe(1)
	})

	it('does not read again for a write told not to', async () => {
		const now = await drawn(list, { shelf: ref(shelf) })
		const made = await queries.call(ItemService.method.add, { shelf: ref(shelf), name: 'saw' }, { revalidate: false })

		// The row is still stored -- absorbing the answer is not the part that
		// was turned off, and a caller writing in a loop still wants it.
		expect(store.row(Item.typeName, made.id)).toBeDefined()
		await tick(20)
		expect(now().data?.items).toHaveLength(0)
		expect(count('List')).toBe(1)
	})

	it('goes over another transport when it is told one, and lands the same', async () => {
		const now = await drawn(list, { shelf: ref(shelf) })
		await queries.call(ItemService.method.add, { shelf: ref(shelf), name: 'saw' }, { transport: server.direct })
		await until(() => now().data?.items.length === 1)
		expect(server.way.calls).toEqual(['List', 'List'])
	})

	it('takes a row erased by its key off the screen at once', async () => {
		const made = added('saw')
		const now = await drawn(list, { shelf: ref(shelf) })

		// The answer to an `Erase` says whether it erased and names no row, so
		// what says which row is gone is the request -- and it says it now
		// rather than a round trip from now.
		await queries.call(ItemService.method.erase, ref(made), { revalidate: false })
		expect(store.row(Item.typeName, made.id)).toBeUndefined()
		expect(now().data?.items).toHaveLength(0)
	})
})

describe('forget is how somebody says the world moved', () => {
	it('reads again, for a change nothing here could have known about', async () => {
		const now = await drawn(list, { shelf: ref(shelf) })
		added('saw')
		await tick(20)
		expect(now().data?.items).toHaveLength(0)

		queries.forget()
		await until(() => now().data?.items.length === 1)
	})

	it('reads again the one query it was told, or those of one method', async () => {
		const made = added('saw')
		const input = { shelf: ref(shelf) }
		await drawn(list, input)
		await drawn(list, {})
		await drawn(ItemService.method.get, { ref: ref(made) })

		queries.forget(list, create(list.input, input))
		await tick(20)
		expect(server.way.calls.slice(3)).toEqual(['List'])
		queries.forget(list)
		await tick(20)
		expect(server.way.calls.slice(4)).toEqual(['List', 'List'])
	})
})

describe('two reads of one query on their way at once', () => {
	it('end with what the later one was answered, whichever comes back first', async () => {
		const input = { shelf: ref(shelf) }
		const now = await drawn(list, input)

		// The first is held on its way back, with what was true when it was made.
		let open = (): void => {}
		const first = new Promise<void>((ok) => (open = ok))
		const { direct } = server
		let held = false
		;(server as { direct: typeof direct }).direct = {
			...direct,
			async unary(...args) {
				const res = await direct.unary(...args)
				if (held) return res
				held = true
				await first

				return res
			},
		}
		queries.forget()
		await until(() => held)
		added('saw')
		queries.forget()
		await until(() => now().data?.items.length === 1)

		open()
		await tick(20)
		expect(count('List')).toBe(3)
		expect(now().data?.items).toHaveLength(1)
	})
})

describe('a query is watched where the live source has a stream for it', () => {
	const asked: string[] = []
	const counting: LiveSource = {
		source(q) {
			const s = server.live.source(q)
			return s && { open: (on) => (asked.push('open'), s.open(on)) }
		},
	}
	beforeEach(() => {
		asked.length = 0
		queries = new Queries(store, server.transport, { live: counting })
	})

	it('and not where it has none, unless the page insists', async () => {
		const none = await drawn(list, {}, {})
		await tick(20)
		expect(asked).toEqual([])
		expect(none().live).toBeUndefined()

		const off = await drawn(list, { shelf: ref(shelf) }, { watch: false })
		await tick(20)
		expect(asked).toEqual([])
		expect(off().live).toBeUndefined()

		queries.close()
		queries = new Queries(store, server.transport, { live: counting })
		const insisted = await drawn(list, {}, { watch: true })
		await until(() => insisted().live === true)
		expect(asked).toEqual(['open'])
	})
})

describe('a select a query sends for the store', () => {
	const at = (v: unknown) => (v as { dateUpdated?: Timestamp } | undefined)?.dateUpdated?.seconds

	it('asks for the version of what it reads, so the store can order it', async () => {
		const made = added('saw')
		const now = await drawn(list, { shelf: ref(shelf), select: { name: true, shelf: { name: true } } })

		// The page asked for two names. What the store holds of each has the
		// version it orders by: a row with none replaces nothing.
		expect(at(store.get(Item.typeName, made.id))).toBeGreaterThan(0n)
		expect(at(store.get(Shelf.typeName, shelf.id))).toBeGreaterThan(0n)

		// A row's edge is its reference in the store; what the select filled is
		// the neighbour's own row, from the one call.
		expect(now().data?.items[0]?.shelf?.id).toEqual(shelf.id)
		expect(store.get<ShelfMsg>(Shelf.typeName, shelf.id)?.name).toBe('tools')
	})

	it('keeps what a narrower select did not ask for', async () => {
		const made = added('saw', { keeper: 'ann', dateChecked: timestampFromDate(new Date(0)) })
		await drawn(ItemService.method.get, { ref: ref(made) })

		server.set(Item, made, { name: 'hand saw' })
		await drawn(ItemService.method.get, { ref: ref(made), select: { name: true } })
		expect(store.row(Item.typeName, made.id)).toMatchObject({ name: 'hand saw', keeper: 'ann', shelf: key(shelf.id) })
		expect(store.row(Item.typeName, made.id)).toHaveProperty('dateChecked')
	})

	it('clears what it asked for and was answered without, and only that', async () => {
		const bin = server.put(Bin, { name: 'b' }) as BinMsg
		const made = added('saw', { keeper: 'ann', bin: { id: bin.id }, dateChecked: timestampFromDate(new Date(0)) })
		const row = () => store.row(Item.typeName, made.id)
		await drawn(ItemService.method.get, { ref: ref(made) })
		server.set(Item, made, { bin: undefined, dateChecked: undefined })

		// Not asked: the store cannot know, and keeps what it held.
		await drawn(ItemService.method.get, { ref: ref(made), select: { name: true } })
		expect(row()).toMatchObject({ bin: key(bin.id) })
		expect(row()).toHaveProperty('dateChecked')

		// Asked: the server answered with neither, and that is the answer.
		await drawn(ItemService.method.get, { ref: ref(made), select: { bin: {}, dateChecked: true } })
		expect(row()).not.toHaveProperty('bin')
		expect(row()).not.toHaveProperty('dateChecked')
		expect(row()).toMatchObject({ keeper: 'ann' })
	})

	it('clears an edge a write cleared, from its answer alone', async () => {
		const bin = server.put(Bin, { name: 'b' }) as BinMsg
		const made = added('saw', { keeper: 'ann', bin: { id: bin.id } })
		await drawn(ItemService.method.get, { ref: ref(made) })

		const patch: MessageInitShape<typeof ItemPatchRequestSchema> = { ref: ref(made), binNull: true }
		await queries.call(ItemService.method.patch, patch)
		expect(store.row(Item.typeName, made.id)).not.toHaveProperty('bin')
		expect(store.row(Item.typeName, made.id)).toMatchObject({ keeper: 'ann' })
	})

	it('clears what a change came without', async () => {
		const made = added('saw', { keeper: 'ann', dateChecked: timestampFromDate(new Date(0)) })
		const now = await drawn(list, { shelf: ref(shelf) }, {})
		await until(() => now().live === true)

		server.set(Item, made, { dateChecked: undefined })
		await until(() => !('dateChecked' in store.row(Item.typeName, made.id)!))
		expect(store.row(Item.typeName, made.id)).toMatchObject({ keeper: 'ann' })
	})

	it('writes a neighbour by what its edge asked of it', async () => {
		const outer = server.put(Bin, { name: 'outer', shelf: { id: shelf.id } }) as BinMsg
		const inner = server.put(Bin, { name: 'inner', shelf: { id: shelf.id }, within: { id: outer.id } }) as BinMsg
		const made = added('saw', { bin: { id: inner.id } })
		await drawn(BinService.method.get, { ref: ref(inner) })

		await drawn(ItemService.method.get, { ref: ref(made), select: { bin: { name: true } } })
		expect(store.row(Bin.typeName, inner.id)).toMatchObject({ name: 'inner', within: key(outer.id), shelf: key(shelf.id) })
	})
})

describe('a query nobody is drawing rests', () => {
	it('is not revalidated at rest, and is read once when drawn again', async () => {
		const now = () => queries.get(list, {}, { watch: false })
		const off = queries.subscribe(now().key, () => {})
		await until(() => now().state === 'ok')
		off()

		// A write that grows this list. Re-reading it now would be a call for a
		// screen that is not there.
		await queries.call(ItemService.method.add, { shelf: ref(shelf), name: 'saw' })
		await tick(20)
		expect(count('List')).toBe(1)

		// Coming back is the moment to find out whether the held answer is still
		// true -- once, not once per write that happened while away.
		queries.subscribe(now().key, () => {})
		await until(() => now().data?.items.length === 1)
		await tick(20)
		expect(count('List')).toBe(2)
	})

	it('is drawn again as its rows are now, and not as they were left', async () => {
		const [a, b] = [added('saw'), added('axe')]
		const now = () => queries.get(list, {}, { watch: false })
		const off = queries.subscribe(now().key, () => {})
		await until(() => now().state === 'ok')
		expect(now().data?.items).toHaveLength(2)
		off()

		await queries.call(ItemService.method.erase, ref(a))
		await queries.call(ItemService.method.patch, { ref: ref(b), name: 'hatchet' })
		expect(now().data?.items.map((v) => v.name)).toEqual(['hatchet'])
	})
})

describe('the transport, without the bookkeeping', () => {
	it('answers without writing what it read into the store', async () => {
		const made = added('saw')
		const got = await createClient(CatalogService, queries.raw).list({ shelf: ref(shelf) })

		expect(got.items.map((v) => v.name)).toEqual(['saw'])
		expect(store.row(Item.typeName, made.id), 'reading it is what put it there').toBeUndefined()

		// The other half: through `get`, the answer does land.
		await drawn(list, { shelf: ref(shelf) })
		expect(store.row(Item.typeName, made.id)).toBeDefined()
		expect(queries.raw).toBe(server.transport)
	})
})

describe('a caller who is done', () => {
	it('has nothing put back by a read that was on its way', async () => {
		const made = added('saw')
		let open = (): void => {}
		server.gate = new Promise((ok) => (open = ok))
		const e = queries.get(list, { shelf: ref(shelf) }, { watch: false })
		queries.subscribe(e.key, () => {})
		await tick(5)

		void store.forget()
		open()
		await until(() => queries.get(list, { shelf: ref(shelf) }, { watch: false }).state !== 'pending')

		expect(store.row(Item.typeName, made.id)).toBeUndefined()
		expect(store.blob(e.key)).toBeUndefined()
		expect(queries.get(list, { shelf: ref(shelf) }, { watch: false })).toMatchObject({ state: 'error', data: undefined })
	})

	it('is not drawn by a query that was at rest', async () => {
		added('saw')
		const now = () => queries.get(list, {}, { watch: false })
		const off = queries.subscribe(now().key, () => {})
		await until(() => now().state === 'ok')
		expect(now().data?.items).toHaveLength(1)
		off()

		await store.forget()
		expect(now().data?.items).toEqual([])
	})

	it('makes no call: a write is refused before it is sent, and so is a read', async () => {
		const said: string[] = []
		const context: CallContext<string, { why: string }> = {
			meta: (o) => (said.push('meta'), o?.why),
			headers: (v) => (said.push(v.kind), {}),
		}
		const q = new Queries(store as Store<string>, server.transport, { context, live: server.live })
		void store.forget()

		const add = { shelf: ref(shelf), name: 'late' }
		const done = { code: Code.Canceled }
		await expect(q.call(ItemService.method.add, add, { why: 'w' })).rejects.toMatchObject(done)
		await expect(q.call(ItemService.method.add, add, { why: 'w', transport: server.transport })).rejects.toMatchObject(done)
		await expect(q.send(ItemService.method.add, add)).rejects.toThrow(/done/)

		const now = () => q.get(list, { shelf: ref(shelf) })
		q.subscribe(now().key, () => {}, { every: 5 })
		await until(() => now().state === 'error')
		expect(now()).toMatchObject({ error: done, data: undefined })
		q.forget()
		await q.flush()
		await tick(30)

		expect(said).toEqual([])
		expect(server.way.calls).toEqual([])
		expect(server.all(Item)).toEqual([])
		q.close()
	})

	it('has a call that was on its way refused when it is answered, and nothing kept of it', async () => {
		const got = queries.call(ItemService.method.add, { shelf: ref(shelf), name: 'saw' })
		void store.forget()
		await expect(got).rejects.toMatchObject({ code: Code.Canceled })
		expect(server.all(Item)).toHaveLength(1)
		expect(store.all(Item.typeName)).toEqual([])
	})

	it('reads nothing again on a timer', async () => {
		const now = () => queries.get(list, { shelf: ref(shelf) }, { watch: false })
		queries.subscribe(now().key, () => {}, { every: 10 })
		await until(() => count('List') > 2)
		void store.forget()
		const n = count('List')
		await tick(60)
		expect(count('List')).toBe(n)
	})

	it('has no stream opened, whether for the first time or again', async () => {
		let opened = 0
		let end = (): void => {}
		const live: LiveSource = {
			source: () => ({
				async *open({ onOpen }) {
					opened++
					onOpen()
					await new Promise<void>((ok) => (end = ok))
				},
			}),
		}
		const q = new Queries(store, server.transport, { live })
		const now = () => q.get(list, { shelf: ref(shelf) })
		q.subscribe(now().key, () => {})
		await until(() => opened === 1)
		void store.forget()
		end()
		await tick(700)
		expect([opened, count('List')]).toEqual([1, 1])
		q.close()

		// Signed out by whoever was told of the answer, before its stream opens.
		const next = Store.open(entities, { name: 'q', identity: 'next' })
		const p = new Queries(next, server.transport, { live })
		const at = () => p.get(list, { shelf: ref(shelf) })
		p.subscribe(at().key, () => void (at().state === 'ok' && !next.writes.closed && next.forget()))
		await until(() => next.writes.closed)
		await tick(20)
		expect(opened).toBe(1)
		p.close()
	})

	it('is refused what closed queries are asked', async () => {
		queries.close()
		expect(() => queries.get(list, {})).toThrow(/closed/)
		await expect(queries.call(ItemService.method.add, { name: 'saw' })).rejects.toMatchObject({ code: Code.Canceled })
		await expect(queries.send(ItemService.method.add, { name: 'saw' })).rejects.toThrow(/done/)
		expect(server.way.calls).toEqual([])
	})
})

describe('what an app plugs in', () => {
	it('is nothing, and then no call says more and nothing is watched', async () => {
		const q = new Queries(store, server.transport)
		let kept: unknown
		const off = q.subscribeWrites(() => (kept ??= store.writes.all()[0]))
		const id = newId()
		const w = await q.send(ItemService.method.add, { id, shelf: ref(shelf), name: 'saw' })
		off()
		await q.flush()
		expect(kept).toMatchObject({ id: w.id, method: 'fixture.ItemService/Add' })
		expect(kept).not.toHaveProperty('meta')
		expect(q.writes()).toEqual([])

		const now = () => q.get(list, { shelf: ref(shelf) }, { watch: true })
		q.subscribe(now().key, () => {})
		await until(() => now().state === 'ok')
		await tick(20)
		expect(now().live).toBeUndefined()

		// What the client itself says of a call, and nothing beside it.
		const alone = new Server()
		await createClient(CatalogService, alone.transport).list({})
		for (const h of server.way.heads) expect(Object.keys(h)).toEqual(Object.keys(alone.way.heads[0]!))
		q.close()
	})

	it('is told what each call is, and refuses a write it cannot speak for without holding up the next', async () => {
		type Why = { why: string }
		const asked: string[] = []
		const context: CallContext<Why, Why> = {
			meta: (opts) => (opts === undefined ? undefined : { why: opts.why }),
			headers(call) {
				asked.push(call.kind)
				if (call.kind !== 'write') return {}
				if (call.meta === undefined) throw new ConnectError('nobody said why', Code.DataLoss)

				return { 'x-why': call.meta.why, 'x-kept': String(call.at !== undefined) }
			},
		}
		const q = new Queries(Store.open<Why>(entities, { name: 'c', identity: 'me' }), server.transport, { context, live: server.live })
		const now = () => q.get(list, { shelf: ref(shelf) })
		q.subscribe(now().key, () => {})
		await until(() => now().live === true)
		expect(asked.splice(0)).toEqual(['read', 'watch'])

		await q.call(ItemService.method.add, { shelf: ref(shelf), name: 'a' }, { why: 'called', revalidate: false })
		await q.send(ItemService.method.add, { shelf: ref(shelf), name: 'b' })
		await q.send(ItemService.method.add, { shelf: ref(shelf), name: 'c' }, { why: 'sent' })
		await q.flush()

		const adds = server.way.heads.filter((_, i) => server.way.calls[i] === 'Add')
		expect(adds.map((h) => [h['x-why'], h['x-kept']])).toEqual([['called', 'false'], ['sent', 'true']])
		expect(q.writes()).toHaveLength(1)
		expect(q.writes()[0]).toMatchObject({ state: 'refused', error: { code: Code.DataLoss, rawMessage: 'nobody said why' } })
		q.close()
	})

	it('changes rows of any entity, a batch at a time', async () => {
		const made = added('saw')
		let push!: (v: readonly RowChange[]) => void
		const batch = new Promise<readonly RowChange[]>((ok) => (push = ok))
		const live: LiveSource = {
			source: () => ({
				async *open({ onOpen, signal }) {
					onOpen()
					yield await batch
					while (!signal.aborted) await tick(5)
				},
			}),
		}
		const q = new Queries(store, server.transport, { live })
		store.put(Shelf.typeName, shelf)
		const now = () => q.get(list, {})
		q.subscribe(now().key, () => {})
		await until(() => now().state === 'ok')

		const moved = server.set(Item, made, { name: 'moved' })
		push([
			{ typeName: Item.typeName, key: made.id, value: moved },
			{ typeName: Shelf.typeName, key: shelf.id },
		])
		await until(() => now().live === true)
		expect(store.row(Item.typeName, made.id)).toMatchObject({ name: 'moved' })
		expect(store.row(Shelf.typeName, shelf.id)).toBeUndefined()
		q.close()
	})
})

describe('verbs, selects and rows are found by what the declaration says', () => {
	// A contract whose names say nothing: the ref and the select of a `Thing` are
	// not called after it, another service has verbs of the contract's names, and
	// a reply carries its row in a oneof.
	const bytes = { type: 12, label: 1 } as const
	const text = { type: 9, label: 1 } as const
	const bool = { type: 8, label: 1 } as const
	const file = create(FileDescriptorProtoSchema, {
		name: 't.proto',
		package: 't',
		syntax: 'proto3',
		messageType: [
			{ name: 'Thing', field: [{ name: 'code', number: 1, ...bytes }, { name: 'name', number: 2, ...text }, { name: 'rev', number: 3, type: 3, label: 1 }] },
			{ name: 'Which', field: [{ name: 'code', number: 1, ...bytes, oneofIndex: 0 }], oneofDecl: [{ name: 'key' }] },
			{ name: 'Some', field: [{ name: 'name', number: 2, ...bool }, { name: 'rev', number: 3, ...bool }] },
			{
				name: 'Ask',
				field: [
					{ name: 'ref', number: 1, type: 11, typeName: '.t.Which', label: 1 },
					{ name: 'select', number: 2, type: 11, typeName: '.t.Some', label: 1 },
				],
			},
			{ name: 'Done' },
			{
				name: 'Either',
				field: [
					{ name: 'thing', number: 1, type: 11, typeName: '.t.Thing', label: 1, oneofIndex: 0 },
					{ name: 'none', number: 2, ...text, oneofIndex: 0 },
				],
				oneofDecl: [{ name: 'result' }],
			},
		],
		service: [
			{
				name: 'Things',
				method: [
					{ name: 'Get', inputType: '.t.Ask', outputType: '.t.Thing' },
					{ name: 'Erase', inputType: '.t.Which', outputType: '.t.Done' },
					{ name: 'Find', inputType: '.t.Ask', outputType: '.t.Either' },
				],
			},
			{ name: 'Office', method: [{ name: 'Get', inputType: '.t.Ask', outputType: '.t.Thing' }, { name: 'Erase', inputType: '.t.Which', outputType: '.t.Done' }] },
		],
	})
	const registry = createFileRegistry(file, () => undefined)
	const msg = (name: string) => registry.getMessage(`t.${name}`)!
	const things = registry.getService('t.Things')!
	const office = registry.getService('t.Office')!
	const Thing: EntityDesc = {
		typeName: 't.Thing',
		schema: msg('Thing'),
		key: 'code',
		version: 'rev',
		ref: msg('Which'),
		select: msg('Some'),
		service: things,
	}
	const code = new Uint8Array(16).fill(7)
	const which = { key: { case: 'code', value: code } } as never

	const asked: Message[] = []
	const impl = {
		get: (req: Message) => (asked.push(req), { code, name: 'new', rev: 2n }),
		erase: () => ({}),
		find: () => ({ result: { case: 'thing', value: { code, name: 'found', rev: 1n } } }),
	}
	const over = createRouterTransport((r) => {
		r.service(things, impl as never)
		r.service(office, { get: impl.get, erase: impl.erase } as never)
	})
	const opened = () => {
		const store = Store.open([Thing], { name: 'names', identity: 'me' })

		return { store, q: new Queries(store, over) }
	}
	const call = (service: typeof things, name: string) => service.method[name] as DescMethodUnary

	it('a select, whatever it is called', async () => {
		const { store, q } = opened()
		store.put('t.Thing', create(Thing.schema, { code, name: 'old', rev: 1n } as never) as Message)
		await q.call(call(things, 'get'), { ref: which, select: { rev: true } } as never)
		expect(store.row('t.Thing', code), 'a name nobody asked for').toMatchObject({ name: 'old', rev: 2n })

		await q.call(call(things, 'get'), { ref: which, select: { name: true } } as never)
		expect(asked.at(-1)).toMatchObject({ select: { name: true, rev: true } })
	})

	it('an Erase on the service an entity declares, and no other', async () => {
		const { store, q } = opened()
		store.put('t.Thing', create(Thing.schema, { code, name: 'here', rev: 1n } as never) as Message)
		await q.call(call(office, 'erase'), which)
		expect(store.row('t.Thing', code)).toBeDefined()

		await q.call(call(things, 'erase'), which)
		expect(store.row('t.Thing', code)).toBeUndefined()
	})

	it('a row a reply carries in a oneof', async () => {
		const { store, q } = opened()
		const now = () => q.get(call(things, 'find'), {} as never) as { state: string; data: unknown }
		q.subscribe(q.get(call(things, 'find'), {} as never).key, () => {})
		await until(() => now().state === 'ok')
		expect(store.row('t.Thing', code)).toMatchObject({ name: 'found' })

		store.put('t.Thing', create(Thing.schema, { code, name: 'renamed', rev: 2n } as never) as Message)
		expect(now().data).toMatchObject({ result: { case: 'thing', value: { name: 'renamed' } } })
		store.apply('t.Thing', [{ key: code }])
		expect(now().data).toMatchObject({ result: { case: undefined } })
	})
})
