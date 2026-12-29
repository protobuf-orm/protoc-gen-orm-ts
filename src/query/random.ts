/**
 * Bytes nobody can guess, from wherever this is running.
 *
 * There is no falling back to `Math.random`. What is named here is kept on a
 * disk several pages share, and two of them naming a write the same would be one
 * replacing the other's. A browser has a source on every page, plain HTTP
 * included, and so has Node; what is left is a runtime that is neither.
 *
 * @module
 */
export function random(n: number): Uint8Array {
	const source = (globalThis as { crypto?: { getRandomValues?: (v: Uint8Array) => Uint8Array } }).crypto
	if (source?.getRandomValues === undefined) {
		throw new Error('query: no crypto.getRandomValues, so a write that waits cannot be named')
	}

	return source.getRandomValues(new Uint8Array(n))
}
