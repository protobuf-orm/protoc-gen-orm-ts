/**
 * A UUID as a message carries it, sixteen bytes, and as a person writes it.
 *
 * @module
 */

const size = 16

/**
 * text is the plain written form, in lower case, of any UUID.
 *
 * It never throws. A row may hold bytes this app did not mint, and a table of
 * rows is not taken down by one of them: anything but sixteen bytes is written
 * as nothing, which is what a field nobody set comes to.
 */
export function text(b: Uint8Array | undefined): string {
	if (b?.length !== size) return ''

	let s = ''
	for (let i = 0; i < size; i++) {
		if (i === 4 || i === 6 || i === 8 || i === 10) s += '-'
		s += b[i]!.toString(16).padStart(2, '0')
	}

	return s
}

/**
 * The written forms: the plain one, the same in braces or as a URN, and the one
 * with no hyphens.
 *
 * The hyphens are matched where they belong rather than stripped from wherever
 * they are. Stripping is shorter to write, and it takes for a UUID here what a
 * server refuses to parse. The URN's prefix is in lower case for that reason
 * too: Go's `uuid.Parse` takes it in no other.
 */
const hex = '[0-9a-fA-F]'
const plain = `${hex}{8}-${hex}{4}-${hex}{4}-${hex}{4}-${hex}{12}`
const written = new RegExp(`^(?:${plain}|\\{${plain}\\}|urn:uuid:${plain}|${hex}{32})$`)

/**
 * bytes is [text] read back, from any of the written forms, and undefined for a
 * string that is not one: what somebody typed, or a URL held.
 */
export function bytes(s: string): Uint8Array<ArrayBuffer> | undefined {
	if (!written.test(s)) return undefined

	const digits = s.replace('urn:uuid:', '').replace(/[-{}]/g, '')
	const b = new Uint8Array(size)
	for (let i = 0; i < size; i++) b[i] = Number.parseInt(digits.slice(i * 2, i * 2 + 2), 16)

	return b
}

/**
 * equal is whether both name the same thing.
 *
 * Only sixteen bytes name anything, so it is false when either is absent, and
 * two empty arrays are not equal: a `bytes` field nobody set arrives as an empty
 * array, and two rows that both name no owner do not have the same one.
 */
export function equal(a?: Uint8Array, b?: Uint8Array): boolean {
	return a?.length === size && b?.length === size && a.every((v, i) => v === b[i])
}
