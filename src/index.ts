/**
 * The contract an ORM schema makes, from the client's side: what an entity is
 * declared to be, how a row of it is named, and the requests that follow from a
 * row.
 *
 * Pure functions over descriptors and declarations. There is no state here, and
 * nothing that sends anything: `./store` holds rows, `./query` asks for them.
 *
 * @module
 */

export { entityMap } from './desc.js'
export type { Entities, EntityDesc, RefDesc, Row } from './desc.js'
export { key, keyOf, keyValue } from './key.js'
export type { KeyValue } from './key.js'
export { picks, refOf, refsOf } from './ref.js'
export { patchOf } from './patch.js'
export type { PatchOpts } from './patch.js'
export { selects, versioned } from './select.js'
export type { Selected } from './select.js'
export * as uuid from './uuid.js'
