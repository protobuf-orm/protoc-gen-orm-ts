/**
 * Taking a message apart, and putting one back together.
 *
 * A generator could write this per entity, and the reason it does not have to
 * is that a protobuf-es descriptor knows every field's name and kind at run
 * time. So `flatten` and `nest` are written once, here, for every entity there
 * will ever be.
 *
 * @module
 */

import {
	clone,
	create,
	isFieldSet,
	isMessage,
	ScalarType,
	type DescField,
	type Message,
} from '@bufbuild/protobuf'

import type { Entities, EntityDesc, Row } from '../desc.js'
import { isBytes, read, targetOf } from '../field.js'
import { bytes, key, keyOf, keyValue } from '../key.js'
import { ALL, type Selected } from '../select.js'

/** Nested is a neighbour a message was carrying, and what was asked of it. */
export interface Nested {
	readonly to: string
	readonly value: Message
	readonly asked: Selected | undefined
}

/**
 * flatten turns a message into the row a table holds, and answers with the
 * neighbours it was carrying.
 *
 * Four things happen, and each is what makes this a store rather than a cache
 * of responses.
 *
 * **A reference becomes a key.** A row that arrived with its shelf nested holds
 * the shelf's key under `shelf`, the field the neighbour was taken out of, and
 * the shelf is stored once in its own table. Keeping the nested copy would mean
 * a shelf renamed in one place and stale in five others, which is the ordinary
 * way a cache goes wrong. A list of neighbours becomes a list of keys.
 *
 * **Bytes become text.** An identifier is sixteen bytes on the wire and a hex
 * string here; see [key] for why. It also means every reference in the store is
 * comparable with `===`, which a `Uint8Array` is not.
 *
 * **A oneof is its members.** protobuf-es has the one that is set under the
 * oneof's name; a row has it under its own, as it has every field, since that is
 * how a select asks for it. One that arrived speaks for the others too: they are
 * not set, whether or not they were asked for.
 *
 * **What was asked is what is said.** `said` is every key of the row the
 * reply speaks for: each field `asked` asked for, and every field when it is
 * undefined, which is what the server answers a request with no select. A
 * field it speaks for that arrived is in `row`; one that has presence and did
 * not arrive is not, and is cleared -- absent from the row, as it is from a
 * row first written without it. A field it does not speak for is in neither,
 * whatever the message reads there: a scalar with implicit presence that nobody
 * asked for reads as its default, and that default is not an answer.
 *
 * A neighbour is written by the same rule: by what its edge's own select asked
 * of it, or as everything where no select said.
 */
export function flatten(
	desc: EntityDesc,
	v: Message,
	entities: Entities,
	asked?: Selected,
): { row: Row; said: string[]; nested: Nested[] } {
	const refs = new Map((desc.refs ?? []).map((r) => [r.field, r.to]))
	const row: Row = {}
	const said = new Set<string>()
	const nested: Nested[] = []

	for (const f of desc.schema.fields) {
		const name = f.localName
		const ask = asked === undefined || name === desc.key ? everything : askedOf(asked, f)
		if (ask === undefined) continue

		const got = read(v, f)

		// A list has no presence, so an empty one does not say that it was read.
		// `all` asks for every column, and a list of neighbours is in none: one
		// that nothing asked for by name is left as it is held.
		if (ask === reference && f.fieldKind === 'list' && (got as unknown[]).length === 0) continue

		said.add(name)
		if (got === undefined) continue

		// Of a oneof at most one member is set, and this is it.
		for (const other of f.oneof?.fields ?? []) said.add(other.localName)

		const to = refs.get(name)
		if (to === undefined || f.message === undefined) {
			row[name] = isBytes(f) ? key(got as Uint8Array) : got
			continue
		}

		// Neighbours. What is kept here is their keys, and each goes to its own
		// table -- unless the server sent only the key, which is how it answers
		// an edge nobody gave a select of its own, and an edge to a row the
		// caller may not see.
		const target = targetOf(entities, to)
		const keys: string[] = []
		for (const n of f.fieldKind === 'list' ? (got as Message[]) : [got as Message]) {
			const text = keyOf(target, n)
			if (text === undefined) continue

			keys.push(text)
			if (ask === everything || ask === reference) {
				if (isWhole(target, n)) nested.push({ to, value: n, asked: undefined })
			} else if (carries(target, n)) {
				nested.push({ to, value: n, asked: ask })
			}
		}

		if (f.fieldKind === 'list') row[name] = keys
		else if (keys.length > 0) row[name] = keys[0]
	}

	return { row, said: [...said], nested }
}

/**
 * nest is a row read back as the message it came from, with a reference where
 * each neighbour was: a message of the neighbour's with its key and nothing else.
 */
export function nest(desc: EntityDesc, row: Row, entities: Entities): Message {
	const refs = new Map((desc.refs ?? []).map((r) => [r.field, r.to]))
	const init: Record<string, unknown> = {}

	for (const f of desc.schema.fields) {
		let got = read(row, f)
		if (got === undefined) continue

		const to = refs.get(f.localName)
		if (to !== undefined && f.message !== undefined) {
			const target = targetOf(entities, to)
			const neighbour = (text: string): Message =>
				create(target.schema, { [target.key]: keyValue(target, text) } as never)
			got = f.fieldKind === 'list' ? (got as string[]).map(neighbour) : neighbour(got as string)
		} else if (isBytes(f) && typeof got === 'string') {
			got = bytes(got)
		}

		if (f.oneof !== undefined) init[f.oneof.localName] = { case: f.localName, value: got }
		else init[f.localName] = got
	}

	return create(desc.schema, init as never)
}

/**
 * revive is a row as a mirror gives it back, with the messages in it made
 * messages again.
 *
 * A message is a plain object but for one thing: one with fields of explicit
 * presence reads the defaults of those from its prototype, and a structured
 * clone, which is what a database keeps, has none. Left so, a field nobody set
 * reads as undefined after a reload and as its default before it.
 */
export function revive(desc: EntityDesc, row: Row): Row {
	const out: Row = { ...row }

	for (const f of desc.schema.fields) {
		const d = f.message
		const got = out[f.localName]
		if (d === undefined || got === undefined || got === null) continue

		const whole = (v: unknown): unknown => (isMessage(v) ? clone(d, v) : v)
		if (f.fieldKind === 'list') out[f.localName] = (got as unknown[]).map(whole)
		else if (f.fieldKind === 'map') {
			out[f.localName] = Object.fromEntries(Object.entries(got).map(([k, v]) => [k, whole(v)]))
		} else out[f.localName] = whole(got)
	}

	return out
}

/** everything is a field asked for whole: there was no select, or it has no word for the field. */
const everything = Symbol('everything')

/** reference is an edge asked for as its key alone: `all`, with no select of the edge's own. */
const reference = Symbol('reference')

/**
 * askedOf is what `asked` asked of one field of the entity: nothing, the
 * field, its reference, or -- for an edge -- the select its neighbour is
 * read by.
 *
 * It is the contract's reading of a select:
 *
 *   - A switch is asked when it is on or `all` is.
 *   - An edge with a select of its own is asked, and its neighbour is read
 *     by that select. One with none is asked only under `all`, which reads
 *     every column and so the edge's key; otherwise its key is not read and
 *     the edge never arrives.
 *   - A field the select has no word for is one it cannot leave out, so it is
 *     answered as it was read.
 *
 * What a server does with the value of a field nobody asked for is its own
 * matter: one leaves it out and another answers its zero, and neither is read.
 *
 * The key is always answered, and `all` is not a field: it stands in the select
 * where the key would.
 */
function askedOf(asked: Selected, f: DescField): typeof everything | typeof reference | Selected | undefined {
	const sd = asked.schema.fields.find((v) => v.localName === f.localName)
	if (sd === undefined || sd.localName === ALL) return everything

	const got = asked.select as unknown as Record<string, unknown>
	const all = got[ALL] === true
	if (sd.fieldKind === 'scalar' && sd.scalar === ScalarType.BOOL) {
		return all || got[sd.localName] === true ? everything : undefined
	}

	// The select of an edge is one message, whether the edge is one or a list.
	if (sd.fieldKind === 'message' && f.message !== undefined) {
		if (isFieldSet(asked.select, sd)) return { schema: sd.message, select: got[sd.localName] as Message }

		return all ? reference : undefined
	}

	return everything
}

/**
 * carries reports whether a neighbour an edge's select asked for is a row or
 * only a reference to one.
 *
 * The server answers an edge whose row the caller may not see as the key
 * alone, as it answers an edge nobody gave a select. So a neighbour that
 * arrived with nothing but its key is that reference, and writing it as a row
 * would clear every field its select asked for. One that carries anything else
 * is the row its select read -- which, for a request made by [versioned], has
 * its version at the least.
 */
function carries(desc: EntityDesc, v: Message): boolean {
	return desc.schema.fields.some((f) => f.localName !== desc.key && isFieldSet(v, f))
}

/**
 * isWhole reports whether a nested message is a row or only a reference to one,
 * where no select said what was asked of it.
 *
 * A reply to a request with no select carries a neighbour as the server read
 * it: the whole row where something loaded it, and otherwise nothing but the
 * key. Storing the second as if it were the first replaces a complete row with
 * an almost-empty one, and does it silently -- an empty string is a legal name.
 *
 * The test is whether any field besides the key differs from its default, and
 * it is asked of the **descriptor** rather than of the object. That is not
 * fussiness: a message built by protobuf-es has every field present, so
 * `Object.entries` sees `labels: {}` and `name: ""` on a message that carries
 * nothing at all.
 *
 * There is no flag on the wire for this, and there should not be: a request
 * asked for some of a row and got what it asked for. What is missing is the
 * question nobody asked.
 */
function isWhole(desc: EntityDesc, v: Message): boolean {
	return desc.schema.fields.some((f) => {
		if (f.localName === desc.key) return false

		// The timestamps are never evidence. A caller does not write them -- the
		// server stamps them -- so their presence says nothing about whether this
		// message is a row or a reference to one. It is not a nicety: a Go server
		// may send an unselected time as Go's zero time, which is the year 1,
		// which is a value. Reading that as data is how a reference to a shelf
		// gets stored as a shelf with no name.
		if (f.fieldKind === 'message' && f.message.typeName === 'google.protobuf.Timestamp') return false

		// A member of a oneof is there because it was set, whatever it was set to.
		const got = read(v, f)
		if (f.oneof !== undefined && got !== undefined) return true

		switch (typeof got) {
			case 'undefined':
				return false
			case 'object':
				break
			default:
				return Boolean(got)
		}

		if (got instanceof Uint8Array || Array.isArray(got)) return got.length > 0

		// A map or a nested message. Both are objects with keys, and an empty one
		// of either says nothing.
		return Object.keys(got as object).some((k) => k !== '$typeName')
	})
}

/**
 * newer reports whether `a` should replace `b`.
 *
 * The version is a timestamp the server stamps on every write, and comparing it
 * is the whole of what keeps a late answer from erasing a fresh one. Two
 * answers about one row arrive out of order often enough to be ordinary: a
 * snapshot racing an event, a reconnection replaying, a queue of writes
 * draining after a restart.
 *
 * An entity with no version always replaces: there is nothing to order two
 * answers by but when they arrived. So one whose answers can cross -- anything
 * that is streamed -- wants a version.
 */
export function newer(desc: EntityDesc, a: Row, b: Row | undefined): boolean {
	if (b === undefined) return true
	if (desc.version === undefined) return true

	const [x, y] = [stamp(a[desc.version]), stamp(b[desc.version])]

	return x.seconds === y.seconds ? x.nanos >= y.nanos : x.seconds > y.seconds
}

/**
 * stamp is a protobuf Timestamp in its two halves, both 0 for one that is not
 * there. Not as one number: the nanoseconds of today are past what a number
 * counts by one, and two writes close together would be at one version.
 */
function stamp(v: unknown): { seconds: bigint; nanos: number } {
	const t = v as { seconds?: bigint; nanos?: number } | undefined

	return { seconds: t?.seconds ?? 0n, nanos: t?.nanos ?? 0 }
}
