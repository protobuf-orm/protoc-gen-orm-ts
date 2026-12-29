/**
 * What the engine reads off a request and its descriptor.
 *
 * @module
 */

import type { DescField, DescMessage, DescMethod, Message } from '@bufbuild/protobuf'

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

		return `{${es.map(([k, w]) => `${k}:${stable(w)}`).join(',')}}`
	}

	return typeof v === 'bigint' ? `${v}n` : JSON.stringify(v)
}

/**
 * itemsOf is the `Add` requests an `AddMany` carries, and what they are, or
 * undefined for any other method.
 *
 * By name and shape, as `Erase` is found: the ORM generates an `AddMany` beside
 * an entity's `Add` taking its `Add` requests as `items`.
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
