/**
 * The local store: rows of every entity of one app, for one caller.
 *
 * It is opened over the generated declarations, and everything it does is
 * written once rather than per entity -- see [EntityDesc] for why that is the
 * whole design.
 *
 *   import { digest, Store } from '@protobuf-orm/runtime/store'
 *   import { entities, Shelf } from './gen/entities.g.js'
 *
 *   const store = Store.open(entities, { name: 'library', identity: await digest(whoTheyAre) })
 *   store.put(Shelf.typeName, await client.shelf.get({ ref }))
 *
 * A `Get` with no select answers the whole row, which is what `put` writes. One
 * that carried a select goes in by `answer`, told what it asked -- the version
 * among it, or the row replaces none the store holds (see [newer]):
 *
 *   const select = create(ShelfSelectSchema, { name: true, dateUpdated: true })
 *   store.answer(Shelf.typeName, { schema: ShelfSelectSchema, select }, await client.shelf.get({ ref, select }))
 *
 * @module
 */

export { Store, WRITES, roundtrip } from './store.js'
export type { Change, Key, Opts } from './store.js'
export { Writes } from './writes.js'
export { digest } from './digest.js'
export { flatten, newer } from './flat.js'
export type { Changes, Disk, Held, Hold, Queue, Queued, Refusal } from './disk.js'

export { bytes, key } from '../key.js'
export type { KeyValue } from '../key.js'
export type { EntityDesc, RefDesc, Row } from '../desc.js'
export type { Selected } from '../select.js'
