// @vitest-environment jsdom

/** The README's example of the hooks, as `readme.test.ts` is of the rest: its `tsx` blocks, line for line. */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, expectTypeOf, it } from 'vitest'

import { keyOf } from '@protobuf-orm/runtime'
import { Queries, type CallOpts } from '@protobuf-orm/runtime/query'
import { Provider, useCall, useQuery } from '@protobuf-orm/runtime/react'
import { hooksOf, type App } from '@protobuf-orm/runtime/react'
import { Store } from '@protobuf-orm/runtime/store'

import { entities, Item, Shelf } from './gen/entities.g.js'
import { CatalogService } from './gen/fixture/catalog_pb.js'
import { ItemService } from './gen/fixture/fixture_svc.g_pb.js'
import { Server } from './server.js'

const server = new Server()
const on = server.put(Shelf, { name: 'tools' }) as unknown as { id: Uint8Array<ArrayBuffer> }
const shelf = { key: { case: 'id' as const, value: on.id } }
const store = Store.open(entities, { name: 'workshop', identity: 'me' })
const queries = new Queries(store, server.transport)

afterEach(cleanup)

const settled = () => act(() => new Promise<void>((ok) => setTimeout(ok, 10)))

it('draws a list and adds to it', async () => {
	function Items() {
		const { state, data } = useQuery(CatalogService.method.list, {})
		const add = useCall(ItemService.method.add)

		return (
			<>
				<ul>{data?.items.map((v) => <li key={keyOf(Item, v)}>{v.name}</li>) ?? state}</ul>
				<button onClick={() => add.call({ name: 'plane', shelf })}>{add.state === 'pending' ? 'Adding' : 'Add'}</button>
			</>
		)
	}

	const page = (
		<Provider app={{ store, queries }}>
			<Items />
		</Provider>
	)

	render(page)
	expect(screen.getByRole('list').textContent).toBe('pending')
	await settled()
	expect(screen.getByRole('list').textContent).toBe('')

	fireEvent.click(screen.getByText('Add'))
	expect(screen.getByRole('button').textContent).toBe('Adding')
	await settled()
	expect(screen.getAllByRole('listitem').map((v) => v.textContent)).toEqual(['plane'])
})

it('types the hooks for queries of a framework\'s own', () => {
	class MyQueries extends Queries<string, { reason: string }> {}

	interface MyApp extends App<MyQueries> {}
	const { useApp, useCall, useWrites } = hooksOf<MyApp>()

	expectTypeOf(useApp).returns.toEqualTypeOf<MyApp>()
	expectTypeOf(useWrites).returns.toEqualTypeOf<ReturnType<MyQueries['writes']>>()
	const said = (add: ReturnType<typeof useCall<typeof ItemService.method.add.input, typeof ItemService.method.add.output>>) => add.call
	expectTypeOf(said).returns.parameter(1).toEqualTypeOf<(CallOpts & { reason: string }) | undefined>()
})

it('is what the README shows', () => {
	const lines = (s: string): string => `\n${s.split('\n').map((v) => v.trim()).join('\n')}\n`

	// By the working directory, since a DOM has an idea of its own of what a URL is.
	const here = lines(readFileSync(join(process.cwd(), 'src/fixture/readme.react.test.tsx'), 'utf8'))
	const blocks = [...readFileSync(join(process.cwd(), 'README.md'), 'utf8').matchAll(/^```tsx\n(.*?)\n```$/gms)].map((m) => m[1]!)

	expect(blocks).toHaveLength(2)
	for (const block of blocks) {
		// The import is above, away from what follows it.
		for (const part of block.split(/(?<=^import .*)\n\n/m)) expect(here).toContain(lines(part))
	}
})
