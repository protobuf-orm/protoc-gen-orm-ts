/**
 * What the engine reads off a request and its descriptor.
 *
 * @module
 */

import { clone, equals, type DescField, type DescMessage, type DescMethod, type Message } from '@bufbuild/protobuf'

import type { Entities, EntityDesc } from '../desc.js'
import { fieldOf, read, targetOf } from '../field.js'
import { picks } from '../ref.js'

/**
 * keyOf is what makes two asks the same ask.
 *
 * The request is walked in the order of its fields' names rather than
 * `JSON.stringify`d, because two requests built in a different order are the
 * same request and a page that built one of them in a loop would otherwise make
 * a second call for it.
 */
export function keyOf(method: DescMethod, input: Message): string {
	return `${method.parent.typeName}/${method.name}#${stable(input)}`
}

function stable(v: unknown): string {
	if (v === undefined || v === null) return 'null'
	if (v instanceof Uint8Array) return `b${Array.from(v, (b) => b.toString(16).padStart(2, '0')).join('')}`
	if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
	if (typeof v === 'object') {
		const es = Object.entries(v as Record<string, unknown>)
			.filter(([k]) => k !== '$typeName' && k !== '$unknown')
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

		// Quoted, since the names of a map are whatever somebody wrote.
		return `{${es.map(([k, w]) => `${JSON.stringify(k)}:${stable(w)}`).join(',')}}`
	}

	// Not by JSON, which writes a number that is none as `null`.
	if (typeof v === 'number') return String(v)

	return typeof v === 'bigint' ? `${v}n` : JSON.stringify(v)
}

/**
 * itemsOf is the `Add` requests an `AddMany` carries, and what they are, or
 * undefined for any other method.
 *
 * By name and shape: the contract has an `AddMany` beside an entity's `Add`,
 * taking its `Add` requests as `items`. Whether the method is on an entity's own
 * service is the caller's to ask first.
 */
export function itemsOf(method: DescMethod, req: Message): { desc: DescMessage; items: Message[] } | undefined {
	if (method.name !== 'AddMany') return undefined

	const f = method.input.fields.find((v) => v.localName === 'items')
	if (f === undefined || f.fieldKind !== 'list' || f.listKind !== 'message') return undefined

	return { desc: f.message, items: (req as unknown as Record<string, Message[]>)[f.localName] ?? [] }
}

/**
 * messageOf is the message a field holds, singly or in a list, or nothing when
 * it holds neither.
 *
 * A repeated message is `fieldKind: "list"` with `listKind: "message"` rather
 * than a message field that repeats, which is the shape that made the first
 * version of this walk skip every list -- so `items` was never looked in, and a
 * `List` normalized nothing at all.
 */
export function messageOf(f: DescField): DescMessage | undefined {
	if (f.fieldKind === 'message') return f.message
	if (f.fieldKind === 'list' && f.listKind === 'message') return f.message

	return undefined
}

/**
 * made is whether a row says everything an `Add` asked of it.
 *
 * A field the request left out says nothing, and one it has that the entity has
 * not is for the server alone. An edge is compared as far as the row says who
 * its neighbour is: a reference by something the answer does not carry is not
 * known to be the same, so it is not; see [picks].
 */
export function made(desc: EntityDesc, add: DescMessage, req: Message, row: Message, entities: Entities): boolean {
	return add.fields.every((f) => {
		const want = read(req, f)
		const to = desc.schema.fields.find((v) => v.localName === f.localName)
		if (want === undefined || to === undefined) return true

		const edge = desc.refs?.find((r) => r.field === f.localName)
		if (edge !== undefined) {
			const target = targetOf(entities, edge.to)
			const got = read(row, fieldOf(desc, edge.field))
			if (!edge.list) return got !== undefined && picks(target, want as Message, got as Message, entities)

			const [asked, held] = [want as Message[], got as Message[]]
			return asked.length === held.length && asked.every((r) => held.some((v) => picks(target, r, v, entities)))
		}

		// The row as it would be with what was asked in it is the row as it is.
		const as = clone(desc.schema, row)
		put(as, to, want)

		return equals(desc.schema, as, row)
	})
}

/** put sets one field of a message, a member of a oneof under the oneof's name. */
export function put(m: Message, f: DescField, v: unknown): void {
	const at = m as unknown as Record<string, unknown>
	if (f.oneof === undefined) at[f.localName] = v
	else at[f.oneof.localName] = v === undefined ? { case: undefined } : { case: f.localName, value: v }
}
