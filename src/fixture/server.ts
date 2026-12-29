/**
 * A server of the fixture's contract, in this process, and a network that can
 * be taken away from in front of it.
 *
 * It answers over the wire form, by `createRouterTransport`, and each verb is
 * written once for every entity from the declarations. A reply is made as the
 * contract says one is: a request with no select is answered with the whole
 * row and each neighbour by its key, and one with a select with the key and
 * what was asked for.
 */

import { create, type DescMessage, type DescMethod, type DescService, type Message } from '@bufbuild/protobuf'
import { timestampFromMs } from '@bufbuild/protobuf/wkt'
import { Code, ConnectError, createRouterTransport, type Transport } from '@connectrpc/connect'

import type { EntityDesc, KeyValue } from '../index.js'
import { entityMap, key, keyOf, keyValue, picks, refsOf } from '../index.js'
import type { LiveSource, RowChange } from '../query/index.js'
import { entities, Item, Shelf } from './gen/entities.g.js'
import { CatalogService, type CatalogListRequest } from './gen/fixture/catalog_pb.js'
import { newId } from './id.js'

const byName = entityMap(entities)

type Init = Record<string, unknown>
type Ref = Message

/** Way is the network: what goes over it, and what becomes of it. */
export interface Way {
	/** Nothing answers, as a page with no network finds out. */
	offline: boolean

	/** The next call is made, and its answer lost. */
	lose: boolean

	/** What the next calls are refused with, before the server sees them; undefined lets one through. */
	refusals: (ConnectError | undefined)[]

	/** Every method that was sent, by name, in order. */
	calls: string[]

	/** The headers each was sent with, by lowercase name. */
	heads: Record<string, string>[]
}

/** gone is what connect-web throws when `fetch` itself fails. */
export function gone(): ConnectError {
	return new ConnectError('Failed to fetch', Code.Unknown, undefined, undefined, new TypeError('Failed to fetch'))
}

export class Server {
	private readonly rows = new Map<string, Map<string, Message>>(entities.map((v) => [v.typeName, new Map()]))
	private readonly watchers = new Set<(v: RowChange) => void>()
	private clock = Date.parse('2026-01-01T00:00:00Z')

	/** What a List waits for before it answers; settled unless a test holds it. */
	gate: Promise<void> = Promise.resolve()

	/** The server itself, past every layer that is tested. */
	readonly direct: Transport

	readonly way: Way = { offline: false, lose: false, refusals: [], calls: [], heads: [] }

	constructor() {
		this.direct = createRouterTransport((r) => {
			for (const desc of entities) r.service(desc.service as DescService, this.verbs(desc) as never)
			r.service(CatalogService, {
				list: async (req) => {
					await this.gate

					return { items: this.listed(req).map((v) => this.answer(Item, v, req.select as Message | undefined) as never) }
				},
			})
		})
	}

	/** The server, over the network; see [Way]. */
	readonly transport: Transport = {
		unary: async (method, signal, timeoutMs, header, input, contextValues) => {
			const { way } = this
			if (way.offline) throw gone()

			way.calls.push(method.name)
			way.heads.push(Object.fromEntries(new Headers(header as never)))
			const refused = way.refusals.shift()
			if (refused !== undefined) throw refused
			const res = await this.direct.unary(method, signal, timeoutMs, header, input, contextValues)

			// Sent, done, and the answer lost: the row exists and this side was
			// never told.
			if (way.lose) {
				way.lose = false
				throw gone()
			}

			return res
		},
		stream: () => Promise.reject(new Error('this server streams nothing')),
	}

	/** put makes or replaces a row, as somebody else would. */
	put(desc: EntityDesc, init: Init): Message {
		const id = init[desc.key] ?? newId()
		const row = create(desc.schema, { ...init, [desc.key]: id, ...this.stamp(desc) } as never) as Message
		this.of(desc).set(keyOf(desc, row)!, row)
		this.tell({ typeName: desc.typeName, key: id as KeyValue, value: row })

		return row
	}

	/** set changes some fields of a row, as somebody else would. */
	set(desc: EntityDesc, row: Message, change: Init): Message {
		const was = this.of(desc).get(keyOf(desc, row)!)

		return this.put(desc, { ...was, ...change })
	}

	/** row is what the server has under a key. */
	row<T extends Message>(desc: EntityDesc, key: string): T | undefined {
		return this.of(desc).get(key) as T | undefined
	}

	/** all is every row the server has of an entity. */
	all(desc: EntityDesc): Message[] {
		return [...this.of(desc).values()]
	}

	/** drop erases a row, as somebody else would. */
	drop(desc: EntityDesc, row: Message): boolean {
		const key = keyOf(desc, row)!
		const was = this.of(desc).delete(key)
		this.tell({ typeName: desc.typeName, key: keyValue(desc, key) })

		return was
	}

	/**
	 * live keeps a list of one shelf's items current: what they are now, and
	 * each change after. A list of every shelf has none, unless it is insisted
	 * on.
	 */
	readonly live: LiveSource = {
		source: ({ method, input, insist }) => {
			if ((method as DescMethod) !== CatalogService.method.list) return undefined
			const req = input as CatalogListRequest
			if (req.shelf === undefined && !insist) return undefined

			return { open: ({ signal, onOpen }) => this.changes(req, signal as AbortSignal, onOpen) }
		},
	}

	private async *changes(req: CatalogListRequest, signal: AbortSignal, onOpen: () => void): AsyncIterable<readonly RowChange[]> {
		const waiting: RowChange[] = []
		let wake = (): void => {}
		const hear = (v: RowChange): void => {
			waiting.push(v)
			wake()
		}
		this.watchers.add(hear)
		signal.addEventListener('abort', () => wake())
		try {
			onOpen()
			yield this.listed(req).map((v) => ({ typeName: Item.typeName, key: keyValue(Item, keyOf(Item, v)!), value: v }))
			while (!signal.aborted) {
				if (waiting.length === 0) await new Promise<void>((ok) => (wake = ok))
				yield waiting.splice(0)
			}
		} finally {
			this.watchers.delete(hear)
		}
	}

	private tell(v: RowChange): void {
		for (const hear of [...this.watchers]) hear(v)
	}

	private listed(req: CatalogListRequest): Message[] {
		const all = [...this.of(Item).values()]
		if (req.shelf === undefined) return all

		const shelf = this.find(Shelf, req.shelf)
		return shelf === undefined ? [] : all.filter((v) => keyOf(Shelf, (v as Message & { shelf: Message }).shelf) === keyOf(Shelf, shelf))
	}

	private of(desc: EntityDesc): Map<string, Message> {
		return this.rows.get(desc.typeName)!
	}

	private find(desc: EntityDesc, ref: Ref): Message | undefined {
		const near = (to: string, id: KeyValue) => this.rows.get(to)!.get(key(id))

		return [...this.of(desc).values()].find((v) => picks(desc, ref, v, byName, near))
	}

	private found(desc: EntityDesc, ref: Ref): Message {
		const row = this.find(desc, ref)
		if (row === undefined) throw new ConnectError(`${desc.typeName} not found`, Code.NotFound)

		return row
	}

	/** stamp is the next version of a row, a second after the last. */
	private stamp(desc: EntityDesc): Init {
		return desc.version === undefined ? {} : { [desc.version]: timestampFromMs((this.clock += 1000)) }
	}

	/** columns is what a request sets of a row, its refs as the neighbours they name. */
	private columns(desc: EntityDesc, d: DescMessage, req: Message): Init {
		const out: Init = {}
		const got = req as unknown as Init
		for (const f of desc.schema.fields) {
			const name = f.localName
			const asked = d.fields.find((v) => v.localName === name)
			if (got[`${name}Null`] === true) {
				if (f.oneof === undefined) out[name] = undefined
				else out[f.oneof.localName] = { case: undefined }
				continue
			}
			if (asked === undefined || !Object.hasOwn(got, name) || got[name] === undefined) continue

			const edge = desc.refs?.find((v) => v.field === name)
			const to = edge === undefined ? undefined : byName.get(edge.to)!
			const near = (v: unknown): Message => this.bare(to!, this.found(to!, v as Ref))
			const v = to === undefined ? got[name] : edge?.list ? (got[name] as Ref[]).map(near) : near(got[name])
			if (f.oneof === undefined) out[name] = v
			else out[f.oneof.localName] = { case: name, value: v }
		}

		return out
	}

	/** bare is a neighbour as a row names it. */
	private bare(desc: EntityDesc, row: Message): Message {
		return create(desc.schema, { [desc.key]: (row as unknown as Init)[desc.key] } as never) as Message
	}

	private answer(desc: EntityDesc, row: Message, select: Message | undefined): Message {
		const asked = select as unknown as Init | undefined
		if (asked === undefined || asked['all'] === true) return row

		const from = row as unknown as Init
		const out: Init = { [desc.key]: from[desc.key] }
		for (const f of desc.schema.fields) {
			const want = asked[f.localName]
			if (want === undefined || want === false || f.oneof !== undefined) continue

			const got = from[f.localName]
			const edge = desc.refs?.find((v) => v.field === f.localName && !v.list)
			const to = edge === undefined ? undefined : byName.get(edge.to)!
			out[f.localName] =
				to === undefined || got === undefined ? got : this.answer(to, this.of(to).get(keyOf(to, got as Message)!)!, want as Message)
		}

		return create(desc.schema, out as never) as Message
	}

	private add(desc: EntityDesc, d: DescMessage, req: Message): Message {
		const init = this.columns(desc, d, req)
		const id = init[desc.key]
		if (id === undefined || (id instanceof Uint8Array && id.length === 0)) init[desc.key] = newId()

		const row = create(desc.schema, init as never) as Message
		for (const was of this.of(desc).values()) {
			if (refsOf(desc, row, byName).some((ref) => picks(desc, ref, was, byName))) {
				throw new ConnectError(`${desc.typeName} already exists`, Code.AlreadyExists)
			}
		}

		return this.put(desc, init)
	}

	private verbs(desc: EntityDesc): Record<string, (req: never) => unknown> {
		const d = (name: string): DescMessage | undefined => desc.service!.methods.find((m) => m.name === name)?.input
		const all: Record<string, (req: never) => unknown> = {
			add: (req: Message) => this.add(desc, d('Add')!, req),
			addMany: (req: Message & { items: Message[] }) => {
				const was = new Map(this.of(desc))
				try {
					return { items: req.items.map((v) => this.add(desc, d('Add')!, v)) }
				} catch (err) {
					this.rows.set(desc.typeName, was)
					throw err
				}
			},
			get: (req: Message & { ref: Message; select?: Message }) => this.answer(desc, this.found(desc, req.ref), req.select),
			patch: (req: Message & { ref: Message }) => this.set(desc, this.found(desc, req.ref), this.columns(desc, d('Patch')!, req)),
			erase: (req: Message) => {
				const row = this.find(desc, req)

				return { erased: row !== undefined && this.drop(desc, row) }
			},
		}

		return Object.fromEntries(Object.entries(all).filter(([k]) => desc.service!.method[k as never] !== undefined))
	}
}

/** until waits for something to become true, or gives up loudly. */
export async function until(f: () => boolean, ms = 10_000): Promise<void> {
	const end = Date.now() + ms
	while (!f()) {
		if (Date.now() > end) throw new Error('it never happened')
		await tick(5)
	}
}

export function tick(ms = 0): Promise<void> {
	return new Promise((ok) => setTimeout(ok, ms))
}
