/** The contract's helpers, over a real contract's descriptors. */

import { clone, create, createFileRegistry, equals, type DescMessage, type Message } from '@bufbuild/protobuf'
import { FileDescriptorProtoSchema, timestampFromDate } from '@bufbuild/protobuf/wkt'
import { describe, expect, it } from 'vitest'

import { Badge, entities, Holder, Item, Locker, Shelf, Shift, Ticket, Trace } from './fixture/gen/entities.g.js'
import {
	BadgeSchema,
	BinSchema,
	HolderSchema,
	ItemSchema,
	LockerSchema,
	ShelfSchema,
	ShiftSchema,
	TicketSchema,
	TraceSchema,
	Weekday,
} from './fixture/gen/fixture/fixture_pb.js'
import {
	BadgePatchRequestSchema,
	BadgeRefSchema,
	HolderRefSchema,
	ItemGetRequestSchema,
	ItemPatchRequestSchema,
	ItemRefSchema,
	LockerRefSchema,
	ShelfGetRequestSchema,
	ShelfRefSchema,
	ShiftRefSchema,
	TicketRefSchema,
	type ItemRef,
} from './fixture/gen/fixture/fixture_svc.g_pb.js'
import { newId } from './fixture/id.js'
import { entityMap, key, keyOf, keyValue, patchOf, picks, refOf, refsOf, uuid, versioned, type EntityDesc, type KeyValue } from './index.js'

const all = entityMap(entities)
const at = timestampFromDate(new Date('2026-01-01T00:00:00Z'))

/** same is that two messages say the same, which their identity does not. */
function same(d: DescMessage, a: Message, b: Message): void {
	expect(a.$typeName).toBe(d.typeName)
	expect(equals(d, a, b)).toBe(true)
}

describe('a key of any name and kind', () => {
	const id = newId()

	for (const [said, desc, row, text, value] of [
		['bytes', Badge, create(BadgeSchema, { ident: id }), key(id), id],
		['a string', Locker, create(LockerSchema, { code: 'A/1' }), 'A/1', 'A/1'],
		['an integer', Ticket, create(TicketSchema, { number: 9007199254740993n }), '9007199254740993', 9007199254740993n],
		['a negative one', Ticket, create(TicketSchema, { number: -1n }), '-1', -1n],
		['an enum', Shift, create(ShiftSchema, { day: Weekday.TUESDAY }), '2', Weekday.TUESDAY],
	] as [string, EntityDesc, Message, string, unknown][]) {
		it(`is text and back: ${said}`, () => {
			expect(keyOf(desc, row)).toBe(text)
			expect(keyValue(desc, text)).toEqual(value)

			// Given as text, it is the same key.
			expect(key(text)).toBe(text)
		})
	}

	it('is none where nobody set it', () => {
		expect(keyOf(Badge, create(BadgeSchema, {}))).toBeUndefined()
		expect(keyOf(Locker, create(LockerSchema, {}))).toBeUndefined()
		expect(keyOf(Badge, {})).toBeUndefined()
	})

	it('is zero where it is zero', () => {
		expect(keyOf(Ticket, create(TicketSchema, { number: 0n }))).toBe('0')
	})
})

describe('naming a row', () => {
	const id = newId()

	it('is by its key, given the row, the key or its text', () => {
		const want = create(BadgeRefSchema, { key: { case: 'ident', value: id } })
		for (const v of [create(BadgeSchema, { ident: id }), { ident: key(id) }, id, key(id)]) {
			same(BadgeRefSchema, refOf(Badge, v), want)
		}

		same(LockerRefSchema, refOf(Locker, 'A1'), create(LockerRefSchema, { key: { case: 'code', value: 'A1' } }))
		same(TicketRefSchema, refOf(Ticket, 7n), create(TicketRefSchema, { key: { case: 'number', value: 7n } }))
		same(ShiftRefSchema, refOf(Shift, Weekday.MONDAY), create(ShiftRefSchema, { key: { case: 'day', value: 1 } }))
	})

	it('is refused for a row with no key, and for an entity whose contract names none', () => {
		expect(() => refOf(Badge, create(BadgeSchema, {}))).toThrow(/no ident/)

		const { ref: _, ...unnamed } = Badge
		expect(() => refOf(unnamed, id)).toThrow(/no reference/)
	})

	it('is by every way there is: the key, a unique field, a unique index', () => {
		const shelf = newId()
		const v = create(ItemSchema, { id, name: 'saw', serial: 'S-1', shelf: { id: shelf } })
		const want = [
			create(ItemRefSchema, { key: { case: 'id', value: id } }),
			// An index named as a field that is not unique, over an edge.
			create(ItemRefSchema, {
				key: { case: 'name', value: { name: 'saw', shelf: { key: { case: 'id', value: shelf } } } },
			}),
			create(ItemRefSchema, { key: { case: 'serial', value: 'S-1' } }),
		]

		// The message, and the row a store makes of it.
		for (const row of [v, { id: key(id), name: 'saw', serial: 'S-1', shelf: key(shelf) }]) {
			const got = refsOf(Item, row, all)
			expect(got).toHaveLength(3)
			for (const ref of want) expect(got.some((g) => equals(ItemRefSchema, g as ItemRef, ref))).toBe(true)
			for (const ref of got) expect(picks(Item, ref, row, all)).toBe(true)
		}
	})

	it('leaves out what the row does not hold', () => {
		const cases = refsOf(Item, { id: key(id), name: 'saw' }, all).map((v) => (v as ItemRef).key.case)
		expect(cases).toEqual(['id'])
	})

	it('goes through an edge to a row of another kind of key', () => {
		const v = create(HolderSchema, { id, name: 'kim', locker: { code: 'A1' } })
		const want = create(HolderRefSchema, {
			key: { case: 'byLocker', value: { name: 'kim', locker: { key: { case: 'code', value: 'A1' } } } },
		})

		same(HolderRefSchema, refsOf(Holder, v, all)[1]!, want)
		expect(picks(Holder, want, v, all)).toBe(true)
		expect(picks(Holder, want, { id: key(id), name: 'kim', locker: 'A1' }, all)).toBe(true)
		expect(picks(Holder, want, { id: key(id), name: 'kim', locker: 'B2' }, all)).toBe(false)
	})
})

describe('whether a reference names a row', () => {
	const id = newId()
	const shelf = create(ShelfSchema, { id: newId(), name: 'tools' })
	const v = create(ItemSchema, { id, name: 'saw', shelf })

	it('is no for another row, for what the row does not hold, and for one that says nothing', () => {
		expect(picks(Item, refOf(Item, newId()), v, all)).toBe(false)
		expect(picks(Item, create(ItemRefSchema, { key: { case: 'serial', value: '' } }), v, all)).toBe(false)
		expect(picks(Item, create(ItemRefSchema, {}), v, all)).toBe(false)
	})

	it('is what the row can say of a neighbour named otherwise than by its key', () => {
		const ref = create(ItemRefSchema, {
			key: { case: 'name', value: { name: 'saw', shelf: { key: { case: 'name', value: 'tools' } } } },
		})

		// The message has the shelf in it, and the row its key alone.
		expect(picks(Item, ref, v, all)).toBe(true)
		expect(picks(Item, ref, { id: key(id), name: 'saw', shelf: key(shelf.id) }, all)).toBe(false)

		// Whoever has the neighbours can say who that is.
		const row = { id: key(id), name: 'saw', shelf: key(shelf.id) }
		const near = (name: string) => (to: string, at: KeyValue) =>
			to === Shelf.typeName && key(at) === key(shelf.id) ? { id: key(shelf.id), name } : undefined
		expect(picks(Item, ref, row, all, near('tools'))).toBe(true)
		expect(picks(Item, ref, row, all, near('attic'))).toBe(false)
		expect(picks(Item, ref, row, all, () => undefined)).toBe(false)
	})

	it('is asked of the neighbours of a neighbour too', () => {
		// A desk is unique in its room by name, and a room in its house.
		const text = { type: 9, label: 1 } as const
		const to = (name: string) => ({ type: 11, typeName: `.t.${name}`, label: 1 }) as const
		const entity = (name: string, up: string) => [
			{ name, field: [{ name: 'id', number: 1, ...text }, { name: 'name', number: 2, ...text }, { name: 'up', number: 3, ...to(up) }] },
			{
				name: `${name}Ref`,
				field: [{ name: 'id', number: 1, ...text, oneofIndex: 0 }, { name: 'by_name', number: 2, ...to(`${name}RefByName`), oneofIndex: 0 }],
				oneofDecl: [{ name: 'key' }],
			},
			{ name: `${name}RefByName`, field: [{ name: 'name', number: 2, ...text }, { name: 'up', number: 3, ...to(`${up}Ref`) }] },
		]
		const registry = createFileRegistry(
			create(FileDescriptorProtoSchema, {
				name: 't.proto',
				package: 't',
				syntax: 'proto3',
				messageType: [...entity('Desk', 'Room'), ...entity('Room', 'House'), ...entity('House', 'House')],
			}),
			() => undefined,
		)
		const declared = (name: string, up: string): EntityDesc => ({
			typeName: `t.${name}`,
			schema: registry.getMessage(`t.${name}`)!,
			key: 'id',
			refs: [{ field: 'up', to: `t.${up}` }],
			ref: registry.getMessage(`t.${name}Ref`)!,
		})
		const those = entityMap([declared('Desk', 'Room'), declared('Room', 'House'), declared('House', 'House')])
		const desk = those.get('t.Desk')!
		const by = (name: string, up: unknown) => ({ key: { case: 'byName', value: { name, up } } })
		const ref = create(desk.ref!, by('d', by('r', { key: { case: 'id', value: 'h' } })) as never)
		const held = new Map([['t.Room/1', { id: '1', name: 'r', up: '2' }], ['t.House/2', { id: '2', name: 'hh', up: '2' }]])
		const near = (typeName: string, at: KeyValue) => held.get(`${typeName}/${key(at)}`)
		const row = { id: '0', name: 'd', up: '1' }
		expect(picks(desk, ref, row, those, near)).toBe(false)

		const far = create(desk.ref!, by('d', by('r', by('hh', { key: { case: 'id', value: '2' } }))) as never)
		expect(picks(desk, far, row, those, near)).toBe(true)
	})
})

describe('a patch of a row', () => {
	const v = create(ItemSchema, { id: newId(), name: 'saw', dateUpdated: at })

	it('names it, sets what was given, and requires the version it was read at', () => {
		const got = patchOf(Item, ItemPatchRequestSchema, v, { keeper: 'kim' })
		same(
			ItemPatchRequestSchema,
			got,
			create(ItemPatchRequestSchema, { ref: { key: { case: 'id', value: v.id } }, keeper: 'kim', dateUpdated: at }),
		)

		// And of the row a store holds.
		same(ItemPatchRequestSchema, patchOf(Item, ItemPatchRequestSchema, { id: key(v.id), dateUpdated: at }, { keeper: 'kim' }), got)
	})

	it('clears by the flag, and only what has one', () => {
		const got = patchOf(Item, ItemPatchRequestSchema, v, {}, { clear: ['dateChecked', 'bin', 'aisle'] })
		expect(got).toMatchObject({ dateCheckedNull: true, binNull: true, aisleNull: true })
		expect(() => patchOf(Item, ItemPatchRequestSchema, v, {}, { clear: ['name'] })).toThrow(/no name_null/)
	})

	it('forces in place of the version and not beside it', () => {
		const got = patchOf(Item, ItemPatchRequestSchema, v, { dateUpdated: at }, { force: true })
		expect(got.dateUpdatedForce).toBe(true)
		expect(got.dateUpdated).toBeUndefined()
	})

	it('is refused for a row read without its version', () => {
		const thin = create(ItemSchema, { id: v.id })
		expect(() => patchOf(Item, ItemPatchRequestSchema, thin, {})).toThrow(/no dateUpdated/)
		expect(patchOf(Item, ItemPatchRequestSchema, thin, {}, { force: true }).dateUpdatedForce).toBe(true)
	})

	it('asks nothing of a version where there is none', () => {
		const got = patchOf(Badge, BadgePatchRequestSchema, create(BadgeSchema, { ident: newId() }), { label: 'red' })
		expect(got.label).toBe('red')
	})

	it('takes a message for what to set, and leaves it as it was', () => {
		const set = create(ItemPatchRequestSchema, { keeper: 'kim' })
		const got = patchOf(Item, ItemPatchRequestSchema, v, set)

		// A field nobody set reads as its default, as in any message.
		expect(got.name).toBe('')
		expect(got.ref?.key.value).toEqual(v.id)
		expect(set.ref).toBeUndefined()
	})
})

describe('a request asks for the version', () => {
	it('at every edge its select fills, by the declaration and not by a name', () => {
		const req = create(ItemGetRequestSchema, { select: { name: true, shelf: { name: true }, bin: { within: {} } } })
		const was = clone(ItemGetRequestSchema, req)
		const got = versioned(ItemGetRequestSchema, req, all)

		expect(got.select?.dateUpdated).toBe(true)
		expect(got.select?.shelf?.dateUpdated).toBe(true)
		expect(got.select?.bin?.within).toBeDefined()

		// What nobody asked for still reads as a switch that is off, and the
		// request it was given is as it was.
		expect(got.select?.keeper).toBe(false)
		expect(equals(ItemGetRequestSchema, req, was)).toBe(true)

		// The declaration is what says whose select it is.
		const { select: _, ...unselected } = Item
		expect(versioned(ItemGetRequestSchema, req, entityMap([unselected, Shelf])).select?.dateUpdated).toBe(false)
	})

	it('through a list edge', () => {
		const req = create(ShelfGetRequestSchema, { select: { items: { name: true } } })
		expect(versioned(ShelfGetRequestSchema, req, all).select?.items?.dateUpdated).toBe(true)
	})

	it('and leaves `all` and no select alone', () => {
		const whole = create(ItemGetRequestSchema, { select: { all: true, shelf: { all: true } } })
		expect(versioned(ItemGetRequestSchema, whole, all).select?.dateUpdated).toBe(false)

		const none = create(ItemGetRequestSchema, {})
		expect(versioned(ItemGetRequestSchema, none, all)).toBe(none)
	})
})

describe('a declaration', () => {
	it('says which bytes are a UUID, and not which merely look like one', () => {
		const v = create(TraceSchema, { id: newId(), actorId: newId(), traceId: newId() })
		expect(v.traceId).toHaveLength(16)
		expect(Trace.ids).toEqual(['id', 'actorId'])
	})

	it('names fields the message has, and messages the contract has', () => {
		for (const v of entities as readonly EntityDesc[]) {
			const names = v.schema.fields.map((f) => f.localName)
			for (const f of [v.key, v.version, v.erased, ...(v.ids ?? []), ...(v.refs ?? []).map((r) => r.field)]) {
				if (f !== undefined) expect(names).toContain(f)
			}
			for (const r of v.refs ?? []) {
				const f = v.schema.fields.find((w) => w.localName === r.field)
				expect(f?.message?.typeName).toBe(r.to)
				expect(f?.fieldKind === 'list').toBe(r.list === true)
			}
			expect(v.schema.typeName).toBe(v.typeName)
			expect(v.ref?.typeName).toBe(`${v.typeName}Ref`)
			expect(v.select?.typeName).toBe(`${v.typeName}Select`)
		}
		expect(BinSchema.typeName).toBe('fixture.Bin')
		expect(ShelfRefSchema.oneofs[0]?.localName).toBe('key')
	})
})

describe('a UUID as text', () => {
	const s = '0199c3f4-2a10-7abc-8a03-9f2e1c4d5b6a'

	it('is written plain and read from every written form', () => {
		const b = uuid.bytes(s)
		expect(uuid.text(b)).toBe(s)
		for (const v of [s.toUpperCase(), `{${s}}`, `urn:uuid:${s}`, s.replaceAll('-', '')]) {
			expect(uuid.equal(uuid.bytes(v), b)).toBe(true)
		}
	})

	it('is nothing for what is not one', () => {
		for (const v of ['', 'x', `${s}0`, `{${s}`, `URN:UUID:${s}`, '0199-c3f42a10-7abc8a039f2e1c4d5b6a', s.replace('0', 'g')]) {
			expect(uuid.bytes(v)).toBeUndefined()
		}
		expect(uuid.text(new Uint8Array(3))).toBe('')
		expect(uuid.text(undefined)).toBe('')
		expect(uuid.equal(new Uint8Array(), new Uint8Array())).toBe(false)
		expect(uuid.equal(undefined, undefined)).toBe(false)
	})
})
