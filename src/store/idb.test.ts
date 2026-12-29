/**
 * The mirror, over the fixture's declarations.
 *
 * `fake-indexeddb` is the IndexedDB here, and it is an implementation of the
 * specification rather than a stub that agrees with whatever this file
 * believes. What it proves is the part that can be wrong in the code: the key
 * shape, the schema stamp, that a batch is one transaction, that a delete is a
 * delete, that a row survives being written and read back as the message it
 * came from.
 *
 * What it cannot prove is the browser: quota, a private window that refuses to
 * open a database, two tabs on one origin. Those are true things and none of
 * them is a reason to leave the logic untested.
 */

import { create, toBinary } from '@bufbuild/protobuf'
import { timestampFromDate } from '@bufbuild/protobuf/wkt'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import 'fake-indexeddb/auto'

import { Badge, entities, Holder, Item, Shelf, Ticket } from '../fixture/gen/entities.g.js'
import { CatalogListResponseSchema } from '../fixture/gen/fixture/catalog_pb.js'
import {
	BinSchema,
	HolderSchema,
	ItemSchema,
	ShelfSchema,
	type Holder as HolderMsg,
	type Item as ItemMsg,
} from '../fixture/gen/fixture/fixture_pb.js'
import { ItemSelectSchema } from '../fixture/gen/fixture/fixture_svc.g_pb.js'
import { newId } from '../fixture/id.js'
import type { EntityDesc } from '../desc.js'
import { deleteDisk, deleteOtherDisks, openDisk, openQueue } from './idb.js'
import { key, Store, Writes, type Disk } from './index.js'

/** named is the database a mirror is kept in, which a page of another deploy has to find too. */
function named(o: { name: string; identity: string }): string {
	return `orm/${encodeURIComponent(o.name)}:${encodeURIComponent(o.identity)}`
}

let at: { name: string; identity: string }
let n = 0

beforeEach(async () => {
	at = { name: 'idb', identity: `t${n++}` }
	await deleteDisk(at)
})

/** opened is a store with its mirror, filled from whatever is on disk. */
async function opened(o = at, es: readonly EntityDesc[] = entities): Promise<Store> {
	const store = Store.open(es, { ...o, disk: await openDisk(es, o) })
	await store.hydrate()

	return store
}

/** an item, with a shelf nested the way the server sends one. */
function item(name: string, at: Date, id?: Uint8Array): ItemMsg {
	return create(ItemSchema, {
		id: id ?? newId(),
		name,
		dateUpdated: timestampFromDate(at),
		shelf: create(ShelfSchema, { id: newId(), name: 'tools' }),
	})
}

describe('a reload draws what the last one had', () => {
	it('comes back with the rows, as the messages they were', async () => {
		const a = await opened()
		const v = item('saw-01', new Date('2026-01-01T00:00:00Z'))
		a.put(Item.typeName, v)
		await a.flushed()
		a.close()

		// A second store over the same name and the same caller, which is what
		// a page that was reloaded is.
		const b = await opened()

		const got = b.get<ItemMsg>(Item.typeName, v.id)
		expect(got?.name).toBe('saw-01')

		// Read back as a message and not as whatever the database happened to
		// hold: the timestamp is a `Timestamp` again, and the identifier is
		// bytes again.
		expect(got?.dateUpdated?.seconds).toBe(v.dateUpdated?.seconds)
		expect(got?.id).toEqual(v.id)

		// And the neighbour is its own row, the way it was in memory -- the
		// mirror copies the store rather than the response.
		expect(b.all(Shelf.typeName)).toHaveLength(1)
		expect(b.row(Item.typeName, v.id)?.['shelf']).toBeTypeOf('string')

		b.close()
	})

	it('does not undo something the page already read', async () => {
		const a = await opened()
		const v = item('saw-01', new Date('2026-01-01T00:00:00Z'))
		a.put(Item.typeName, v)
		await a.flushed()
		a.close()

		// The page comes back and reads the server before the mirror has been
		// waited on -- which is the ordinary race, since one is a disk and the
		// other is a request that was already in flight.
		const b = Store.open(entities, { ...at, disk: await openDisk(entities, at) })
		b.put(Item.typeName, item('saw-02', new Date('2026-06-01T00:00:00Z'), v.id))
		await b.hydrate()

		// The older copy loses, by the same rule two answers from the server
		// are ordered by. Hydrating late is safe, and that is why.
		expect(b.get<ItemMsg>(Item.typeName, v.id)?.name).toBe('saw-02')
		b.close()
	})

	it('comes back without a field the server cleared', async () => {
		const a = await opened()
		const v = item('saw-01', new Date('2026-01-01T00:00:00Z'))
		v.dateChecked = timestampFromDate(new Date('2026-01-01T00:00:00Z'))
		a.put(Item.typeName, v)
		await a.flushed()

		// The same row a day later with no check, which is the row whole:
		// the field is cleared, in memory and then on disk.
		const w = create(ItemSchema, { ...v, dateUpdated: timestampFromDate(new Date('2026-01-02T00:00:00Z')) })
		w.dateChecked = undefined
		a.put(Item.typeName, w)
		expect(a.row(Item.typeName, v.id)).not.toHaveProperty('dateChecked')
		await a.flushed()
		a.close()

		const b = await opened()
		expect(b.row(Item.typeName, v.id)).not.toHaveProperty('dateChecked')
		expect(b.get<ItemMsg>(Item.typeName, v.id)?.dateChecked).toBeUndefined()
		expect(b.row(Item.typeName, v.id)?.name).toBe('saw-01')
		b.close()
	})

	it('forgets a removal too', async () => {
		const a = await opened()
		const v = item('saw-01', new Date('2026-01-01T00:00:00Z'))
		a.put(Item.typeName, v)
		await a.flushed()

		a.apply(Item.typeName, [{ key: v.id }])
		await a.flushed()
		a.close()

		const b = await opened()
		expect(b.row(Item.typeName, v.id)).toBeUndefined()
		b.close()
	})
})

describe('a mirror read after a reply ends as though it had been read first', () => {
	const t1 = new Date('2026-01-01T00:00:00Z')
	const t2 = new Date('2026-01-02T00:00:00Z')

	/** kept writes an item to the mirror, at `at`, with a keeper, a check and a bin. */
	async function kept(at: Date): Promise<ItemMsg> {
		const a = await opened()
		const v = create(ItemSchema, {
			...item('saw-01', at),
			keeper: 'kim',
			dateChecked: timestampFromDate(t1),
			bin: create(BinSchema, { id: newId() }),
		})
		a.put(Item.typeName, v)
		await a.flushed()
		a.close()

		return v
	}

	/** unread is the next page's store, its mirror not read yet. */
	async function unread(): Promise<Store> {
		return Store.open(entities, { ...at, disk: await openDisk(entities, at) })
	}

	/** reply is what a read asking for the name, the bin and the check answered: renamed, neither of the others. */
	function reply(b: Store, v: ItemMsg, when: Date): void {
		const select = create(ItemSelectSchema, { name: true, bin: {}, dateChecked: true, dateUpdated: true })
		b.answer(
			Item.typeName,
			{ schema: ItemSelectSchema, select },
			create(ItemSchema, { id: v.id, name: 'renamed', dateUpdated: timestampFromDate(when) }),
		)
	}

	for (const [said, when] of [
		['at the same version', t1],
		['newer', t2],
	] as const) {
		it(`keeps what a reply ${said} said, and fills the rest from the mirror`, async () => {
			const v = await kept(t1)

			const b = await unread()
			reply(b, v, when)
			await b.hydrate()

			const check = (s: Store) => {
				const row = s.row(Item.typeName, v.id)

				// What the reply spoke for: changed, and cleared.
				expect(row?.name).toBe('renamed')
				expect(row).not.toHaveProperty('bin')
				expect(row).not.toHaveProperty('dateChecked')

				// What it did not: the mirror's.
				expect(row?.keeper).toBe('kim')
				expect(row?.['shelf']).toBe(key(v.shelf!.id))
			}
			check(b)

			// And that is the row on disk now, for the page after.
			await b.flushed()
			b.close()
			const c = await opened()
			check(c)
			c.close()
		})
	}

	it('takes the mirror whole where it is newer than every reply', async () => {
		const v = await kept(t2)

		const b = await unread()
		reply(b, v, t1)
		await b.hydrate()

		const row = b.row(Item.typeName, v.id)
		expect(row?.name).toBe('saw-01')
		expect(row?.['bin']).toBe(key(v.bin!.id))
		expect(row).toHaveProperty('dateChecked')
		b.close()
	})

	it('leaves gone a row a reply said is gone', async () => {
		const v = await kept(t1)

		const b = await unread()
		b.apply(Item.typeName, [{ key: v.id }])
		await b.hydrate()

		expect(b.row(Item.typeName, v.id)).toBeUndefined()
		b.close()
	})

	it('keeps the list a query answered here, and not one it dropped', async () => {
		// Two answers on disk: the list as the last page had it, and one this
		// page will drop.
		const list = (...vs: ItemMsg[]) => toBinary(CatalogListResponseSchema, create(CatalogListResponseSchema, { items: vs }))
		const old = item('saw-01', t1)
		const a = await opened()
		a.setBlob('list', list(old))
		a.setBlob('dropped', list(old))
		await a.flushed()
		a.close()

		// The list answered again before the mirror was read, with an item
		// more, and the other let go.
		const now = list(old, item('saw-02', t2))
		const b = await unread()
		b.setBlob('list', now)
		b.setBlob('dropped', undefined)
		await b.hydrate()

		expect(b.blob('list')).toEqual(now)
		expect(b.blob('dropped')).toBeUndefined()

		// And so on disk, for the page after.
		await b.flushed()
		b.close()
		const c = await opened()
		expect(c.blob('list')).toEqual(now)
		expect(c.blob('dropped')).toBeUndefined()
		c.close()
	})
})

describe('the mirror is that caller and that schema', () => {
	it('is a different mirror for a different credential', async () => {
		const a = await opened()
		const v = item('saw-01', new Date('2026-01-01T00:00:00Z'))
		a.put(Item.typeName, v)
		await a.flushed()
		a.close()

		// The same app, the same browser, another credential. Nothing here
		// leaked -- the server sent those rows to that caller -- and a screen
		// drawn from them would still be showing the wrong person's world.
		const other = { name: at.name, identity: 'somebody-else' }
		await deleteDisk(other)
		const b = await opened(other)

		expect(b.row(Item.typeName, v.id)).toBeUndefined()
		b.close()
	})

	it('throws the mirror away when the schema moved', async () => {
		const a = await opened()
		const v = item('saw-01', new Date('2026-01-01T00:00:00Z'))
		a.put(Item.typeName, v)
		await a.flushed()
		a.close()

		// A deploy in which the entity is not what it was. The rows on disk are
		// still readable and they no longer mean what reading them would
		// conclude, so they go -- rather than being drawn as a page that is
		// wrong with nothing having failed.
		const moved = entities.map((e) =>
			e.typeName !== Item.typeName
				? e
				: { ...e, schema: { ...e.schema, fields: e.schema.fields.slice(1) } },
		) as unknown as typeof entities

		const b = await opened(at, moved)
		expect(b.row(Item.typeName, v.id)).toBeUndefined()
		b.close()

		// And it really was thrown away rather than shadowed: opening again
		// with the original schema finds nothing either.
		const c = await opened()
		expect(c.row(Item.typeName, v.id)).toBeUndefined()
		c.close()
	})

	it('goes when the caller logs out', async () => {
		const a = await opened()
		const v = item('saw-01', new Date('2026-01-01T00:00:00Z'))
		a.put(Item.typeName, v)
		await a.flushed()

		// What a page that signs out does: forget and close, with nothing
		// awaited between them. The close is awaited only to know when to look.
		void a.forget()
		await a.close()

		const b = await opened()
		expect(b.row(Item.typeName, v.id)).toBeUndefined()
		expect(b.all(Shelf.typeName)).toEqual([])
		await b.close()
	})
})

describe('a mirror is closed after what it was told', () => {
	it('keeps a row written just before it closed', async () => {
		const a = await opened()
		const v = item('saw-01', new Date('2026-01-01T00:00:00Z'))
		a.put(Item.typeName, v)
		await a.close()

		const b = await opened()
		expect(b.get<ItemMsg>(Item.typeName, v.id)?.name).toBe('saw-01')
		await b.close()
	})

	it('is not held open by rows that keep arriving', async () => {
		const a = await opened()
		const closed = a.close()

		// A stream that has not stopped yet, still feeding the store.
		const late = item('saw-02', new Date('2026-01-01T00:00:00Z'))
		a.put(Item.typeName, late)
		await within(closed)

		expect(a.get<ItemMsg>(Item.typeName, late.id)?.name).toBe('saw-02')
		const b = await opened()
		expect(b.row(Item.typeName, late.id)).toBeUndefined()
		await b.close()
	})

	it('answers the same however often it is asked', async () => {
		const a = await opened()
		expect(a.close()).toBe(a.close())
		await a.close()
	})
})

describe('a forget that did not reach the mirror', () => {
	/** refusing is a mirror that cannot be cleared, and says whether it was closed. */
	function refusing(): Disk & { closed: boolean } {
		return {
			closed: false,
			async load() {
				return { rows: [], blobs: [] }
			},
			async save() {},
			async clear() {
				throw new Error('cleared nothing')
			},
			close() {
				this.closed = true
			},
		}
	}

	it('says so, and so does the close, which closes the mirror all the same', async () => {
		const disk = refusing()
		const store = Store.open(entities, { ...at, disk })
		store.put(Item.typeName, item('saw-01', new Date('2026-01-01T00:00:00Z')))

		const forgot = store.forget()
		const closed = store.close()

		await expect(forgot).rejects.toThrow('cleared nothing')
		await expect(closed).rejects.toThrow('cleared nothing')
		expect(disk.closed).toBe(true)

		// And the store forgot whatever its mirror did.
		expect(store.all(Item.typeName)).toEqual([])
	})

	it('is a forget that went well, if the next one does', async () => {
		let refuse = true
		const disk: Disk = {
			async load() {
				return { rows: [], blobs: [] }
			},
			async save() {},
			async clear() {
				if (refuse) throw new Error('cleared nothing')
			},
			close() {},
		}
		const store = Store.open(entities, { ...at, disk })

		await expect(store.forget()).rejects.toThrow('cleared nothing')
		refuse = false
		await store.forget()
		await store.close()
	})

	it('is not a row that did not reach it, which is for flushed to say', async () => {
		const disk: Disk = {
			async load() {
				return { rows: [], blobs: [] }
			},
			async save() {
				throw new Error('quota')
			},
			async clear() {},
			close() {},
		}
		const store = Store.open(entities, { ...at, disk })
		store.put(Item.typeName, item('saw-01', new Date('2026-01-01T00:00:00Z')))

		await expect(store.flushed()).rejects.toThrow('quota')
		await store.close()
	})

	it('is refused once the mirror is closed, rather than answered as done', async () => {
		const a = await opened()
		a.put(Item.typeName, item('saw-01', new Date('2026-01-01T00:00:00Z')))
		await a.close()

		await expect(a.forget()).rejects.toThrow(/closed before it was told to forget/)
	})

	it('is no failure when another page deleted the mirror, which leaves nothing of theirs', async () => {
		const a = await opened()
		a.put(Item.typeName, item('saw-01', new Date('2026-01-01T00:00:00Z')))
		await a.flushed()

		await within(deleteDisk(at))

		await a.forget()
		await a.close()
	})

	it('is one when another page moved the mirror on, which still holds it', async () => {
		const a = await opened()
		a.put(Item.typeName, item('saw-01', new Date('2026-01-01T00:00:00Z')))
		await a.flushed()

		// A later deploy's page, opening the same caller's mirror at a later
		// version: this page lets go of it, and the rows stay where that page
		// holds them.
		const later = await held(named(at), 3)
		try {
			await expect(a.forget()).rejects.toThrow(/let go/)
			await expect(a.close()).rejects.toThrow(/let go/)
		} finally {
			later.close()
		}
	})
})

/** within is `p`, or a rejection saying it waited -- for what must not hang. */
function within<T>(p: Promise<T>, ms = 2_000): Promise<T> {
	return Promise.race([
		p,
		new Promise<never>((_, no) => setTimeout(() => no(new Error(`it waited ${ms}ms`)), ms)),
	])
}

/** held is a database opened the way a page written before this let go of nothing opened it. */
function held(name: string, version: number): Promise<IDBDatabase> {
	return new Promise((ok, no) => {
		const r = indexedDB.open(name, version)
		r.onsuccess = () => ok(r.result)
		r.onerror = () => no(r.error)
	})
}

describe('a mirror another page holds', () => {
	it('is let go when another page deletes it, rather than holding that up', async () => {
		const a = await opened()
		const v = item('saw-01', new Date('2026-01-01T00:00:00Z'))
		a.put(Item.typeName, v)
		await a.flushed()

		// `a` is still open: a tab on this store, and another page wiping it.
		await within(deleteDisk(at))

		// The store goes on in memory, and what needs the disk says why it
		// cannot have it.
		expect(a.row(Item.typeName, v.id)).toBeDefined()
		await expect(a.writes.add({ id: 'x', method: 'fixture.ItemService/Add', input: new Uint8Array(), at: 0 })).rejects.toThrow(
			/let go/,
		)
	})

	it('is refused, rather than waited on, while an older page holds it at an older version', async () => {
		const old = await held(named(at), 1)

		await expect(within(openDisk(entities, at))).rejects.toThrow(/another page holds/)
		old.close()

		// And once it has let go, it opens.
		const b = await opened()
		b.close()
	})
})

describe('a mirror nobody will open again', () => {
	/** names is every database this origin has. */
	async function names(): Promise<(string | undefined)[]> {
		return (await indexedDB.databases()).map((v) => v.name)
	}

	it('goes once somebody else is using the app', async () => {
		const theirs = { name: at.name, identity: `${at.identity}-other` }
		const another = { name: `${at.name}-other`, identity: at.identity }
		const prefixed = { name: `${at.name}:x`, identity: at.identity }

		for (const o of [at, theirs, another, prefixed]) {
			const s = await opened(o)
			s.put(Item.typeName, item('saw-01', new Date('2026-01-01T00:00:00Z')))
			await s.flushed()
			s.close()
		}

		await deleteOtherDisks(at)

		const left = await names()
		expect(left).toContain(named(at))
		expect(left).not.toContain(named(theirs))

		// Other apps', including one whose name begins with this one's.
		expect(left).toContain(named(another))
		expect(left).toContain(named(prefixed))

		for (const o of [another, prefixed]) await deleteDisk(o)
	})

	it('does not wait on a page that will not let go', async () => {
		const theirs = { name: at.name, identity: `${at.identity}-other` }
		const old = await held(named(theirs), 2)

		await within(deleteOtherDisks(at))
		old.close()
	})
})

describe('writing out stays behind the reads', () => {
	it('costs one transaction for a batch, however many rows it carried', async () => {
		const writes: number[] = []
		const disk: Disk = {
			async load() {
				return { rows: [], blobs: [] }
			},
			async save(changes) {
				writes.push([...changes.rows].length)
			},
			async clear() {},
			close() {},
		}

		const store = Store.open(entities, { ...at, disk })

		// Three items, each carrying a shelf of its own: six rows, one call.
		store.put(
			Item.typeName,
			item('a', new Date('2026-01-01T00:00:00Z')),
			item('b', new Date('2026-01-01T00:00:00Z')),
			item('c', new Date('2026-01-01T00:00:00Z')),
		)
		await store.flushed()

		expect(writes).toEqual([6])
	})

	it('says so when the disk refused, and goes on being right', async () => {
		const disk: Disk = {
			async load() {
				return { rows: [], blobs: [] }
			},
			async save() {
				throw new Error('quota')
			},
			async clear() {},
			close() {},
		}

		const store = Store.open(entities, { ...at, disk })
		const v = item('saw-01', new Date('2026-01-01T00:00:00Z'))
		store.put(Item.typeName, v)

		// The write did not throw and the row is there: memory is the truth,
		// and a mirror that failed costs the mirror.
		expect(store.get<ItemMsg>(Item.typeName, v.id)?.name).toBe('saw-01')

		await expect(store.flushed()).rejects.toThrow('quota')
	})
})

describe('the mirror does not grow forever', () => {
	const day = 24 * 60 * 60 * 1000

	beforeEach(() => {
		// Only the clock. Faking timers as well would stop `fake-indexeddb`,
		// which is asynchronous by the same mechanism a real one is.
		vi.useFakeTimers({ toFake: ['Date'] })
		vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	/** kept is how many entries the mirror is holding, read past the store. */
	async function kept(o: typeof at): Promise<number> {
		const disk = await openDisk(entities, o, { keep: Infinity })
		const held = await disk.load()
		const n = [...held.rows].length + [...held.blobs].length
		disk.close()

		return n
	}

	it('drops what has not been written for a while, and keeps what has', async () => {
		const a = Store.open(entities, { ...at, disk: await openDisk(entities, at, { keep: 7 * day }) })
		a.put(Item.typeName, item('old', new Date('2026-01-01T00:00:00Z')))
		await a.flushed()
		a.close()

		vi.setSystemTime(new Date('2026-01-06T00:00:00Z'))

		const b = Store.open(entities, { ...at, disk: await openDisk(entities, at, { keep: 7 * day }) })
		b.put(Item.typeName, item('new', new Date('2026-01-06T00:00:00Z')))
		await b.flushed()
		b.close()

		// Nine days after the first was written and four after the second.
		vi.setSystemTime(new Date('2026-01-10T00:00:00Z'))

		const c = Store.open(entities, { ...at, disk: await openDisk(entities, at, { keep: 7 * day }) })
		await c.hydrate()

		const names = c.all(Item.typeName).map((v) => v['name'])
		expect(names).toEqual(['new'])
		c.close()

		// And it is gone from the disk, not merely skipped on the way in --
		// otherwise the mirror still grows and only the reading is bounded.
		// One item and the shelf it carried.
		expect(await kept(at)).toBe(2)
	})

	it('counts from when this last wrote it, not from what the server stamped', async () => {
		// A row the server has not changed since 2020 and this fetched today is
		// current. Expiring by `dateUpdated` would throw away exactly the rows
		// that never change.
		const a = Store.open(entities, { ...at, disk: await openDisk(entities, at, { keep: 7 * day }) })
		a.put(Item.typeName, item('ancient', new Date('2020-01-01T00:00:00Z')))
		await a.flushed()
		a.close()

		vi.setSystemTime(new Date('2026-01-03T00:00:00Z'))

		const b = Store.open(entities, { ...at, disk: await openDisk(entities, at, { keep: 7 * day }) })
		await b.hydrate()
		expect(b.all(Item.typeName)).toHaveLength(1)
		b.close()
	})

	it('keeps everything when told to', async () => {
		const a = Store.open(entities, { ...at, disk: await openDisk(entities, at, { keep: Infinity }) })
		a.put(Item.typeName, item('forever', new Date('2026-01-01T00:00:00Z')))
		await a.flushed()
		a.close()

		vi.setSystemTime(new Date('2030-01-01T00:00:00Z'))

		const b = Store.open(entities, { ...at, disk: await openDisk(entities, at, { keep: Infinity }) })
		await b.hydrate()
		expect(b.all(Item.typeName)).toHaveLength(1)
		b.close()
	})
})

describe('a row comes back as it was', () => {
	it('whatever its key is, and whatever its edges name', async () => {
		const v = create(HolderSchema, {
			id: newId(),
			name: 'kim',
			badge: { ident: newId(), label: 'red' },
			locker: { code: 'A/1', label: 'by the door' },
			ticket: { number: 9007199254740993n, label: 'one past' },
		})
		const a = await opened()
		a.put(Holder.typeName, v)
		await a.close()

		const b = await opened()
		const got = b.get<HolderMsg>(Holder.typeName, v.id)
		expect(got?.locker?.code).toBe('A/1')
		expect(got?.ticket?.number).toBe(9007199254740993n)
		expect(b.row(Badge.typeName, got!.badge!.ident)?.['label']).toBe('red')
		expect(b.get(Ticket.typeName, 9007199254740993n)).toMatchObject({ number: 9007199254740993n, label: 'one past' })
		await b.close()
	})

	it('and so does a message inside it, its defaults with it', async () => {
		const v = item('saw-01', new Date('2026-01-01T00:00:00Z'))
		v.size = create(ItemSchema, { size: { width: 2 } }).size!
		const a = await opened()
		a.put(Item.typeName, v)
		expect((a.row(Item.typeName, v.id)?.['size'] as { depth: number }).depth).toBe(0)
		await a.close()

		const b = await opened()
		expect(b.row(Item.typeName, v.id)?.['size']).toMatchObject({ width: 2 })
		expect((b.row(Item.typeName, v.id)?.['size'] as { depth: number }).depth).toBe(0)
		expect(b.get<ItemMsg>(Item.typeName, v.id)?.size?.depth).toBe(0)
		await b.close()
	})

	it('but not where a field is of another type now, or an entity of another key', async () => {
		const v = item('saw-01', new Date('2026-01-01T00:00:00Z'))
		const moved = (f: (e: EntityDesc) => EntityDesc) =>
			(entities as readonly EntityDesc[]).map((e) => (e.typeName === Item.typeName ? f(e) : e))

		for (const es of [
			moved((e) => ({ ...e, key: 'serial' })),
			moved((e) => ({
				...e,
				schema: {
					...e.schema,
					fields: e.schema.fields.map((f) => (f.localName === 'keeper' ? { ...f, scalar: 5 } : f)),
				} as EntityDesc['schema'],
			})),
		]) {
			const a = await opened()
			a.put(Item.typeName, v)
			await a.close()

			await (await opened(at, es)).close()
			const c = await opened()
			expect(c.all(Item.typeName)).toEqual([])
			await c.close()
		}
	})
})

describe('what a database is called', () => {
	const names = async () => (await indexedDB.databases()).map((v) => v.name)

	it('begins with what the app says, and each app sweeps its own', async () => {
		const mine = { ...at, prefix: 'mine' }
		const theirs = { ...mine, identity: 'other' }
		for (const o of [at, mine, theirs]) (await openDisk(entities, o)).close()
		expect(await names()).toContain(`mine/${at.name}:${at.identity}`)

		await deleteOtherDisks(mine)
		expect(await names()).not.toContain(`mine/${at.name}:other`)
		expect(await names()).toContain(`mine/${at.name}:${at.identity}`)
		expect(await names()).toContain(named(at))
		await deleteDisk(mine)
	})

	it('is not another caller\'s, whatever is in an identity', async () => {
		const a = { name: at.name, identity: `${at.identity}:x/y` }
		const b = { name: `${at.name}:${at.identity}`, identity: 'x/y' }
		const s = await opened(a)
		s.put(Item.typeName, item('saw-01', new Date('2026-01-01T00:00:00Z')))
		await s.close()

		const t = await opened(b)
		expect(t.all(Item.typeName)).toEqual([])
		await t.close()

		// Swept by its own app, colon and all, and not by the other.
		await deleteOtherDisks({ name: at.name, identity: 'me' })
		expect(await names()).not.toContain(named(a))
		expect(await names()).toContain(named(b))
		await deleteDisk(b)
	})
})

describe('a queue of its own', () => {
	const write = (id: string) => ({ id, method: 'fixture.ItemService/Add', input: new Uint8Array([1]), at: 0 })

	it('keeps writes, with what was said of them, past the page and past the mirrors', async () => {
		interface Meta {
			readonly why: string
			readonly since: Date
		}
		const meta: Meta = { why: 'broken', since: new Date(0) }

		const disk = await openQueue<Meta>(at)
		const writes = new Writes<Meta>(disk, () => {})
		await writes.add({ ...write('b'), meta })
		await writes.add(write('a'))
		disk.close()

		await deleteOtherDisks({ name: at.name, identity: 'somebody-else' })
		await deleteDisk(at)

		const again = await openQueue<Meta>(at)
		const back = new Writes<Meta>(again, () => {})
		await back.reload()
		expect(back.all()).toEqual([write('a'), { ...write('b'), meta }])
		again.close()
	})

	it('is kept through a schema that moved, as a mirror\'s own is', async () => {
		const a = await opened()
		await a.writes.add(write('a'))
		await a.close()

		const b = await opened(at, entities.slice(1))
		expect(b.writes.all()).toEqual([write('a')])
		await b.close()
	})
})
