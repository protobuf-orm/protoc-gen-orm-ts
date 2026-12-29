/**
 * What a store is called, and so its mirror and whatever else is kept or held
 * under its name.
 *
 * @module
 */

/** PREFIX is what the names of databases begin with, when an app says nothing else. */
export const PREFIX = 'orm'

/**
 * storeName is `<app>:<identity>`.
 *
 * Each half is escaped, so that the one colon in it is the one between them.
 * Written as they are, an app `a` with an identity `b:c` and an app `a:b` with an
 * identity `c` would be one store, and one caller's rows would be drawn for
 * another. A digest, and an ordinary name, is written as it is.
 */
export function storeName(at: { readonly name: string; readonly identity: string }): string {
	return `${encodeURIComponent(at.name)}:${encodeURIComponent(at.identity)}`
}
