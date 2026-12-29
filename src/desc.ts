/**
 * What a generated entity declaration says.
 *
 * The whole design of this package is in the shape of this file: the generator
 * writes **data**, and the behaviour is here, once. A generator that emitted
 * the bodies of reading, writing and comparing for every entity would be
 * hundreds of lines of string-building for a handful of tables, and nobody
 * could read what came out.
 *
 * Everything those bodies would do can be done at run time, because a
 * protobuf-es descriptor carries every field's name, number and kind. What it
 * does not carry, or carries where this side cannot reach it, is what is below.
 *
 * @module
 */

import type { DescMessage, DescService } from '@bufbuild/protobuf'

/** RefDesc is a field that names another entity rather than holding a value. */
export interface RefDesc {
	/** The field, as protobuf-es names it: `shelf`. */
	readonly field: string

	/** What it names, by full protobuf name: `library.Shelf`. */
	readonly to: string

	/** Whether it names any number of them, rather than one. */
	readonly list?: boolean
}

/**
 * EntityDesc is one entity, as the generator declares it from the schema.
 *
 * It is data an app or a framework may add to: everything here takes an
 * `EntityDesc` and reads no more than what this says.
 *
 * The schema's indexes are **not** here. Nothing on this side has a question to
 * answer with one: rows are reached by key, and order and membership are what
 * the server answered with. A local index would serve only a local query, and a
 * local query runs over whatever happens to be held -- so it would answer a
 * different question confidently. What an index does say on this side, which is
 * a way to name a row, is in [EntityDesc.ref].
 */
export interface EntityDesc {
	readonly typeName: string
	readonly schema: DescMessage

	/**
	 * The field a row of this entity is named by, as protobuf-es names it.
	 *
	 * Said rather than assumed: a field called `id` is a convention, and
	 * something reading a name to decide what a field means is something that
	 * will be wrong quietly on the schema that does it differently. Its kind is
	 * the schema's to say, and is read from the descriptor; see [keyValue].
	 */
	readonly key: string

	/**
	 * The field two answers about one row are ordered by, as protobuf-es names
	 * it: `dateUpdated`.
	 *
	 * Absent for an entity that has none, whose answers replace each other in
	 * the order they arrive.
	 */
	readonly version?: string

	/**
	 * The field that says when a row was erased, as protobuf-es names it.
	 *
	 * For a caller that shows such a row. Nothing here reads it: a server leaves
	 * erased rows out of what it answers, and a row is taken out of a store by
	 * being said to be gone.
	 */
	readonly erased?: string

	/** Which fields name other entities, so that a row can be taken apart from its neighbours. */
	readonly refs?: readonly RefDesc[]

	/**
	 * The `bytes` fields the schema types as a UUID, as protobuf-es names them.
	 *
	 * It is here because it is the one thing about a `bytes` field that this
	 * side cannot work out. A descriptor says `bytes`; the schema said UUID; and
	 * every sixteen bytes can be read as one -- so anything deciding from the
	 * value prints a trace of the same length as though it named a row.
	 *
	 * Nothing here reads it. It is for a caller that has a row and has to show it.
	 */
	readonly ids?: readonly string[]

	/** `<Entity>Ref`, the message that names a row, when the contract has it. */
	readonly ref?: DescMessage

	/** `<Entity>Select`, the message that asks for some of a row, when the contract has it. */
	readonly select?: DescMessage

	/**
	 * The service that answers about this entity, which is what turns a
	 * declaration into a call.
	 *
	 * It cannot be worked out from `schema`: an entity's message and its service
	 * are declared in two `.proto` files, the schema's and the contract's.
	 *
	 * Which verbs there are is the service's to say, and it says it by having
	 * them: `service.method.patch` is undefined for an entity that has no Patch.
	 *
	 * Absent for an entity that is stored and not served.
	 */
	readonly service?: DescService
}

/**
 * Entities is every entity of one app, by full protobuf name; see [entityMap].
 * `D` is their declaration, where a framework's says more than [EntityDesc].
 */
export type Entities<D extends EntityDesc = EntityDesc> = ReadonlyMap<string, D>

/**
 * entityMap is a list of declarations as what everything that follows an edge
 * takes.
 *
 * A generated declaration is typed by what it says, and one with no version has
 * no such property at all; as an [EntityDesc] besides, it can be asked.
 */
export function entityMap<D extends EntityDesc = EntityDesc>(entities: Iterable<D>): Entities<D & EntityDesc> {
	const by = new Map<string, D>()
	for (const v of entities) by.set(v.typeName, v)

	return by
}

/**
 * Row is a message with its neighbours taken out: what a table holds.
 *
 * Every field is under its own name, a oneof's members among them. What differs
 * from the message is that a `bytes` field is text (see [key]) -- one that is
 * repeated is left as it is -- and that an edge holds the text of its
 * neighbour's key, or a list of them.
 */
export type Row = Record<string, unknown>
