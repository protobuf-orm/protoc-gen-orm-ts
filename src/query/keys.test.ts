/**
 * A key of any name and any kind, through everything the query layer does with
 * one: a row an answer named, one that was erased, one a stream changed.
 */

import type { DescMethodUnary, Message } from '@bufbuild/protobuf'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { Badge, entities, Holder, Locker, Shift, Ticket } from '../fixture/gen/entities.g.js'
import { Weekday } from '../fixture/gen/fixture/fixture_pb.js'
import { HolderService } from '../fixture/gen/fixture/fixture_svc.g_pb.js'
import { newId } from '../fixture/id.js'
import { Server, until } from '../fixture/server.js'
import { refOf, type EntityDesc, type KeyValue } from '../index.js'
import { key, Store } from '../store/index.js'
import { Queries, type LiveSource, type RowChange } from './index.js'

let server: Server
let store: Store
let queries: Queries

/** push says a change on whatever stream is open. */
let push: ((v: RowChange) => void) | undefined
const live: LiveSource = {
	source: () => ({
		async *open({ signal, onOpen }) {
			onOpen()
			while (!signal.aborted) yield [await new Promise<RowChange>((ok) => (push = ok))]
		},
	}),
}

beforeEach(() => {
	push = undefined
	server = new Server()
	store = Store.open(entities, { name: 'keys', identity: 'me' })
	queries = new Queries(store, server.transport, { live })
})
afterEach(() => queries.close())

describe.each<[string, EntityDesc, KeyValue]>([
	['bytes, called `ident`', Badge, newId()],
	['a string', Locker, 'A-1/b'],
	['an integer no number holds', Ticket, 9007199254740993n],
	['the integer zero', Ticket, 0n],
	['an enum', Shift, Weekday.TUESDAY],
])('a row whose key is %s', (_, desc, id) => {
	const method = (name: string) => desc.service!.method[name] as DescMethodUnary
	const now = () => queries.get(method('get'), { ref: refOf(desc, id) } as never)
	const label = () => (now().data as (Message & { label: string }) | undefined)?.label

	beforeEach(async () => {
		server.put(desc, { [desc.key]: id, label: 'one' })
		queries.subscribe(now().key, () => {})
		await until(() => now().state === 'ok')
	})

	it('is drawn from the store, and off it once it is erased', async () => {
		expect(store.row(desc.typeName, id)).toMatchObject({ label: 'one' })
		expect(label()).toBe('one')

		await queries.call(method('patch'), { ref: refOf(desc, id), label: 'two' } as never)
		expect(label()).toBe('two')

		await queries.call(method('erase'), refOf(desc, id) as never)
		expect(store.row(desc.typeName, id)).toBeUndefined()
		expect(now().data).toBeUndefined()
	})

	it('is changed and taken away by a stream', async () => {
		await until(() => push !== undefined)
		push!({ typeName: desc.typeName, key: id, value: server.put(desc, { [desc.key]: id, label: 'three' }) })
		await until(() => label() === 'three')
		push!({ typeName: desc.typeName, key: id })
		await until(() => now().data === undefined)
		expect(now().live).toBe(true)
	})
})

describe('neighbours named by such keys', () => {
	it('are rows of their own, reached by the text a row has of each', async () => {
		server.put(Locker, { code: 'A-1', label: 'locker' })
		server.put(Ticket, { number: 7n, label: 'ticket' })
		const id = newId()
		server.put(Holder, { id, name: 'ann', locker: { code: 'A-1' }, ticket: { number: 7n } })

		const input = { ref: refOf(Holder, id), select: { name: true, locker: { label: true }, ticket: { label: true } } } as never
		const now = () => queries.get(HolderService.method.get, input)
		queries.subscribe(now().key, () => {})
		await until(() => now().state === 'ok')

		const row = store.row(Holder.typeName, key(id))
		expect(row).toMatchObject({ locker: 'A-1', ticket: '7' })
		expect(store.row(Locker.typeName, row!['locker'] as string)).toMatchObject({ label: 'locker' })
		expect(store.row(Ticket.typeName, row!['ticket'] as string)).toMatchObject({ label: 'ticket' })
		expect(now().data?.locker?.code).toBe('A-1')
	})
})
