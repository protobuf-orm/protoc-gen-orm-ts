/**
 * What a request asks of a row: `<Entity>Select`.
 *
 * @module
 */

import { clone, isFieldSet, type DescField, type DescMessage, type Message } from '@bufbuild/protobuf'

import type { Entities, EntityDesc } from './desc.js'

/** The field of `<Entity>Select` that asks for every column, by the contract's name for it. */
export const ALL = 'all'

/**
 * Selected is what a request asked of a row: the select it carried, and the
 * message that select is.
 *
 * The descriptor is here because there is nothing else to read the select by.
 * Its fields are the entity's by name, but which of the entity's fields the
 * select has a word for, and whether a word is a switch or the select of an
 * edge, is the select's descriptor to say -- and an edge's own select is
 * reached through it, at any depth.
 *
 * Nothing at all is said of a reply to a request that carried no select,
 * because the server answers such a request with everything.
 */
export interface Selected {
	readonly schema: DescMessage
	readonly select: Message
}

/**
 * versioned is a request whose answer goes into a store, with the version of
 * every entity its select reads asked for as well.
 *
 * A store orders two answers about a row by it, and a row that came without one
 * reads as older than any it holds and replaces none -- which, since a field a
 * read did not select is not answered, is every read whose select left the
 * version out. So this asks for it, at every edge the select fills, and `all`,
 * which asks for it already, is left as it is. A request with no select answers
 * everything and is given back as it was.
 *
 * Which entity a select is about is the declaration's to say; see
 * [EntityDesc.select].
 */
export function versioned<T extends Message>(d: DescMessage, req: T, entities: Entities): T {
	const f = d.fields.find((v) => v.localName === 'select')
	if (f?.fieldKind !== 'message' || !isFieldSet(req, f)) return req

	const out = clone(d, req)
	withVersion(f.message, child(out, f), entities)

	return out as Message as T
}

/** selects is the entity a message is the select of, by the declarations. */
export function selects(d: DescMessage, entities: Entities): EntityDesc | undefined {
	for (const v of entities.values()) {
		if (v.select?.typeName === d.typeName) return v
	}

	return undefined
}

/** withVersion asks for the version in a select, which is a copy, and in the selects under it. */
function withVersion(d: DescMessage, sel: Message, entities: Entities): void {
	const entity = selects(d, entities)
	if (entity === undefined) return

	const got = sel as unknown as Record<string, unknown>
	if (entity.version !== undefined && got[ALL] !== true && d.fields.some((v) => v.localName === entity.version)) {
		got[entity.version] = true
	}

	for (const f of d.fields) {
		if (f.fieldKind === 'message' && isFieldSet(sel, f)) withVersion(f.message, child(sel, f), entities)
	}
}

function child(v: Message, f: DescField): Message {
	return (v as unknown as Record<string, Message>)[f.localName]!
}
