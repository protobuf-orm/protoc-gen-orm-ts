/**
 * Naming a row the way the contract does: `<Entity>Ref`.
 *
 * It is a oneof, `key`, over every way there is to name one row: its key, each
 * unique field, and each unique index. The descriptor says which those are, so
 * one function per question is enough for every entity.
 *
 * @module
 */

import { create, equals, isMessage, type DescField, type DescMessage, type Message } from '@bufbuild/protobuf'

import type { Entities, EntityDesc, Row } from './desc.js'
import { fieldOf, isBytes, read, targetOf } from './field.js'
import { bytes, key, keyOf, keyValue, type KeyValue } from './key.js'

/** The oneof of `<Entity>Ref`, by the contract's name for it. */
const KEY = 'key'

/** refOf is the `<Entity>Ref` that names a row by its key, given the row or the key. */
export function refOf(desc: EntityDesc, v: Row | Message | KeyValue): Message {
	const text = isKey(v) ? key(v) : keyOf(desc, v)
	if (text === undefined || text === '') throw new Error(`${desc.typeName}: a row with no ${desc.key} has no reference`)

	return named(refSchema(desc), desc.key, keyValue(desc, text))
}

/** keyIn is the text of the key a `<Entity>Ref` says, and undefined for one that names its row another way. */
export function keyIn(desc: EntityDesc, ref: Message): string | undefined {
	const m = desc.ref === undefined ? undefined : members(desc.ref).find((f) => f.localName === desc.key)
	const text = m === undefined ? '' : key(read(ref, m) as KeyValue | undefined)

	return text === '' ? undefined : text
}

/**
 * refsOf is every `<Entity>Ref` a row answers to: by its key, by each unique
 * field and by each unique index.
 *
 * Only what the row says. A field it does not hold -- one that is unset, or one
 * that no reply asked for -- names nothing, and neither does an index over it,
 * as a database's unique index does not cover a null. A field with implicit
 * presence in a **message** always reads as something, so give this the row a
 * store holds, or a message that is whole.
 */
export function refsOf(desc: EntityDesc, row: Row | Message, entities: Entities): Message[] {
	const schema = refSchema(desc)
	const out: Message[] = []

	for (const m of members(schema)) {
		const index = indexOf(schema, m)
		if (index === undefined) {
			const v = m.localName === desc.key ? keyField(desc, row) : value(fieldOf(desc, m.localName), row)
			if (v !== undefined) out.push(named(schema, m.localName, v))
			continue
		}

		const by: Record<string, unknown> = {}
		for (const f of index.fields) {
			const v = part(desc, row, f, entities)
			if (v === undefined) break
			by[f.localName] = v
		}
		if (Object.keys(by).length === index.fields.length) out.push(named(schema, m.localName, create(index, by as never)))
	}

	return out
}

/**
 * picks is whether a `<Entity>Ref` names this row, by whichever of its members
 * it says.
 *
 * True only where the row says so. An index over an edge may name the neighbour
 * by something other than its key, and a row that holds the key alone cannot say
 * whether that is the same one; it is false then, as it is for a field the row
 * does not hold. `near` is for a caller who has the neighbours as well: it
 * answers with the row under a key, if there is one.
 */
export function picks(
	desc: EntityDesc,
	ref: Message,
	row: Row | Message,
	entities: Entities,
	near?: (typeName: string, id: KeyValue) => Row | Message | undefined,
): boolean {
	const schema = refSchema(desc)
	const m = members(schema).find((f) => read(ref, f) !== undefined)
	if (m === undefined) return false

	const want = read(ref, m)
	const index = indexOf(schema, m)
	if (index === undefined) return same(fieldOf(desc, m.localName), want, row)

	return index.fields.every((f) => {
		const got = read(want as Message, f)
		const edge = desc.refs?.find((r) => r.field === f.localName)
		if (edge === undefined) return got !== undefined && same(fieldOf(desc, f.localName), got, row)
		if (got === undefined) return false

		const target = targetOf(entities, edge.to)
		const held = read(row, fieldOf(desc, edge.field))
		if (held === undefined) return false

		// A row has the neighbour's key, and a message the neighbour.
		const is = isKey(held) ? { [target.key]: keyValue(target, key(held)) } : (held as Message)
		const id = keyOf(target, is)

		return picks(target, got as Message, (id === undefined ? undefined : near?.(target.typeName, id)) ?? is, entities, near)
	})
}

function refSchema(desc: EntityDesc): DescMessage {
	if (desc.ref === undefined) throw new Error(`${desc.typeName}: its contract has no reference to name a row by`)

	return desc.ref
}

function members(ref: DescMessage): readonly DescField[] {
	return ref.oneofs.find((o) => o.localName === KEY)?.fields ?? []
}

/**
 * indexOf is the message of a member that is a unique index, `<Entity>RefBy...`.
 *
 * By the message's name and not the member's: an index may be named as a field
 * of the entity that is not unique by itself.
 */
function indexOf(ref: DescMessage, m: DescField): DescMessage | undefined {
	return m.fieldKind === 'message' && m.message.typeName.startsWith(`${ref.typeName}By`) ? m.message : undefined
}

function named(ref: DescMessage, member: string, value: unknown): Message {
	return create(ref, { [KEY]: { case: member, value } } as never)
}

function isKey(v: unknown): v is KeyValue {
	return typeof v !== 'object' || v instanceof Uint8Array
}

function keyField(desc: EntityDesc, row: Row | Message): KeyValue | undefined {
	const text = keyOf(desc, row)

	return text === undefined ? undefined : keyValue(desc, text)
}

/** value is what a row holds for a field, as a message would hold it. Bytes nobody set name nothing. */
function value(f: DescField, row: Row | Message): unknown {
	const got = read(row, f)
	if (!isBytes(f) || got === undefined) return got

	const b = typeof got === 'string' ? bytes(got) : (got as Uint8Array)

	return b.length === 0 ? undefined : b
}

/** part is one field of an index: the row's own, or a reference to its neighbour. */
function part(desc: EntityDesc, row: Row | Message, f: DescField, entities: Entities): unknown {
	const edge = desc.refs?.find((r) => r.field === f.localName)
	if (edge === undefined) return f.localName === desc.key ? keyField(desc, row) : value(fieldOf(desc, f.localName), row)

	const target = targetOf(entities, edge.to)
	const held = read(row, fieldOf(desc, edge.field)) as KeyValue | Message | undefined
	const text = held === undefined || isKey(held) ? key(held) : keyOf(target, held)

	return text === undefined || text === '' ? undefined : refOf(target, text)
}

function same(f: DescField, want: unknown, row: Row | Message): boolean {
	const got = read(row, f)
	if (got === undefined) return false
	if (f.fieldKind === 'message' && isMessage(want)) return equals(f.message, want, got as Message)

	const text = key(want as KeyValue)

	return key(got as KeyValue) === text && !(isBytes(f) && text === '')
}
