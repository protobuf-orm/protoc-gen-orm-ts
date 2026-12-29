/** A reloaded page draws its list on the first frame, from the mirror of its store. */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import 'fake-indexeddb/auto'

import { entities, Item, Shelf } from '../fixture/gen/entities.g.js'
import { CatalogService } from '../fixture/gen/fixture/catalog_pb.js'
import { Server, until } from '../fixture/server.js'
import { Store } from '../store/index.js'
import { deleteDisk, openDisk } from '../store/idb.js'
import { Queries } from './index.js'

const at = { name: 'reload', identity: 'me' }
let server: Server
let item: ReturnType<Server['put']>
let pages: Queries[]

beforeEach(async () => {
	await deleteDisk(at)
	server = new Server()
	pages = []
	const shelf = server.put(Shelf, { name: 'tools' }) as never as { id: Uint8Array }
	item = server.put(Item, { name: 'saw', shelf: { id: shelf.id } })
})
afterEach(() => pages.forEach((v) => v.close()))

async function opened() {
	const store = Store.open(entities, { ...at, disk: await openDisk(entities, at) })
	await store.hydrate()
	const queries = new Queries(store, server.transport)
	pages.push(queries)

	return { store, queries, now: () => queries.get(CatalogService.method.list, {}) }
}

/** read is a page that drew the list and has written it out. */
async function read() {
	const page = await opened()
	page.queries.subscribe(page.now().key, () => {})
	await until(() => page.now().state === 'ok')
	await page.store.flushed()

	return page
}

describe('a reloaded page', () => {
	it('answers from the mirror before the server has said anything', async () => {
		await (await read()).store.close()

		// The page comes back, and the server is not answering -- which is what
		// a cold load over a slow connection is.
		server.gate = new Promise(() => {})
		const { store, now } = await opened()
		expect(now()).toMatchObject({ state: 'ok', data: { items: [{ name: 'saw' }] } })

		// Read through the store, as everything is: the list is an order and a
		// membership, and the row it names is the one copy.
		expect(store.all(Item.typeName)).toHaveLength(1)
		await store.close()
	})

	it('lets the read behind it correct what was drawn', async () => {
		await (await read()).store.close()

		// While the tab was closed somebody erased it. The mirror still names
		// it, so it is drawn -- and then it is not.
		server.drop(Item, item)
		const { store, queries, now } = await opened()
		expect(now().data?.items).toHaveLength(1)
		queries.subscribe(now().key, () => {})
		await until(() => now().data?.items.length === 0)
		await store.close()
	})

	it('draws nothing of a caller who signed out', async () => {
		const { store } = await read()

		// An answer is a list of keys this caller was allowed to see. Forgotten
		// and closed as a page signing out does it, awaiting nothing between.
		void store.forget()
		await store.close()

		server.gate = new Promise(() => {})
		const next = await opened()
		expect(next.now()).toMatchObject({ state: 'pending', data: undefined })
		await next.store.close()
	})
})
