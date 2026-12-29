/**
 * The fixture's declarations, by hand.
 *
 * They are what `protoc-gen-orm-ts` writes for this schema, in its shape, and
 * its output replaces this file.
 */

import type { EntityDesc } from '../desc.js'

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
} from './gen/fixture/fixture_pb.js'
import {
	BadgeRefSchema,
	BadgeSelectSchema,
	BadgeService,
	BinRefSchema,
	BinSelectSchema,
	BinService,
	HolderRefSchema,
	HolderSelectSchema,
	HolderService,
	ItemRefSchema,
	ItemSelectSchema,
	ItemService,
	LockerRefSchema,
	LockerSelectSchema,
	LockerService,
	ShelfRefSchema,
	ShelfSelectSchema,
	ShelfService,
	ShiftRefSchema,
	ShiftSelectSchema,
	ShiftService,
	TicketRefSchema,
	TicketSelectSchema,
	TicketService,
	TraceRefSchema,
	TraceSelectSchema,
	TraceService,
} from './gen/fixture/fixture_svc.g_pb.js'

/** fixture.Badge */
export const Badge = {
	typeName: 'fixture.Badge',
	schema: BadgeSchema,
	key: 'ident',
	ids: ['ident'],
	ref: BadgeRefSchema,
	select: BadgeSelectSchema,
	service: BadgeService,
} as const satisfies EntityDesc

/** fixture.Bin */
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

/** fixture.Holder */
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

/** fixture.Item */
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

/** fixture.Locker */
export const Locker = {
	typeName: 'fixture.Locker',
	schema: LockerSchema,
	key: 'code',
	ref: LockerRefSchema,
	select: LockerSelectSchema,
	service: LockerService,
} as const satisfies EntityDesc

/** fixture.Shelf */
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

/** fixture.Shift */
export const Shift = {
	typeName: 'fixture.Shift',
	schema: ShiftSchema,
	key: 'day',
	ref: ShiftRefSchema,
	select: ShiftSelectSchema,
	service: ShiftService,
} as const satisfies EntityDesc

/** fixture.Ticket */
export const Ticket = {
	typeName: 'fixture.Ticket',
	schema: TicketSchema,
	key: 'number',
	ref: TicketRefSchema,
	select: TicketSelectSchema,
	service: TicketService,
} as const satisfies EntityDesc

/** fixture.Trace */
export const Trace = {
	typeName: 'fixture.Trace',
	schema: TraceSchema,
	key: 'id',
	ids: ['id', 'actorId'],
	ref: TraceRefSchema,
	select: TraceSelectSchema,
	service: TraceService,
} as const satisfies EntityDesc

/** Every entity of the schema. */
export const entities = [
	Badge,
	Bin,
	Holder,
	Item,
	Locker,
	Shelf,
	Shift,
	Ticket,
	Trace,
] as const
