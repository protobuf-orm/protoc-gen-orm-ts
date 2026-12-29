/**
 * Writing the request of a Patch, whose version, flags and reference follow
 * from the row being patched.
 *
 * @module
 */

import { create, type DescMessage, type Message, type MessageInitShape, type MessageShape } from '@bufbuild/protobuf'

import type { EntityDesc, Row } from './desc.js'
import { fieldOf, read } from './field.js'
import { refOf } from './ref.js'

export interface PatchOpts {
	/**
	 * The fields to clear, by the names protobuf-es gives them. It takes saying,
	 * because a field left out of a Patch is a field left alone.
	 */
	readonly clear?: readonly string[]

	/**
	 * Write whatever version the row is at now, rather than only the one that
	 * was read: somebody else's write in between is overwritten.
	 */
	readonly force?: boolean
}

/**
 * patchOf is the `<Entity>PatchRequest` that sets fields of a row, given the
 * request's descriptor.
 *
 * It names the row by its key and requires the version the row holds, so the
 * Patch is refused if the row has moved since. A row that holds none was read by
 * a select that left it out, and that is said here rather than by the server:
 * the contract refuses a Patch that says neither a version nor that it does not
 * care.
 */
export function patchOf<D extends DescMessage>(
	desc: EntityDesc,
	request: D,
	row: Row | Message,
	set: MessageInitShape<D>,
	opts: PatchOpts = {},
): MessageShape<D> {
	const init: Record<string, unknown> = { ...set, ref: refOf(desc, row) }

	// A message given as what to set would otherwise be taken for the request
	// itself, already made.
	delete init['$typeName']

	for (const name of opts.clear ?? []) {
		init[flagOf(request, `${fieldOf(desc, name).name}_null`)] = true
	}

	if (desc.version !== undefined) {
		const f = fieldOf(desc, desc.version)
		const version = read(row, f)

		if (opts.force === true) {
			// Not beside the version: the two say opposite things, and the
			// contract refuses a request with both.
			delete init[desc.version]
			init[flagOf(request, `${f.name}_force`)] = true
		} else if (version !== undefined) {
			init[desc.version] = version
		} else {
			throw new Error(`${desc.typeName}: this row holds no ${desc.version} to patch it at; read it with one, or force`)
		}
	}

	return create(request, init as MessageInitShape<D>)
}

function flagOf(request: DescMessage, name: string): string {
	const f = request.fields.find((v) => v.name === name)
	if (f === undefined) throw new Error(`${request.typeName} has no ${name}`)

	return f.localName
}
