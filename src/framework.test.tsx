// @vitest-environment jsdom

/**
 * What a framework on top of this package makes of it: declarations that say
 * more, a store and queries of its own class, and the hooks over them.
 *
 * Half of it is said to the compiler: `npm run check` is what fails when a type
 * is lost, or when a wrong use is let through.
 */

import { readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

import type { DescMessage, DescMethodUnary, MessageInitShape, MessageShape } from '@bufbuild/protobuf'
import { act, cleanup, render } from '@testing-library/react'
import { Code, ConnectError } from '@connectrpc/connect'
import { afterEach, describe, expect, expectTypeOf, it } from 'vitest'

import { entityMap, type Entities, type EntityDesc } from '@protobuf-orm/runtime'
import * as faults from '@protobuf-orm/runtime/faults'
import * as query from '@protobuf-orm/runtime/query'
import { Queries } from '@protobuf-orm/runtime/query'
import { hooksOf, useApp, type App, type CallOptsOf } from '@protobuf-orm/runtime/react'
import { Store, type Opts } from '@protobuf-orm/runtime/store'

import { entities, Item, Shelf } from './fixture/gen/entities.g.js'
import { Server } from './fixture/server.js'

interface MyMeta {
	readonly by: string
}
interface MyDesc extends EntityDesc {
	readonly icon: string
	readonly hidden?: readonly string[]
}
const mine: readonly MyDesc[] = [
	{ ...Shelf, icon: 'shelf' },
	{ ...Item, icon: 'item', hidden: ['keeper'] },
]
const at = { name: 'mine', identity: 'me' }

class MyStore extends Store<MyMeta, MyDesc> {
	protected constructor(entities: readonly MyDesc[], opts: Opts<MyMeta>) {
		super(entities, { ...opts, prefix: 'my' })
	}

	icons(): string[] {
		return [...this.entities.values()].map((v) => v.icon)
	}
}

class MyQueries extends Queries<MyMeta> {
	/** What a framework reads of its declarations, it reads off the store. */
	readonly hidden: string[]

	constructor(store: MyStore, server: Server) {
		super(store, server.transport)
		this.hidden = [...store.entities.values()].flatMap((v) => v.hidden ?? [])
	}
}

describe('a store of declarations that say more', () => {
	it('answers with them as they were given', () => {
		const store = Store.open(mine, at)
		expectTypeOf(store.desc(Item.typeName)).toExtend<MyDesc>()
		expectTypeOf(store.entities).toExtend<Entities<MyDesc>>()
		expect(store.desc(Item.typeName).icon).toBe('item')
		expect(store.desc(Item.typeName).hidden).toEqual(['keeper'])
		expect(entityMap(mine).get(Shelf.typeName)?.icon).toBe('shelf')

		const said = Store.open<MyMeta, MyDesc>(mine, at)
		expectTypeOf(said).toExtend<Store<MyMeta, MyDesc>>()

		// @ts-expect-error -- nothing declares that
		expect(store.desc(Item.typeName).colour).toBeUndefined()

		// Whatever asks for a store asks for this one as well.
		const any: Store = said
		// @ts-expect-error -- and what it is asked for then is what every declaration says
		expect(any.desc(Item.typeName).icon).toBe('item')
	})

	it('can be asked what a generated declaration leaves out', () => {
		const store = Store.open(entities, at)
		expectTypeOf(store.desc('fixture.Bin').version).toEqualTypeOf<string | undefined>()
		expect(store.desc('fixture.Bin').version).toBeUndefined()
		expect(entityMap(entities).get(Shelf.typeName)?.erased).toBe('dateErased')

		// With what a write remembers said and nothing else, as before there was more to say.
		const said = Store.open<string>(entities, at)
		expectTypeOf(said).toExtend<Store<string>>()
		expectTypeOf(said.desc('fixture.Bin')).toEqualTypeOf<EntityDesc>()
	})
})

describe('a store of a class of its own', () => {
	it('is opened as one', () => {
		const store = MyStore.open(mine, at)
		expectTypeOf(store).toEqualTypeOf<MyStore>()
		expectTypeOf(store.desc(Item.typeName)).toEqualTypeOf<MyDesc>()
		expect(store).toBeInstanceOf(MyStore)
		expect(store).toBeInstanceOf(Store)
		expect(store.icons()).toEqual(['shelf', 'item'])
		expect(store.prefix).toBe('my')

		expect(Store.open(mine, at)).not.toBeInstanceOf(MyStore)
	})

	it('is opened with what it is a store of, and only by open', () => {
		// @ts-expect-error -- declarations that do not say what it is to say
		MyStore.open(entities, at)
		// @ts-expect-error -- a mirror whose writes remember something else
		const wrong = (disk: Opts<string>['disk'] & {}) => MyStore.open(mine, { ...at, disk })
		// @ts-expect-error -- not the way in
		const made = () => new MyStore(mine, at)
		// @ts-expect-error -- nor of the class it extends
		const base = () => new Store(mine, at)
		expect([wrong, made, base]).toHaveLength(3)
	})

	it('is a Store where a class leaves open what it is a store of', () => {
		class Open<M, D extends EntityDesc> extends Store<M, D> {}
		const store = Open.open(mine, at)
		expectTypeOf(store).toExtend<Store<unknown, MyDesc>>()
		expect(store.desc(Item.typeName).icon).toBe('item')
		expect(store).toBeInstanceOf(Open)
	})
})

describe('the hooks of an app with both', () => {
	afterEach(cleanup)

	interface MyApp extends App<MyQueries, MyStore> {}
	const hooks = hooksOf<MyApp>()

	it('answer with them, and the ones here with the same app', async () => {
		const store = MyStore.open(mine, at)
		const queries = new MyQueries(store, new Server())
		const seen: unknown[] = []
		function Page() {
			const app = hooks.useApp()
			expectTypeOf(app.store).toEqualTypeOf<MyStore>()
			expectTypeOf(app.queries).toEqualTypeOf<MyQueries>()
			seen.push(app.store.icons(), app.store.desc(Item.typeName).icon, app.queries.hidden, useApp().store)

			return null
		}
		await act(async () => void render(<hooks.Provider app={{ store, queries }}><Page /></hooks.Provider>))
		expect(seen).toEqual([['shelf', 'item'], 'item', ['keeper'], store])

		const plain = Store.open<MyMeta>(entities, at)
		// @ts-expect-error -- not the store this app is of
		const wrong = () => hooks.Provider({ app: { store: plain, queries } })
		expect(wrong).toBeDefined()
		queries.close()
	})
})

describe('a call of a framework\'s own', () => {
	class Narrow extends Queries<MyMeta> {
		override call<I extends DescMessage, O extends DescMessage>(
			method: DescMethodUnary<I, O>,
			input: MessageInitShape<I>,
			opts?: { readonly revalidate?: boolean },
		): Promise<MessageShape<O>> {
			return super.call(method, input, opts)
		}
	}

	it('leaves out of the hooks what it does not take', () => {
		expectTypeOf<CallOptsOf<Narrow>>().toEqualTypeOf<{ readonly revalidate?: boolean }>()
		expectTypeOf<CallOptsOf<MyQueries>>().toHaveProperty('transport')
	})
})

describe('what is said to a caller who is done', () => {
	it('is the same whatever they ask', async () => {
		const store = Store.open(entities, at)
		const queries = new Queries(store, new Server().transport)
		void store.forget()
		const { add } = Shelf.service.method
		const said = 'query: this caller is done'
		await expect(queries.call(add, {})).rejects.toMatchObject({ rawMessage: said })
		await expect(queries.send(add, {})).rejects.toThrow(said)
		expect(queries.get(add, {}).key).toBeDefined()
		await act(async () => {})
		expect(queries.get(add, {}).error).toMatchObject({ rawMessage: said })
	})
})

describe('reading an error', () => {
	const src = (path = ''): string => join(process.cwd(), 'src', path)

	/** reached is every module of ours that importing this one loads, and every package. */
	function reached(file: string, seen = new Set<string>()): Set<string> {
		const name = relative(src(), file)
		if (seen.has(name)) return seen
		seen.add(name)
		for (const [, types, from] of readFileSync(file, 'utf8').matchAll(/^(?:import|export)\s+(type\s)?(?:[^'"]*?\sfrom\s+)?'([^']+)'/gm)) {
			if (types !== undefined) continue
			if (from!.startsWith('.')) reached(join(dirname(file), from!.replace(/\.js$/, '.ts')), seen)
			else seen.add(from!)
		}

		return seen
	}

	it('needs no engine, and is what the engine does', () => {
		expect(Object.keys(faults).sort()).toEqual(['fateOf', 'retryAfter', 'unjudged'])
		for (const [name, f] of Object.entries(faults)) expect(query[name as keyof typeof query]).toBe(f)
		expect(faults.fateOf(new ConnectError('', Code.Unauthenticated))).toBe('signin')

		const got = reached(src('faults.ts'))
		expect([...got].filter((v) => v.endsWith('.ts')).sort()).toEqual(['faults.ts', 'query/faults.ts', 'query/gen/google/rpc/error_details_pb.ts'])
		expect(reached(src('query/index.ts'))).toContain('query/queries.ts')
	})

	it('nor does the root need Connect', () => {
		expect(reached(src('index.ts'))).not.toContain('@connectrpc/connect')
	})

	it('is among what the package exports, each of which has a source', () => {
		const { exports } = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as { exports: Record<string, { import: string } | string> }
		expect(Object.keys(exports)).toContain('./faults')
		for (const v of Object.values(exports)) {
			if (typeof v !== 'string') expect(() => readFileSync(v.import.replace('./dist/', 'src/').replace(/\.js$/, '.ts'))).not.toThrow()
		}
	})
})
