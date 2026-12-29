/**
 * What a row is named by, as text and as the value it is on the wire.
 *
 * A key may be `bytes`, a string, an integer or an enum, under any name. These
 * functions are the only ones that know it: everything else has the text, and
 * compares it with `===`.
 *
 * @module
 */

import { ScalarType, type DescField, type Message } from '@bufbuild/protobuf'

import type { EntityDesc, Row } from './desc.js'
import { fieldOf, read } from './field.js'

/** KeyValue is a key as a message holds it, or the text [key] makes of one. */
export type KeyValue = Uint8Array | string | number | bigint | boolean

/**
 * key is a key as text, which is what a table is keyed by; '' for none.
 *
 * Bytes are hex rather than the bytes themselves, because IndexedDB compares a
 * `Uint8Array` by identity in some engines and by content in others -- and a
 * store whose primary key means different things in two browsers is a bug that
 * only one person ever sees. A string means the same thing everywhere, sorts in
 * the order the bytes do, and is what a URL holds anyway.
 *
 * A string is its own text. So the text of a key of any kind can be given
 * wherever a key is taken, and it names the same row.
 */
export function key(v: KeyValue | undefined): string {
	if (v === undefined) return ''
	if (typeof v === 'string') return v
	if (!(v instanceof Uint8Array)) return String(v)

	let s = ''
	for (const b of v) s += b.toString(16).padStart(2, '0')

	return s
}

/** bytes is [key] read back, for a field that is `bytes`. */
export function bytes(v: string): Uint8Array<ArrayBuffer> {
	const b = new Uint8Array(v.length >> 1)
	for (let i = 0; i < b.length; i++) b[i] = Number.parseInt(v.slice(i * 2, i * 2 + 2), 16)

	return b
}

/** keyValue is [key] read back: the value a message of this entity holds for it. */
export function keyValue(desc: EntityDesc, text: string): KeyValue {
	return parse(fieldOf(desc, desc.key), text)
}

/**
 * keyOf is the text of a row's key, or undefined for one that has none, which
 * is a message whose key nobody set.
 *
 * An integer or an enum that is zero is a key: with implicit presence there is
 * no telling it from one that was not set, and a table may hold row zero.
 */
export function keyOf(desc: EntityDesc, row: Row | Message): string | undefined {
	const text = key(read(row, fieldOf(desc, desc.key)) as KeyValue | undefined)

	return text === '' ? undefined : text
}

function parse(f: DescField, text: string): KeyValue {
	if (f.fieldKind === 'enum') return Number(text)
	if (f.fieldKind !== 'scalar') throw new Error(`${f.parent.typeName}.${f.name}: a ${f.fieldKind} field names no row`)

	switch (f.scalar) {
		case ScalarType.BYTES:
			return bytes(text)
		case ScalarType.STRING:
			return text
		case ScalarType.BOOL:
			return text === 'true'
		case ScalarType.INT64:
		case ScalarType.UINT64:
		case ScalarType.SINT64:
		case ScalarType.FIXED64:
		case ScalarType.SFIXED64:
			// `jstype = JS_STRING` is the schema asking for these as strings.
			return f.longAsString ? text : BigInt(text)
		default:
			return Number(text)
	}
}
