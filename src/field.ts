/**
 * Reading one field of a row or of a message, which hold it differently.
 *
 * @module
 */

import { isFieldSet, isMessage, ScalarType, type DescField, type Message } from '@bufbuild/protobuf'
import { FeatureSet_FieldPresence } from '@bufbuild/protobuf/wkt'

import type { Entities, EntityDesc, Row } from './desc.js'

/** fieldOf is a field of an entity by the name protobuf-es gives it. */
export function fieldOf(desc: EntityDesc, localName: string): DescField {
	const f = desc.schema.fields.find((v) => v.localName === localName)
	if (f === undefined) throw new Error(`${desc.typeName} has no field ${localName}`)

	return f
}

/** targetOf is the declaration of the entity an edge names. */
export function targetOf(entities: Entities, typeName: string): EntityDesc {
	const v = entities.get(typeName)
	if (v === undefined) throw new Error(`no entity ${typeName} is declared here, and an edge names it`)

	return v
}

/**
 * read is what a field holds, or undefined where it holds nothing.
 *
 * A row has a member of a oneof under its own name, as it has every field; a
 * message has it under the oneof's. And a message has a value for a field that
 * was not set, which for one that has presence is not what it holds.
 */
export function read(v: Row | Message, f: DescField): unknown {
	const got = v as Record<string, unknown>
	if (!isMessage(v)) return got[f.localName] ?? undefined
	if (hasPresence(f) && !isFieldSet(v, f)) return undefined
	if (f.oneof !== undefined) return (got[f.oneof.localName] as { value?: unknown }).value

	return got[f.localName] ?? undefined
}

/**
 * hasPresence is whether a field can be unset as well as empty: a message, a
 * member of a oneof, or a scalar declared with explicit presence. For the rest,
 * what the message reads is what arrived, its default included.
 */
export function hasPresence(f: DescField): boolean {
	if (f.oneof !== undefined || f.fieldKind === 'message') return true
	if (f.fieldKind === 'scalar' || f.fieldKind === 'enum') return f.presence !== FeatureSet_FieldPresence.IMPLICIT

	return false
}

export function isBytes(f: DescField): boolean {
	return f.fieldKind === 'scalar' && f.scalar === ScalarType.BYTES
}
