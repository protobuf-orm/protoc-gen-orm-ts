/** The store, over the fixture's declarations and the messages of its contract. */

import { create, type MessageInitShape } from '@bufbuild/protobuf'
import { timestampFromDate } from '@bufbuild/protobuf/wkt'
import { beforeEach, describe, expect, it } from 'vitest'

import { Badge, Bin, entities, Holder, Item, Locker, Shelf, Shift, Ticket } from '../fixture/gen/entities.g.js'
import {
	BadgeSchema,
	BinSchema,
	HolderSchema,
	ItemSchema,
	LockerSchema,
	ShelfSchema,
	Weekday,
	type Holder as HolderMsg,
	type Item as ItemMsg,
	type Shelf as ShelfMsg,
} from '../fixture/gen/fixture/fixture_pb.js'
import { ItemSelectSchema, ShelfSelectSchema } from '../fixture/gen/fixture/fixture_svc.g_pb.js'
import { newId } from '../fixture/id.js'
import { key, Store, type Disk, type Selected } from './index.js'

let store: Store
let n = 0

beforeEach(() => {
	store = Store.open(entities, { name: 'store', identity: `t${n++}` })
})

/** an item, with a shelf nested the way the server sends one. */
function item(name: string, at: Date, shelf?: { id: Uint8Array; name: string }): ItemMsg {
	const t = shelf ?? { id: newId(), name: 'tools' }

	return create(ItemSchema, {
		id: newId(),
		name,
		dateUpdated: timestampFromDate(at),
		shelf: create(ShelfSchema, { id: t.id, name: t.name }),
	})
}

/** selected is an item's select, as a request carries one. */
function selected(v: MessageInitShape<typeof ItemSelectSchema>): Selected {
	return { schema: ItemSelectSchema, select: create(ItemSelectSchema, v) }
}

describe('a store holds rows and not replies', () => {
	it('takes a nested response apart', () => {
		const v = item('saw-01', new Date())
		store.put(Item.typeName, v)

		// The item is a row with a key where its shelf was.
		const row = store.row(Item.typeName, v.id)
		expect(row).toBeDefined()
		expect(row?.name).toBe('saw-01')
		expect(row?.['shelf']).toBe(key(v.shelf!.id))

		// And the shelf is a row of its own, once, in its own table -- which is
		// what makes a rename land everywhere rather than in one of six copies.
		const shelves = store.all(Shelf.typeName)
		expect(shelves).toHaveLength(1)
		expect(shelves[0]?.name).toBe('tools')
	})

	it('reads a row back as the message it came from', () => {
		const v = item('saw-01', new Date())
		store.put(Item.typeName, v)

		const got = store.get<ItemMsg>(Item.typeName, v.id)
		expect(got?.name).toBe('saw-01')
		expect(got?.id).toEqual(v.id)

		// The neighbour comes back as a reference and not as a copy: reading it
		// is one lookup by primary key, rather than a join nobody asked for.
		expect(got?.shelf?.id).toBeDefined()
		expect(got?.shelf?.name).toBe('')
	})

	it('keeps one copy of a row two responses carried', () => {
		const t = { id: newId(), name: 'tools' }
		store.put(Item.typeName, item('saw-01', new Date(), t), item('saw-02', new Date(), t))

		expect(store.all(Shelf.typeName).length).toBe(1)
		expect(store.all(Item.typeName).length).toBe(2)
	})
})

describe('two answers about one row are put in order', () => {
	it('a stale answer does not overwrite a fresh one', () => {
		const early = item('saw-01', new Date('2026-01-01T00:00:00Z'))

		const late = create(ItemSchema, {
			...early,
			name: 'renamed',
			dateUpdated: timestampFromDate(new Date('2026-01-02T00:00:00Z')),
		})

		// The late one first, and the early one after it -- which is what a
		// snapshot racing an event looks like, and what a queue of writes draining after
		// a restart looks like.
		store.put(Item.typeName, late)
		store.put(Item.typeName, early)

		const got = store.get<ItemMsg>(Item.typeName, early.id)
		expect(got?.name).toBe('renamed')
	})

	it('a fresh answer does overwrite a stale one', () => {
		const early = item('saw-01', new Date('2026-01-01T00:00:00Z'))
		const late = create(ItemSchema, {
			...early,
			name: 'renamed',
			dateUpdated: timestampFromDate(new Date('2026-01-02T00:00:00Z')),
		})

		store.put(Item.typeName, early)
		store.put(Item.typeName, late)

		const got = store.get<ItemMsg>(Item.typeName, early.id)
		expect(got?.name).toBe('renamed')
	})

	it('a partial answer does not erase what it was not asked for', () => {
		const v = item('saw-01', new Date('2026-01-01T00:00:00Z'))
		store.put(Item.typeName, v)

		// What a request that selected only the name looks like coming back.
		const thin = create(ItemSchema, {
			id: v.id,
			name: 'renamed',
			dateUpdated: timestampFromDate(new Date('2026-01-02T00:00:00Z')),
		})
		store.answer(Item.typeName, selected({ name: true, dateUpdated: true }), thin)

		const row = store.row(Item.typeName, v.id)
		expect(row?.name).toBe('renamed')
		expect(row?.['shelf']).toBeTypeOf('string')
		expect(row?.['shelf']).not.toBe('')
	})

	it('a reference-only neighbour does not replace the whole one', () => {
		const t = { id: newId(), name: 'tools' }
		store.put(Item.typeName, item('saw-01', new Date(), t))

		// A second item whose shelf came back as nothing but its identifier,
		// which is what a request that did not select it looks like. Storing
		// that as if it were the row would leave the shelf nameless.
		const bare = create(ItemSchema, {
			id: newId(),
			name: 'saw-02',
			dateUpdated: timestampFromDate(new Date()),
			shelf: create(ShelfSchema, { id: t.id }),
		})
		store.put(Item.typeName, bare)

		const shelves = store.all(Shelf.typeName)
		expect(shelves).toHaveLength(1)
		expect(shelves[0]?.name).toBe('tools')
	})
})

describe('a reply says what it was asked', () => {
	const t1 = new Date('2026-01-01T00:00:00Z')
	const t2 = new Date('2026-01-02T00:00:00Z')

	/** whole is an item as a read with no select answers it: every field, and each edge. */
	function whole(at: Date): ItemMsg {
		return create(ItemSchema, {
			...item('saw-01', at),
			keeper: 'kim',
			dateChecked: timestampFromDate(t1),
			bin: create(BinSchema, { id: newId() }),
		})
	}

	/** thin is the same item carrying only what is given, at `at`. */
	function thin(v: ItemMsg, at: Date, more: { name?: string } = {}): ItemMsg {
		return create(ItemSchema, { id: v.id, dateUpdated: timestampFromDate(at), ...more })
	}

	for (const [said, at] of [
		['newer', t2],
		['at the same version', t1],
	] as const) {
		it(`keeps what a narrower select did not ask for, ${said}`, () => {
			const v = whole(t1)
			store.put(Item.typeName, v)

			store.answer(Item.typeName, selected({ name: true, dateUpdated: true }), thin(v, at, { name: 'renamed' }))

			const row = store.row(Item.typeName, v.id)
			expect(row?.name).toBe('renamed')

			// A scalar, an edge and a moment, none of which it asked for: what
			// the message reads there is its default, and the store does not
			// take that for an answer.
			expect(row?.keeper).toBe('kim')
			expect(row?.['bin']).toBe(key(v.bin!.id))
			expect(row?.['shelf']).toBe(key(v.shelf!.id))
			expect(store.get<ItemMsg>(Item.typeName, v.id)?.dateChecked?.seconds).toBe(v.dateChecked?.seconds)
		})
	}

	it('clears an edge and a moment it asked for and did not get', () => {
		const v = whole(t1)
		store.put(Item.typeName, v)

		store.answer(Item.typeName, selected({ bin: {}, dateChecked: true, dateUpdated: true }), thin(v, t2))

		const row = store.row(Item.typeName, v.id)
		expect(row).not.toHaveProperty('bin')
		expect(row).not.toHaveProperty('dateChecked')

		// Read back as the message, they are unset rather than empty.
		const got = store.get<ItemMsg>(Item.typeName, v.id)
		expect(got?.bin).toBeUndefined()
		expect(got?.dateChecked).toBeUndefined()

		// And what it did not ask for is what it was.
		expect(row?.keeper).toBe('kim')
		expect(row?.['shelf']).toBe(key(v.shelf!.id))
	})

	it('asks for every column with `all`, and for an edge only as its reference', () => {
		const v = whole(t1)
		store.put(Item.typeName, v)

		// `all` with no select of its own for an edge reads the edge's key,
		// which is the reference: so an edge that came back with none is
		// cleared, as a column is.
		store.answer(Item.typeName, selected({ all: true }), thin(v, t2, { name: 'renamed' }))

		const row = store.row(Item.typeName, v.id)
		expect(row?.name).toBe('renamed')
		expect(row?.keeper).toBe('')
		expect(row).not.toHaveProperty('bin')
		expect(row).not.toHaveProperty('dateChecked')
	})

	it('reads a message with nothing said of it as the whole row', () => {
		const v = whole(t1)
		store.put(Item.typeName, v)

		// `put` is what a reply to a request with no select is, and such a
		// reply is every field: one that did not come is one that is not there.
		store.put(Item.typeName, thin(v, t2, { name: 'renamed' }))

		const row = store.row(Item.typeName, v.id)
		expect(row?.name).toBe('renamed')
		expect(row?.keeper).toBe('')
		expect(row).not.toHaveProperty('bin')
		expect(row).not.toHaveProperty('shelf')
		expect(row).not.toHaveProperty('dateChecked')
	})

	it('clears what a change carries no more of', () => {
		const v = whole(t1)
		store.put(Item.typeName, v)

		const w = create(ItemSchema, { ...v, dateUpdated: timestampFromDate(t2) })
		w.dateChecked = undefined
		w.bin = undefined
		store.apply(Item.typeName, [{ key: v.id, value: w }])

		const row = store.row(Item.typeName, v.id)
		expect(row).not.toHaveProperty('dateChecked')
		expect(row).not.toHaveProperty('bin')
		expect(row?.keeper).toBe('kim')
	})

	it('writes a neighbour by what its edge asked of it', () => {
		const shelf = newId()
		const outer = newId()
		const c = create(BinSchema, {
			id: newId(),
			name: 'bay-1',
			shelf: create(ShelfSchema, { id: shelf }),
			within: create(BinSchema, { id: outer }),
		})
		store.put(Bin.typeName, c)

		const v = whole(t1)
		v.bin = create(BinSchema, { id: c.id, name: 'bay-2' })
		store.answer(Item.typeName, selected({ name: true, dateUpdated: true, bin: { name: true } }), v)

		// The bin is a row of its own, and its edge's select asked it for its
		// name and nothing else.
		const row = store.row(Bin.typeName, c.id)
		expect(row?.name).toBe('bay-2')
		expect(row?.['shelf']).toBe(key(shelf))
		expect(row?.['within']).toBe(key(outer))
	})

	it('does not write a neighbour that came back as its key alone', () => {
		const c = create(BinSchema, { id: newId(), name: 'bay-1' })
		store.put(Bin.typeName, c)

		// An edge asked for whose row the caller may not see: the server
		// answers it as the reference, and the neighbour is not a row that
		// lost its name.
		const v = whole(t1)
		v.bin = create(BinSchema, { id: c.id })
		store.answer(Item.typeName, selected({ dateUpdated: true, bin: { name: true } }), v)

		expect(store.row(Item.typeName, v.id)?.['bin']).toBe(key(c.id))
		expect(store.row(Bin.typeName, c.id)?.name).toBe('bay-1')
	})

	it('writes nothing from an older reply, nor from one with no version over one with', () => {
		const v = whole(t2)
		store.put(Item.typeName, v)

		store.answer(Item.typeName, selected({ name: true, bin: {}, dateUpdated: true }), thin(v, t1, { name: 'old' }))
		store.answer(Item.typeName, selected({ name: true, bin: {} }), create(ItemSchema, { id: v.id, name: 'none' }))
		store.put(Item.typeName, create(ItemSchema, { id: v.id, name: 'none' }))

		const row = store.row(Item.typeName, v.id)
		expect(row?.name).toBe('saw-01')
		expect(row?.['bin']).toBe(key(v.bin!.id))
	})
})

describe('a stream keeps it up to date', () => {
	it('writes what a change carries', () => {
		const v = item('saw-01', new Date())
		store.apply(Item.typeName, [{ key: v.id, value: v }])

		expect((store.get<ItemMsg>(Item.typeName, v.id))?.name).toBe('saw-01')
	})

	it('takes a row away when the value is absent', () => {
		const v = item('saw-01', new Date())
		store.put(Item.typeName, v)

		// Which is the whole of how a removal is said: the row is named, the
		// value is not there, and the RPC that did it says what happened. There
		// is no tombstone to recognise.
		store.apply(Item.typeName, [{ key: v.id }])

		expect(store.get(Item.typeName, v.id)).toBeUndefined()
	})
})

describe('a store belongs to whoever it was opened for', () => {
	it('another credential is another store', () => {
		const v = item('saw-01', new Date())
		store.put(Item.typeName, v)

		const other = Store.open(entities, { name: 'store', identity: 'somebody-else' })

		// Nothing leaked -- the server never sent this to them. What is wrong
		// without this is the screen: rows a narrowed credential can no longer
		// read, still drawn.
		expect(other.get(Item.typeName, v.id)).toBeUndefined()

		other.forget()
	})

	it('forgetting throws the copy away', () => {
		const v = item('saw-01', new Date())
		store.put(Item.typeName, v)

		let told = 0
		store.subscribe([store.rowKey(Item.typeName, v.id)], () => told++)

		store.forget()

		expect(store.get(Item.typeName, v.id)).toBeUndefined()

		// And everything drawn from those rows hears about it, because a screen
		// drawn from rows that are gone is a screen showing what is not there.
		expect(told).toBe(1)
	})
})

describe('a change tells whoever is drawing it', () => {
	it('says so when a row is written', () => {
		const v = item('saw-01', new Date('2026-01-01T00:00:00Z'))
		store.put(Item.typeName, v)

		let told = 0
		store.subscribe([store.rowKey(Item.typeName, v.id)], () => told++)

		store.put(
			Item.typeName,
			create(ItemSchema, {
				...v,
				name: 'renamed',
				dateUpdated: timestampFromDate(new Date('2026-01-02T00:00:00Z')),
			}),
		)

		expect(told).toBe(1)
		expect(store.get<ItemMsg>(Item.typeName, v.id)?.name).toBe('renamed')
	})

	it('says nothing when the answer was stale', () => {
		const late = item('saw-01', new Date('2026-01-02T00:00:00Z'))
		store.put(Item.typeName, late)

		let told = 0
		store.subscribe([store.rowKey(Item.typeName, late.id)], () => told++)

		// The one that lost the ordering. Nothing changed, so nothing rendered:
		// a store that told its subscribers about every arrival would redraw the
		// page for answers it decided to ignore.
		store.put(
			Item.typeName,
			create(ItemSchema, {
				...late,
				name: 'older',
				dateUpdated: timestampFromDate(new Date('2026-01-01T00:00:00Z')),
			}),
		)

		expect(told).toBe(0)
	})

	it('says it once for a response carrying many rows', () => {
		const t = { id: newId(), name: 'tools' }
		store.put(Item.typeName, item('saw-01', new Date(), t))

		let told = 0
		store.subscribe([store.rowKey(Shelf.typeName, t.id)], () => told++)

		// Twenty rows all naming the same shelf is one change to a screen. A
		// subscriber told twenty times renders nineteen frames nobody asked for.
		store.put(
			Item.typeName,
			...Array.from({ length: 20 }, (_, i) => item(`saw-${i}`, new Date(), { ...t, name: 'renamed' })),
		)

		expect(told).toBe(1)
	})

	it('says so when a stream takes a row away', () => {
		const v = item('saw-01', new Date())
		store.put(Item.typeName, v)

		let told = 0
		store.subscribe([store.rowKey(Item.typeName, v.id)], () => told++)

		store.apply(Item.typeName, [{ key: v.id }])

		expect(told).toBe(1)
		expect(store.get(Item.typeName, v.id)).toBeUndefined()
	})

	it('stops when the subscription does', () => {
		const v = item('saw-01', new Date('2026-01-01T00:00:00Z'))
		store.put(Item.typeName, v)

		let told = 0
		const off = store.subscribe([store.rowKey(Item.typeName, v.id)], () => told++)
		off()

		store.apply(Item.typeName, [{ key: v.id }])

		expect(told).toBe(0)
	})
})

describe('a key of any name and kind', () => {
	it('is what a row is held under', () => {
		const a = create(BadgeSchema, { ident: newId(), label: 'red' })
		const b = create(BadgeSchema, { ident: newId(), label: 'blue' })
		store.put(Badge.typeName, a, b)
		store.put(Locker.typeName, create(LockerSchema, { code: 'A/1', label: 'by the door' }))

		expect(store.all(Badge.typeName)).toHaveLength(2)
		expect(store.get(Badge.typeName, a.ident)).toEqual(a)
		expect(store.row(Locker.typeName, 'A/1')?.['label']).toBe('by the door')

		store.apply(Badge.typeName, [{ key: a.ident }])
		store.apply(Locker.typeName, [{ key: 'A/1' }])
		expect(store.row(Badge.typeName, a.ident)).toBeUndefined()
		expect(store.row(Locker.typeName, 'A/1')).toBeUndefined()
	})

	it('writes nothing for a message that names no row', () => {
		store.put(Badge.typeName, create(BadgeSchema, { label: 'red' }))
		expect(store.all(Badge.typeName)).toEqual([])
	})

	it('is what an edge to one holds, and is read back through it', () => {
		const badge = newId()
		const v = create(HolderSchema, {
			id: newId(),
			badge: { ident: badge, label: 'red' },
			locker: { code: 'cafe', label: 'by the door' },
			ticket: { number: 9007199254740993n, label: 'one past' },
			shift: { day: Weekday.TUESDAY, label: 'late' },
		})
		store.put(Holder.typeName, v)

		expect(store.row(Holder.typeName, v.id)).toMatchObject({
			badge: key(badge),
			locker: 'cafe',
			ticket: '9007199254740993',
			shift: '2',
		})
		expect(store.row(Badge.typeName, badge)?.['label']).toBe('red')
		expect(store.row(Locker.typeName, 'cafe')?.['label']).toBe('by the door')
		expect(store.row(Ticket.typeName, 9007199254740993n)?.['label']).toBe('one past')
		expect(store.row(Shift.typeName, Weekday.TUESDAY)?.['label']).toBe('late')

		// A code that reads as hex is a code, and not bytes.
		const got = store.get<HolderMsg>(Holder.typeName, v.id)
		expect(got?.badge?.ident).toEqual(badge)
		expect(got?.locker?.code).toBe('cafe')
		expect(got?.ticket?.number).toBe(9007199254740993n)
		expect(got?.shift?.day).toBe(Weekday.TUESDAY)
	})

	it('does not write a neighbour that is its key alone', () => {
		store.put(Locker.typeName, create(LockerSchema, { code: 'A1', label: 'by the door' }))
		store.put(Holder.typeName, create(HolderSchema, { id: newId(), locker: { code: 'A1' } }))

		expect(store.row(Locker.typeName, 'A1')?.['label']).toBe('by the door')
	})
})

describe('an edge that is a list', () => {
	const t1 = timestampFromDate(new Date('2026-01-01T00:00:00Z'))
	const t2 = timestampFromDate(new Date('2026-01-02T00:00:00Z'))
	const asked = (v: MessageInitShape<typeof ShelfSelectSchema>): Selected => ({
		schema: ShelfSelectSchema,
		select: create(ShelfSelectSchema, v),
	})

	/** shelf is one with two items on it, put as a whole. */
	function shelf(): ShelfMsg {
		const v = create(ShelfSchema, {
			id: newId(),
			name: 'tools',
			dateUpdated: t1,
			items: [
				{ id: newId(), name: 'saw' },
				{ id: newId(), name: 'axe' },
			],
		})
		store.put(Shelf.typeName, v)

		return v
	}

	it('is a list of keys, and its rows are rows', () => {
		const v = shelf()
		const keys = v.items.map((i) => key(i.id))
		expect(store.row(Shelf.typeName, v.id)?.['items']).toEqual(keys)
		expect(store.all(Item.typeName).map((r) => r['name'])).toEqual(['saw', 'axe'])

		const got = store.get<ShelfMsg>(Shelf.typeName, v.id)
		expect(got?.items.map((i) => i.id)).toEqual(v.items.map((i) => i.id))
		expect(got?.items[0]?.name).toBe('')
	})

	for (const [said, select] of [
		['that does not name it', { name: true, dateUpdated: true }],
		['of every column, which it is in none of', { all: true }],
	] as const) {
		it(`is left as it is held by a select ${said}`, () => {
			const v = shelf()
			store.answer(Shelf.typeName, asked(select), create(ShelfSchema, { id: v.id, name: 'renamed', dateUpdated: t2 }))

			const row = store.row(Shelf.typeName, v.id)
			expect(row?.['name']).toBe('renamed')
			expect(row?.['items']).toEqual(v.items.map((i) => key(i.id)))
		})
	}

	it('is what arrived where the select names it, empty included', () => {
		const v = shelf()
		const [saw] = v.items

		// The list as it is now, its items read by the edge's own select.
		store.answer(
			Shelf.typeName,
			asked({ items: { keeper: true }, dateUpdated: true }),
			create(ShelfSchema, { id: v.id, dateUpdated: t2, items: [{ id: saw!.id, keeper: 'kim' }] }),
		)
		expect(store.row(Shelf.typeName, v.id)?.['items']).toEqual([key(saw!.id)])
		expect(store.row(Shelf.typeName, v.id)?.['name']).toBe('tools')
		expect(store.row(Item.typeName, saw!.id)).toMatchObject({ name: 'saw', keeper: 'kim' })

		store.answer(Shelf.typeName, asked({ items: {}, dateUpdated: true }), create(ShelfSchema, { id: v.id, dateUpdated: t2 }))
		expect(store.row(Shelf.typeName, v.id)?.['items']).toEqual([])
	})
})

describe('a member of a oneof', () => {
	const t1 = new Date('2026-01-01T00:00:00Z')
	const t2 = new Date('2026-01-02T00:00:00Z')

	it('is held under its own name and read back under the oneof', () => {
		// Zero, which is a drawer: it is there because it was set.
		const v = create(ItemSchema, { ...item('saw-01', t1), spot: { case: 'drawer', value: 0 } })
		store.put(Item.typeName, v)

		expect(store.row(Item.typeName, v.id)).toMatchObject({ drawer: 0 })
		expect(store.row(Item.typeName, v.id)).not.toHaveProperty('aisle')
		expect(store.get<ItemMsg>(Item.typeName, v.id)?.spot).toEqual({ case: 'drawer', value: 0 })
	})

	it('takes the place of the other, whether or not the other was asked for', () => {
		const v = create(ItemSchema, { ...item('saw-01', t1), spot: { case: 'aisle', value: 'B' } })
		store.put(Item.typeName, v)

		store.answer(
			Item.typeName,
			selected({ drawer: true, dateUpdated: true }),
			create(ItemSchema, { id: v.id, dateUpdated: timestampFromDate(t2), spot: { case: 'drawer', value: 3 } }),
		)
		expect(store.row(Item.typeName, v.id)).not.toHaveProperty('aisle')
		expect(store.get<ItemMsg>(Item.typeName, v.id)?.spot).toEqual({ case: 'drawer', value: 3 })
	})

	it('is text where it is bytes, and bytes again when it is read back', () => {
		const tag = new Uint8Array([0xca, 0xfe])
		const v = create(ItemSchema, { ...item('saw-01', t1), spot: { case: 'tag', value: tag } })
		store.put(Item.typeName, v)

		expect(store.row(Item.typeName, v.id)?.['tag']).toBe('cafe')
		expect(store.get<ItemMsg>(Item.typeName, v.id)?.spot).toEqual({ case: 'tag', value: tag })
	})

	it('is each in turn, as whole replies say so', () => {
		const v = item('saw-01', t1)
		for (const [i, spot] of (
			[
				{ case: 'aisle', value: 'B' },
				{ case: 'drawer', value: 3 },
				{ case: undefined },
				{ case: 'aisle', value: '' },
			] as ItemMsg['spot'][]
		).entries()) {
			store.put(Item.typeName, create(ItemSchema, { ...v, dateUpdated: timestampFromDate(new Date(+t1 + i)), spot }))
			expect(store.get<ItemMsg>(Item.typeName, v.id)?.spot).toEqual(spot)
		}
	})

	it('is enough to make a neighbour a row, whatever it is set to', () => {
		const id = newId()
		store.put(
			Shelf.typeName,
			create(ShelfSchema, { id: newId(), items: [{ id, spot: { case: 'drawer', value: 0 } }, { id: newId() }] }),
		)
		expect(store.all(Item.typeName)).toHaveLength(1)
		expect(store.row(Item.typeName, id)?.['drawer']).toBe(0)
	})

	it('is cleared when it was asked for and did not come, and kept when it was not', () => {
		const v = create(ItemSchema, { ...item('saw-01', t1), spot: { case: 'aisle', value: 'B' } })
		store.put(Item.typeName, v)

		const thin = create(ItemSchema, { id: v.id, dateUpdated: timestampFromDate(t2) })
		store.answer(Item.typeName, selected({ drawer: true, dateUpdated: true }), thin)
		expect(store.row(Item.typeName, v.id)?.['aisle']).toBe('B')

		store.answer(Item.typeName, selected({ aisle: true, dateUpdated: true }), thin)
		expect(store.get<ItemMsg>(Item.typeName, v.id)?.spot.case).toBeUndefined()
	})
})

describe('an entity with no version', () => {
	it('is what arrived last', () => {
		const v = create(BinSchema, { id: newId(), name: 'one', shelf: { id: newId() } })
		store.put(Bin.typeName, v)
		store.put(Bin.typeName, create(BinSchema, { id: v.id, name: 'two', shelf: { id: v.shelf!.id } }))
		expect(store.row(Bin.typeName, v.id)?.['name']).toBe('two')

		store.put(Bin.typeName, v)
		expect(store.row(Bin.typeName, v.id)?.['name']).toBe('one')
	})
})

describe('a version is compared to the nanosecond', () => {
	it('where two are closer than a number can tell', () => {
		const at = (nanos: number, name: string, id: Uint8Array) =>
			create(ItemSchema, { id, name, dateUpdated: { seconds: 1_767_225_600n, nanos } })
		const id = newId()
		store.put(Item.typeName, at(101, 'late', id))
		store.put(Item.typeName, at(100, 'early', id))
		expect(store.row(Item.typeName, id)?.['name']).toBe('late')
	})
})

describe('what a store is called', () => {
	it('is not what another is, however its name and identity are cut', () => {
		const a = Store.open(entities, { name: 'a:b', identity: 'c' })
		const b = Store.open(entities, { name: 'a', identity: 'b:c' })
		expect(a.name).not.toBe(b.name)
		expect(Store.open(entities, { name: 'library', identity: '0f' }).name).toBe('library:0f')
	})

	it('begins outside the page with what the app says', () => {
		expect(store.prefix).toBe('orm')
		expect(Store.open(entities, { name: 'a', identity: 'b', prefix: 'mine' }).prefix).toBe('mine')
	})
})

describe('a mirror still being read', () => {
	/** slow is a mirror that holds one item and is read when it is let. */
	function slow(v: ItemMsg): { disk: Disk; let: () => void } {
		let go = (): void => {}
		const wait = new Promise<void>((ok) => (go = ok))
		const row = { id: key(v.id), name: v.name, keeper: 'kim', dateUpdated: v.dateUpdated }

		return {
			let: go,
			disk: {
				async load() {
					await wait
					return { rows: [[`${Item.typeName}/${key(v.id)}`, row]], blobs: [['list', new Uint8Array(1)]] }
				},
				async save() {},
				async clear() {},
				close() {},
			},
		}
	}

	it('brings nothing back to a caller who has gone', async () => {
		const v = item('saw-01', new Date('2026-01-01T00:00:00Z'))
		const { disk, let: go } = slow(v)
		const s = Store.open(entities, { name: 'store', identity: 'slow', disk })

		const read = s.hydrate()
		await s.forget()
		go()
		await read

		expect(s.all(Item.typeName)).toEqual([])
		expect(s.blob('list')).toBeUndefined()
	})

	it('adds nothing to a row written after it was said to be gone', async () => {
		const v = item('saw-01', new Date('2026-01-01T00:00:00Z'))
		const { disk, let: go } = slow(v)
		const s = Store.open(entities, { name: 'store', identity: 'slow', disk })

		s.apply(Item.typeName, [{ key: v.id }])
		s.answer(Item.typeName, selected({ name: true, dateUpdated: true }), v)
		go()
		await s.hydrate()

		expect(s.row(Item.typeName, v.id)?.['name']).toBe('saw-01')
		expect(s.row(Item.typeName, v.id)).not.toHaveProperty('keeper')
	})
})
