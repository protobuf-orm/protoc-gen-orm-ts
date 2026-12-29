/**
 * The fixture's declarations, by hand.
 *
 * They are what `protoc-gen-orm-ts` writes for this schema, in its shape, and
 * its output replaces this file.
 */

import type { EntityDesc } from '../desc.js'

import {
	ShelfSchema,
	BinSchema,
	ItemSchema,
	TraceSchema,
	BadgeSchema,
	LockerSchema,
	TicketSchema,
	ShiftSchema,
	HolderSchema,
} from './gen/fixture/fixture_pb.js'
import {
	ShelfRefSchema,
	ShelfSelectSchema,
	ShelfService,
	BinRefSchema,
	BinSelectSchema,
	BinService,
	ItemRefSchema,
	ItemSelectSchema,
	ItemService,
	TraceRefSchema,
	TraceSelectSchema,
	TraceService,
	BadgeRefSchema,
	BadgeSelectSchema,
	BadgeService,
	LockerRefSchema,
	LockerSelectSchema,
	LockerService,
	TicketRefSchema,
	TicketSelectSchema,
	TicketService,
	ShiftRefSchema,
	ShiftSelectSchema,
	ShiftService,
	HolderRefSchema,
	HolderSelectSchema,
	HolderService,
} from './gen/fixture/fixture_svc.g_pb.js'

export const Shelf = {
	typeName: 'fixture.Shelf',
	schema: ShelfSchema,
	key: 'id',
	version: 'dateUpdated',
	erased: 'dateErased',
	refs: [
		{ field: 'items', to: 'fixture.Item', list: true },
	],
	ids: ['id'],
	ref: ShelfRefSchema,
	select: ShelfSelectSchema,
	service: ShelfService,
} as const satisfies EntityDesc

export const Bin = {
	typeName: 'fixture.Bin',
	schema: BinSchema,
	key: 'id',
	refs: [
		{ field: 'shelf', to: 'fixture.Shelf' },
		{ field: 'within', to: 'fixture.Bin' },
	],
	ids: ['id'],
	ref: BinRefSchema,
	select: BinSelectSchema,
	service: BinService,
} as const satisfies EntityDesc

export const Item = {
	typeName: 'fixture.Item',
	schema: ItemSchema,
	key: 'id',
	version: 'dateUpdated',
	refs: [
		{ field: 'shelf', to: 'fixture.Shelf' },
		{ field: 'bin', to: 'fixture.Bin' },
	],
	ids: ['id'],
	ref: ItemRefSchema,
	select: ItemSelectSchema,
	service: ItemService,
} as const satisfies EntityDesc

export const Trace = {
	typeName: 'fixture.Trace',
	schema: TraceSchema,
	key: 'id',
	ids: ['id', 'actorId'],
	ref: TraceRefSchema,
	select: TraceSelectSchema,
	service: TraceService,
} as const satisfies EntityDesc

export const Badge = {
	typeName: 'fixture.Badge',
	schema: BadgeSchema,
	key: 'ident',
	ids: ['ident'],
	ref: BadgeRefSchema,
	select: BadgeSelectSchema,
	service: BadgeService,
} as const satisfies EntityDesc

export const Locker = {
	typeName: 'fixture.Locker',
	schema: LockerSchema,
	key: 'code',
	ref: LockerRefSchema,
	select: LockerSelectSchema,
	service: LockerService,
} as const satisfies EntityDesc

export const Ticket = {
	typeName: 'fixture.Ticket',
	schema: TicketSchema,
	key: 'number',
	ref: TicketRefSchema,
	select: TicketSelectSchema,
	service: TicketService,
} as const satisfies EntityDesc

export const Shift = {
	typeName: 'fixture.Shift',
	schema: ShiftSchema,
	key: 'day',
	ref: ShiftRefSchema,
	select: ShiftSelectSchema,
	service: ShiftService,
} as const satisfies EntityDesc

export const Holder = {
	typeName: 'fixture.Holder',
	schema: HolderSchema,
	key: 'id',
	refs: [
		{ field: 'badge', to: 'fixture.Badge' },
		{ field: 'locker', to: 'fixture.Locker' },
		{ field: 'ticket', to: 'fixture.Ticket' },
		{ field: 'shift', to: 'fixture.Shift' },
	],
	ids: ['id'],
	ref: HolderRefSchema,
	select: HolderSelectSchema,
	service: HolderService,
} as const satisfies EntityDesc

export const entities = [Shelf, Bin, Item, Trace, Badge, Locker, Ticket, Shift, Holder] as const satisfies readonly EntityDesc[]
