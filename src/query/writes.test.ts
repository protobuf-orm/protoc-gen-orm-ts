/**
 * Writes made without a connection.
 *
 * The network is what a test takes away: the transport throws what connect-web
 * throws for a page with none, for as long as a test says it is offline, and can
 * lose an answer on the way back once. The mirror is `fake-indexeddb`, for the
 * reason `store/idb.test.ts` gives.
 */

import { isFieldSet } from '@bufbuild/protobuf'
import { Code, ConnectError } from '@connectrpc/connect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import 'fake-indexeddb/auto'

import { Badge, entities, Item, Locker, Shelf, Ticket } from '../fixture/gen/entities.g.js'
import { CatalogService } from '../fixture/gen/fixture/catalog_pb.js'
import type { Item as ItemMsg } from '../fixture/gen/fixture/fixture_pb.js'
import { BadgeService, ItemService, LockerService, ShelfService, TicketService } from '../fixture/gen/fixture/fixture_svc.g_pb.js'
import { newId } from '../fixture/id.js'
import { Server, tick, until } from '../fixture/server.js'
import { key, Store, Writes, type Queued } from '../store/index.js'
import { deleteDisk, openDisk, openQueue } from '../store/idb.js'
import { RetryInfoSchema } from './gen/google/rpc/error_details_pb.js'
import { nameOf, Queries, type CallContext, type Keepable, type QueriesOpts } from './index.js'

/** exhausted is `ResourceExhausted`, with the wait it may say. */
function exhausted(ms?: number): ConnectError {
	return new ConnectError('too many', Code.ResourceExhausted, undefined, [
		...(ms === undefined ? [] : [{ desc: RetryInfoSchema, value: { retryDelay: { seconds: 0n, nanos: ms * 1e6 } } }]),
	])
}

type At = { name: string; identity: string; prefix?: string }
let at: At
let n = 0
let server: Server
let shelf: { key: { case: 'id'; value: Uint8Array<ArrayBuffer> } }
let pages: Queries<any, any>[] = []

beforeEach(async () => {
	server = new Server()
	shelf = refTo((server.put(Shelf, { name: 'tools' }) as unknown as { id: Uint8Array<ArrayBuffer> }).id)
	at = { name: 'writes', identity: `t${n++}` }
	await deleteDisk(at)
})
afterEach(() => {
	for (const v of pages) v.close()
	pages = []
})

/** opened is one page on the store at `o`: its mirror, hydrated, and its queries. */
async function opened<M = unknown, O = unknown>(opts: QueriesOpts<M, O> = {}, o: At = at): Promise<{ store: Store<M>; queries: Queries<M, O> }> {
	const store = Store.open<M>(entities, { ...o, disk: await openDisk<M>(entities, o) })
	await store.hydrate()
	const queries = new Queries<M, O>(store, server.transport, opts)
	pages.push(queries)

	return { store, queries }
}

function refTo(id: Uint8Array<ArrayBuffer>) {
	return { key: { case: 'id' as const, value: id } }
}

/** held is what the server has under a key. */
const held = (id: Uint8Array) => server.row<ItemMsg>(Item, key(id))
const states = (q: Queries<any, any>) => q.writes().map((w) => w.state)

describe('a write made with no connection', () => {
	it('waits, and goes when there is one', async () => {
		const { store, queries } = await opened()
		const id = newId()

		server.way.offline = true
		const w = await queries.send(ItemService.method.add, { id, shelf, name: 'saw' })
		expect(w).toMatchObject({ state: 'waiting', name: 'fixture.ItemService/Add' })

		// Trying again with nobody there leaves it where it was.
		await queries.flush()
		expect(queries.writes()).toHaveLength(1)

		// And it is a write waiting, not a row: what the row will be is the
		// server's answer, and there has not been one.
		expect(store.row(Item.typeName, id)).toBeUndefined()

		server.way.offline = false
		await queries.flush()
		expect(queries.writes()).toHaveLength(0)
		expect(store.row(Item.typeName, id)).toMatchObject({ name: 'saw' })
		expect(held(id)?.name).toBe('saw')
	})

	it('is sent in the order it was made', async () => {
		const { queries } = await opened()
		const [on, id] = [newId(), newId()]

		// The item names a shelf that exists only once the first write is in.
		// Sent the other way round, the second is refused for naming nothing.
		server.way.offline = true
		await queries.send(ShelfService.method.add, { id: on, name: 'new' })
		await queries.send(ItemService.method.add, { id, shelf: refTo(on), name: 'saw' })
		expect(queries.writes().map((w) => w.name)).toEqual(['fixture.ShelfService/Add', 'fixture.ItemService/Add'])

		server.way.offline = false
		await queries.flush()
		expect(queries.writes()).toEqual([])
		expect(held(id)?.shelf?.id).toEqual(on)
	})

	it('reads each list again once, however many writes there were', async () => {
		const { queries } = await opened()
		const now = () => queries.get(CatalogService.method.list, { shelf })
		queries.subscribe(now().key, () => {})
		await until(() => now().state === 'ok')

		server.way.offline = true
		for (const name of ['a', 'b', 'c']) await queries.send(ItemService.method.add, { id: newId(), shelf, name })
		server.way.offline = false
		await queries.flush()
		await until(() => now().data?.items.length === 3)
		await tick(20)
		expect(server.way.calls).toEqual(['List', 'Add', 'Add', 'Add', 'List'])
	})

	it('is kept across a reload', async () => {
		const id = newId()
		server.way.offline = true
		{
			const { store, queries } = await opened()
			await queries.send(ItemService.method.add, { id, shelf, name: 'saw' })
			await queries.flush()
			queries.close()
			await store.close()
		}

		// A page that was closed, opened again. What it hydrates is a write that
		// names its method and carries its request, read back by descriptors
		// this page has of its own.
		const { queries } = await opened()
		expect(queries.writes()).toMatchObject([{ state: 'waiting', method: { name: 'Add' }, input: { name: 'saw' } }])

		server.way.offline = false
		await queries.flush()
		expect(queries.writes()).toEqual([])
		expect(held(id)?.name).toBe('saw')
	})

	it('goes when anything comes back, without being asked', async () => {
		const { queries } = await opened()
		const id = newId()
		server.way.offline = true
		await queries.send(ItemService.method.add, { id, shelf, name: 'saw' })
		await queries.flush()

		// A read that answers is a connection that came back.
		server.way.offline = false
		queries.get(ShelfService.method.get, { ref: shelf })
		await until(() => queries.writes().length === 0)
		expect(held(id)).toBeDefined()
	})

	it('to a service no entity has waits for a page that is told of it', async () => {
		server.way.offline = true
		{
			const { store, queries } = await opened()
			await queries.send(CatalogService.method.list, { shelf })
			await queries.flush()
			queries.close()
			await store.close()
		}
		server.way.offline = false

		const { store, queries } = await opened()
		await queries.flush()
		expect(queries.writes()).toMatchObject([{ state: 'waiting', name: 'fixture.CatalogService/List', method: undefined, input: undefined }])
		await store.close()

		const told = await opened({ services: [CatalogService] })
		await told.queries.flush()
		expect(told.queries.writes()).toEqual([])
		expect(server.way.calls).toEqual(['List'])
	})
})

describe('a write sent twice is the same write', () => {
	it('reads the row an Add already made, when its answer was lost', async () => {
		const { store, queries } = await opened()
		const id = newId()

		// The first send reaches the server and its answer does not come back.
		server.way.lose = true
		await queries.send(ItemService.method.add, { id, shelf, name: 'saw' })
		await queries.flush()

		// The second is refused `AlreadyExists`, and the row is read by the key
		// this side minted -- which is the answer the first never got.
		await queries.flush()
		expect(server.way.calls).toEqual(['Add', 'Add', 'Get'])
		expect(queries.writes()).toEqual([])
		expect(store.row(Item.typeName, id)).toMatchObject({ name: 'saw' })
	})

	it('whatever the key is called and is', async () => {
		const { store, queries } = await opened()
		const ident = newId()
		const sent = [
			() => queries.send(BadgeService.method.add, { ident, label: 'a' }),
			() => queries.send(LockerService.method.add, { code: 'A-1', label: 'a' }),
			() => queries.send(TicketService.method.add, { number: 9007199254740993n, label: 'a' }),
		]
		for (const send of sent) {
			server.way.lose = true
			await send()
			await queries.flush()
			await queries.flush()
		}
		expect(server.way.calls).toEqual(sent.flatMap(() => ['Add', 'Add', 'Get']))
		expect(queries.writes()).toEqual([])
		expect(store.row(Badge.typeName, ident)).toMatchObject({ label: 'a' })
		expect(store.row(Locker.typeName, 'A-1')).toMatchObject({ label: 'a' })
		expect(store.row(Ticket.typeName, 9007199254740993n)).toMatchObject({ label: 'a' })
	})

	it('and is not taken for the row somebody else made under a key anybody may choose', async () => {
		const { store, queries } = await opened()
		server.put(Locker, { code: 'A-1', label: 'theirs' })
		await queries.send(LockerService.method.add, { code: 'A-1', label: 'mine' })
		await queries.flush()
		expect(queries.writes()).toMatchObject([{ state: 'refused', error: { code: Code.AlreadyExists } }])
		expect(store.row(Locker.typeName, 'A-1')).toBeUndefined()
	})

	it('reads the rows an AddMany already made, when its answer was lost', async () => {
		const { store, queries } = await opened()
		const items = ['a', 'b'].map((name) => ({ id: newId(), name }))

		server.way.lose = true
		await queries.send(ShelfService.method.addMany, { items })
		await queries.flush()
		await queries.flush()
		expect(server.way.calls).toEqual(['AddMany', 'AddMany', 'Get', 'Get'])
		expect(queries.writes()).toEqual([])
		for (const v of items) expect(store.row(Shelf.typeName, v.id)).toMatchObject({ name: v.name })
	})

	it('is not an AddMany a row of which is not there', async () => {
		// Its second row's name is that of a shelf that is not this one. The
		// first row is not there, so the call never happened.
		const { queries } = await opened()
		await queries.send(ShelfService.method.addMany, { items: [{ id: newId(), name: 'a' }, { id: newId(), name: 'tools' }] })
		await queries.flush()
		expect(queries.writes()).toMatchObject([{ state: 'refused', error: { code: Code.AlreadyExists } }])
		expect(server.way.calls).toEqual(['AddMany', 'Get'])
	})

	it('is sent once by two pages on one store', async () => {
		server.way.offline = true
		{
			const { store, queries } = await opened()
			await queries.send(ItemService.method.add, { id: newId(), shelf, name: 'saw' })
			await queries.flush()
			queries.close()
			await store.close()
		}

		// Two tabs, each hydrated with the same write waiting.
		const [a, b] = [await opened(), await opened()]
		expect([a, b].map((v) => v.queries.writes().length)).toEqual([1, 1])

		server.way.offline = false
		await Promise.all([a.queries.flush(), b.queries.flush()])
		expect(server.way.calls).toEqual(['Add'])
		expect([a, b].map((v) => v.queries.writes().length)).toEqual([0, 0])
	})
})

describe('a write the server refuses', () => {
	it('is kept, refused the way a call is, until it is let go', async () => {
		// The name is taken, by a shelf that is not this one, and the key this
		// side minted names nothing: a refusal, not a write that already happened.
		const { queries } = await opened()
		await queries.send(ShelfService.method.add, { id: newId(), name: 'tools' })
		await queries.flush()
		const [w] = queries.writes()
		expect(w).toMatchObject({ state: 'refused', error: { code: Code.AlreadyExists } })
		expect(w?.error).toBeInstanceOf(ConnectError)

		// Kept on disk with the rest, so a reload still says it.
		const again = await opened()
		expect(states(again.queries)).toEqual(['refused'])
		await again.queries.dismiss(w!.id)
		expect(again.queries.writes()).toEqual([])
		expect((await opened()).queries.writes()).toEqual([])
	})

	it('says why in the details a call has, after a reload too', async () => {
		const why = new ConnectError('no', Code.InvalidArgument, undefined, [{ desc: RetryInfoSchema, value: { retryDelay: { seconds: 7n, nanos: 0 } } }])
		const { queries } = await opened({ faults: { unjudged: () => false } })
		server.way.refusals = [why]
		await queries.send(ItemService.method.add, { id: newId(), shelf, name: 'saw' })
		await queries.flush()
		for (const q of [queries, (await opened()).queries]) {
			expect(q.writes()[0]?.error?.findDetails(RetryInfoSchema)).toMatchObject([{ retryDelay: { seconds: 7n } }])
		}
	})

	it('does not hold up the writes behind it', async () => {
		const { queries } = await opened()
		const id = newId()
		server.way.offline = true
		for (let i = 0; i < 5; i++) await queries.send(ShelfService.method.add, { id: newId(), name: 'tools' })
		await queries.send(ItemService.method.add, { id, shelf, name: 'saw' })
		await queries.flush()

		// All of them in one go.
		server.way.offline = false
		await queries.flush()
		expect(states(queries)).toEqual(Array.from({ length: 5 }, () => 'refused'))
		expect(held(id)).toBeDefined()
	})

	it('is not sent again', async () => {
		const { queries } = await opened()
		server.way.refusals = [new ConnectError('no', Code.InvalidArgument)]
		await queries.send(ItemService.method.add, { id: newId(), shelf, name: 'saw' })
		await queries.flush()
		await queries.flush()
		expect(server.way.calls).toEqual(['Add'])
	})
})

describe('a write the server has no room for yet', () => {
	it('waits as long as it is told to, and goes', async () => {
		const ids = [newId(), newId()]
		server.way.offline = true
		const { queries } = await opened()
		for (const id of ids) await queries.send(ItemService.method.add, { id, shelf, name: key(id) })

		// What a queue sent all at once is told, once the network is back.
		server.way.offline = false
		server.way.refusals = [exhausted(300)]
		const from = Date.now()
		await queries.flush()
		expect(states(queries)).toEqual(['waiting', 'waiting'])

		// Asked in between, nothing goes: each would be refused again.
		await queries.flush()
		expect(server.way.calls).toEqual(['Add'])

		// And nobody has to ask again.
		await until(() => queries.writes().length === 0)
		expect(Date.now() - from).toBeGreaterThanOrEqual(290)
		expect(server.way.calls).toEqual(['Add', 'Add', 'Add'])
		for (const id of ids) expect(held(id)).toBeDefined()
	})

	it('goes by itself after the wait, though nobody asks in between', async () => {
		vi.useFakeTimers()
		try {
			const queries = new Queries(Store.open(entities, { name: 'held', identity: 'me' }), server.transport)
			server.way.offline = true
			await queries.send(ItemService.method.add, { id: newId(), shelf, name: 'saw' })
			await queries.flush()

			server.way.offline = false
			server.way.refusals = [exhausted(300), exhausted(300)]
			await queries.flush()
			await vi.advanceTimersByTimeAsync(299)
			expect(server.way.calls).toEqual(['Add'])
			await vi.advanceTimersByTimeAsync(1)
			expect(server.way.calls).toEqual(['Add', 'Add'])

			// Told to wait again, and let go: nothing is left to go off.
			expect(vi.getTimerCount()).toBe(1)
			queries.close()
			expect(vi.getTimerCount()).toBe(0)
		} finally {
			vi.useRealTimers()
		}
	})

	/** twoTabs is two pages on one store with a shelf waiting, and an item that names it behind it. */
	async function twoTabs() {
		const [on, id] = [newId(), newId()]
		server.way.offline = true
		const a = await opened()
		await a.queries.send(ShelfService.method.add, { id: on, name: 'new' })
		await a.queries.send(ItemService.method.add, { id, shelf: refTo(on), name: 'saw' })
		const b = await opened()
		expect(b.queries.writes()).toHaveLength(2)
		server.way.offline = false

		return { a, b, on, id }
	}

	it('waits in every page on the store, and goes from one that is left', async () => {
		const { a, b, on, id } = await twoTabs()
		server.way.refusals = [exhausted(700)]
		const from = Date.now()
		await Promise.all([a.queries.flush(), b.queries.flush()])
		expect(server.way.calls).toEqual(['Add'])

		// The one that was told is gone, and the other knows what it was told.
		a.queries.close()
		await a.store.close()
		await b.queries.flush()
		expect(server.way.calls).toEqual(['Add'])
		expect(states(b.queries)).toEqual(['waiting', 'waiting'])

		// Another store is not held up by it.
		const other = await opened({}, { name: 'writes', identity: `t${n++}` })
		await other.queries.send(ItemService.method.add, { id: newId(), shelf, name: 'other' })
		await other.queries.flush()
		expect(other.queries.writes()).toEqual([])
		expect(Date.now() - from).toBeLessThan(690)

		// Nobody asks again. The item is refused if it goes before its shelf.
		await until(() => b.queries.writes().length === 0)
		expect(Date.now() - from).toBeGreaterThanOrEqual(690)
		expect(server.way.calls).toEqual(['Add', 'Add', 'Add', 'Add'])
		expect(held(id)?.shelf?.id).toEqual(on)
	})

	it('waits on when the write that was told to is let go', async () => {
		const { a, b } = await twoTabs()
		server.way.refusals = [exhausted(900)]
		await a.queries.flush()
		a.queries.close()
		await a.store.close()

		// By a page that has not heard of the wait, and read by one opened after.
		await b.queries.dismiss(b.queries.writes()[0]!.id)
		const c = await opened()
		await c.queries.flush()
		expect(states(c.queries)).toEqual(['waiting'])
		expect(server.way.calls).toEqual(['Add'])
	})

	it('does not wait for a clock that was set back', async () => {
		const { a, b } = await twoTabs()
		server.way.refusals = [exhausted(900)]
		await a.queries.flush()
		a.queries.close()
		await a.store.close()

		const now = Date.now
		const back = vi.spyOn(Date, 'now').mockImplementation(() => now() - 3_600_000)
		try {
			await b.queries.flush()
		} finally {
			back.mockRestore()
		}
		expect(b.queries.writes()).toEqual([])
	})

	it('waits as well when it is the question of whether it landed that is refused', async () => {
		const id = newId()

		// Landed already, as when the answer was lost: the Add says it is there,
		// and it is the Get after it that is refused.
		server.put(Item, { id, name: 'saw' })
		const { queries } = await opened()
		server.way.refusals = [undefined, exhausted(50)]
		await queries.send(ItemService.method.add, { id, shelf, name: 'saw' })
		await queries.flush()
		expect(states(queries)).toEqual(['waiting'])

		await until(() => queries.writes().length === 0)
		expect(server.way.calls).toEqual(['Add', 'Get', 'Add', 'Get'])
	})

	it('is not sent after the page let go of its queries', async () => {
		const { queries } = await opened()
		server.way.refusals = [exhausted(50)]
		await queries.send(ItemService.method.add, { id: newId(), shelf, name: 'saw' })
		await queries.flush()
		queries.close()
		await tick(150)
		expect(server.way.calls).toEqual(['Add'])
	})

	it('is refused when no wait is said, which no wait answers', async () => {
		const { queries } = await opened()
		server.way.refusals = [exhausted()]
		await queries.send(ItemService.method.add, { id: newId(), shelf, name: 'saw' })
		await queries.flush()
		expect(queries.writes()).toMatchObject([{ state: 'refused', error: { code: Code.ResourceExhausted } }])
	})
})

describe('a caller who is done', () => {
	it('takes what they never sent with them', async () => {
		server.way.offline = true
		const { store, queries } = await opened()
		await queries.send(ItemService.method.add, { id: newId(), shelf, name: 'saw' })
		let told = 0
		queries.subscribeWrites(() => told++)

		// As a page signs out, with nothing awaited between the two.
		void store.forget()
		await store.close()
		expect(told).toBeGreaterThan(0)
		expect(queries.writes()).toEqual([])

		// The same caller again, and nothing of what they signed out of goes.
		server.way.offline = false
		const again = await opened()
		await again.queries.flush()
		expect(again.queries.writes()).toEqual([])
		expect(server.way.calls).toEqual([])
	})

	it('keeps nothing more, and sends nothing another page left behind', async () => {
		// One page signs out. Another on the same store -- a second tab that has
		// not heard yet -- goes on keeping writes.
		const [gone, other] = [await opened(), await opened()]
		void gone.store.forget()
		await gone.store.flushed()
		await expect(gone.queries.send(ItemService.method.add, { id: newId(), shelf, name: 'saw' })).rejects.toThrow(/done/)

		server.way.offline = true
		await other.queries.send(ItemService.method.add, { id: newId(), shelf, name: 'saw' })
		await other.queries.flush()

		// The page that signed out does not know who it would be sending as any
		// more, so what the other page kept is not its to send.
		server.way.offline = false
		await gone.queries.flush()
		expect(server.way.calls).toEqual([])
		expect(other.queries.writes()).toHaveLength(1)
	})

	it('has nobody asked whether a write of theirs landed', async () => {
		const { store, queries } = await opened()
		const id = newId()
		server.put(Item, { id, shelf: { id: shelf.key.value }, name: 'saw' })
		const { unary } = server.transport
		server.transport.unary = async (...args) => {
			try {
				return await unary(...args)
			} finally {
				// Gone while the refusal, `AlreadyExists`, is on its way.
				void store.forget()
			}
		}

		await queries.send(ItemService.method.add, { id, shelf, name: 'saw' })
		await until(() => server.way.calls.length > 0)
		await tick(30)
		expect(server.way.calls).toEqual(['Add'])
	})

	it('is not one whose credential ended, whose write waits for the next', async () => {
		const { queries } = await opened()
		const who = new ConnectError('who', Code.Unauthenticated)
		server.way.refusals = [who, who]
		await queries.send(ItemService.method.add, { id: newId(), shelf, name: 'saw' })
		await queries.flush()
		expect(states(queries)).toEqual(['waiting'])
		await queries.flush()
		expect(queries.writes()).toEqual([])
	})
})

describe('what a kept write remembers', () => {
	type Who = { who: string }
	const context: CallContext<Who, { as?: string }> = {
		meta(opts) {
			if (opts?.as === '') throw new ConnectError('nobody', Code.InvalidArgument)

			return opts?.as === undefined ? undefined : { who: opts.as }
		},
		headers: (call) => ({
			'x-kind': call.kind,
			...('meta' in call && call.meta !== undefined ? { 'x-who': call.meta.who } : {}),
			...('at' in call && call.at !== undefined ? { 'x-at': String(call.at) } : {}),
		}),
	}

	it('is said on every attempt, and on the question of what became of it, by a later page too', async () => {
		server.way.lose = true
		const { store, queries } = await opened({ context })
		const w = await queries.send(ItemService.method.add, { id: newId(), shelf, name: 'saw' }, { as: 'ann' })
		await until(() => server.way.calls.length === 1 && !server.way.lose)
		await tick(20)
		queries.close()
		await store.close()

		const later = await opened({ context })
		expect(later.queries.writes()).toMatchObject([{ meta: { who: 'ann' } }])
		await later.queries.flush()
		expect(later.queries.writes()).toEqual([])
		const said = { 'x-who': 'ann', 'x-at': String(w.at.getTime()) }
		expect(server.way.heads).toMatchObject([
			{ 'x-kind': 'write', ...said },
			{ 'x-kind': 'write', ...said },
			{ 'x-kind': 'probe', ...said },
		])
	})

	it('is refused before anything is kept or sent', async () => {
		const { queries } = await opened({ context })
		const req = { id: newId(), shelf, name: 'saw' }
		await expect(queries.send(ItemService.method.add, req, { as: '' })).rejects.toThrow(/nobody/)
		await expect(queries.call(ItemService.method.add, req, { as: '' })).rejects.toThrow(/nobody/)
		expect(queries.writes()).toEqual([])
		expect(server.way.calls).toEqual([])
	})
})

describe('a queue several callers share', () => {
	it('is sent whole, shown to each their own, and lands for its own', async () => {
		type Who = { who: string }
		const o = { name: 'shared', identity: 'everyone' }
		const disk = await openQueue<Who>(o)
		const told = new Set<() => void>()
		const writes = new Writes<Who>(disk, () => told.forEach((cb) => cb()))
		const page = (who: string) => {
			const store = Store.open<Who>(entities, { name: 'q', identity: who })
			const context: CallContext<Who> = { meta: () => ({ who }), headers: () => ({}), owns: (meta) => meta?.who === who }
			const queries = new Queries(store, server.transport, {
				context,
				queue: { writes, lock: 'shared/lock', subscribe: (cb) => (told.add(cb), () => void told.delete(cb)) },
			})
			pages.push(queries)

			return { store, queries }
		}
		const [ann, bob] = [page('ann'), page('bob')]

		server.way.offline = true
		const [a, b] = [newId(), newId()]
		await ann.queries.send(ItemService.method.add, { id: a, shelf, name: 'a' })
		await bob.queries.send(ItemService.method.add, { id: b, shelf, name: 'b' })
		expect(ann.queries.writes()).toMatchObject([{ meta: { who: 'ann' } }])
		expect(ann.store.writes.all(), 'in the queue it was given, and not its store\'s').toEqual([])

		server.way.offline = false
		await bob.queries.flush()
		expect(writes.all()).toEqual([])
		expect(held(a)).toBeDefined()
		expect(bob.store.row(Item.typeName, b)).toBeDefined()
		expect(bob.store.row(Item.typeName, a), 'an answer of somebody else\'s').toBeUndefined()

		// It is there for longer than one caller's store: what waits in it still
		// goes, and is still asked about when its answer was lost.
		server.way.offline = true
		const c = newId()
		await ann.queries.send(ItemService.method.add, { id: c, shelf, name: 'c' })
		await tick(5)
		void ann.store.forget()
		server.way.offline = false
		server.way.lose = true
		await ann.queries.flush()
		server.way.calls = []
		await ann.queries.flush()
		expect(server.way.calls).toEqual(['Add', 'Get'])
		expect(writes.all()).toEqual([])
		expect(held(c)).toBeDefined()
		expect(ann.store.all(Item.typeName)).toEqual([])
		disk.close()
	})
})

describe('a write that must not be kept', () => {
	it('is refused before anything is, and still goes as a call', async () => {
		const keepable: Keepable = (method, req) => {
			const f = method.input.fields.find((v) => v.localName === 'keeper')
			if (f !== undefined && isFieldSet(req, f)) throw new Error(`${nameOf(method)} says who keeps it`)
		}
		const { queries } = await opened({ keepable })
		const id = newId()
		server.way.offline = true
		await expect(queries.send(ItemService.method.add, { id, shelf, name: 'saw', keeper: 'ann' })).rejects.toThrow(
			'fixture.ItemService/Add says who keeps it',
		)
		expect(queries.writes()).toEqual([])
		expect((await opened()).queries.writes()).toEqual([])
		await queries.send(ItemService.method.add, { id: newId(), shelf, name: 'axe' })
		expect(queries.writes()).toHaveLength(1)

		server.way.offline = false
		await queries.call(ItemService.method.add, { id, shelf, name: 'saw', keeper: 'ann' })
		expect(held(id)?.keeper).toBe('ann')
	})
})

describe('names outside the page', () => {
	const locks = (): string[] => {
		const names: string[] = []
		vi.stubGlobal('navigator', {
			locks: {
				request: (name: string, f: () => Promise<unknown>) => {
					names.push(name)
					return f()
				},
			},
		})

		return names
	}
	afterEach(() => vi.unstubAllGlobals())

	it.each([
		[undefined, 'orm'],
		['acme', 'acme'],
	])('begin with the prefix of the store, %s', async (prefix, begins) => {
		const names = locks()
		const o = { name: 'named', identity: 'me', ...(prefix === undefined ? {} : { prefix }) }
		const { store, queries } = await opened({}, o)
		await queries.send(ItemService.method.add, { id: newId(), shelf, name: 'saw' })
		await queries.flush()

		// Whatever pages of the tests before this were still doing is theirs.
		expect(new Set(names.filter((v) => v.includes('/named:')))).toEqual(new Set([`${begins}/named:me/writes`]))
		expect((await indexedDB.databases()).map((v) => v.name)).toContain(`${begins}/named:me`)
		await store.close()
		await deleteDisk(o)
	})
})

describe('a kept write is read back from a disk another version wrote', () => {
	it('and refused when its request no longer reads, without holding up the next', async () => {
		const { store, queries } = await opened()
		const bad: Queued = { id: '0', method: 'fixture.ItemService/Add', input: new Uint8Array([0x0a, 0xff]), at: 0 }
		await store.writes.add(bad)
		await queries.send(ItemService.method.add, { id: newId(), shelf, name: 'saw' })
		await queries.flush()
		expect(queries.writes()).toMatchObject([{ id: '0', state: 'refused', input: undefined, error: { code: Code.DataLoss } }])
		expect(server.way.calls).toEqual(['Add'])
	})
})
