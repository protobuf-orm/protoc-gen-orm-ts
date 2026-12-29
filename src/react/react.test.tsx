// @vitest-environment jsdom

/**
 * The React binding, in a DOM.
 *
 * Everything under it is checked where it is. What is left is what turns a
 * subscription into a render, and the only way to know it does is to render
 * something and change a row under it.
 */

import type { DescMessage, DescMethodUnary, MessageInitShape } from '@bufbuild/protobuf'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { StrictMode, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'

import { entities, Item, Locker, Shelf } from '../fixture/gen/entities.g.js'
import { CatalogService } from '../fixture/gen/fixture/catalog_pb.js'
import type { Item as ItemMsg, Locker as LockerMsg } from '../fixture/gen/fixture/fixture_pb.js'
import { ItemService } from '../fixture/gen/fixture/fixture_svc.g_pb.js'
import { newId } from '../fixture/id.js'
import { Server } from '../fixture/server.js'
import { Queries, type CallOpts, type LiveSource, type Write } from '../query/index.js'
import { Store } from '../store/index.js'
import { hooksOf, Provider, useApp, useCall, useQuery, useRow, useWrites, type App as Base } from './index.js'

const list = CatalogService.method.list
const id = newId()
const ref = { key: { case: 'id' as const, value: id } }

let server: Server
let app: Base
let asked: string[]

beforeEach(() => {
	server = new Server()
	const shelf = server.put(Shelf, { name: 'tools' }) as never as { id: Uint8Array }
	server.put(Item, { id, name: 'saw', shelf: { id: shelf.id } })
	asked = server.way.calls

	const store = Store.open(entities, { name: 'react', identity: 'x' })
	app = { store, queries: new Queries(store, server.transport) }
})
afterEach(() => {
	cleanup()
	app.queries.close()
})

/** One component drawing one row, by name so a test can find it. */
function Name(props: { at: string }): ReactNode {
	const { data } = useQuery(list, {})

	return <span data-testid={props.at}>{data?.items[0]?.name ?? '...'}</span>
}

const textOf = (at: string) => screen.getByTestId(at).textContent

/** flush lets whatever a render started finish. */
async function flush(): Promise<void> {
	await act(async () => {
		await new Promise((ok) => setTimeout(ok, 10))
	})
}

describe('a component draws what a query answered', () => {
	it('renders what came back', async () => {
		render(<Provider app={app}><Name at="a" /></Provider>)

		// Nothing has answered yet, and the hook says so rather than throwing or
		// suspending -- what to show while waiting is the app's decision.
		expect(textOf('a')).toBe('...')
		await flush()
		expect(textOf('a')).toBe('saw')
	})

	it('and says what is missing where there is no app', () => {
		const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
		expect(() => render(<Name at="a" />)).toThrow('no <Provider app={...}> above this component')
		quiet.mockRestore()
	})

	it('keeps its answer when it is read again and fails, with the failure beside it', async () => {
		function List(): ReactNode {
			const { state, data, error } = useQuery(list, {})

			return <span data-testid="a">{`${state} ${data?.items[0]?.name} ${error === undefined}`}</span>
		}
		render(<Provider app={app}><List /></Provider>)
		await flush()
		expect(textOf('a')).toBe('ok saw true')

		server.way.offline = true
		app.queries.forget()
		await flush()
		expect(textOf('a')).toBe('error saw false')

		server.way.offline = false
		app.queries.forget()
		await flush()
		expect(textOf('a')).toBe('ok saw true')
	})
})

describe('a query a component asks to have read every so often', () => {
	afterEach(() => vi.useRealTimers())

	it('is, at an interval that may change, and is not once the component goes', async () => {
		vi.useFakeTimers()
		const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

		function Polled(props: { every?: number }): ReactNode {
			const { data } = useQuery(list, {}, props)

			return <span data-testid="p">{data?.items[0]?.name ?? '...'}</span>
		}
		const at = (every?: number) => (
			<Provider app={app}>
				<Name at="a" />
				<Polled {...(every === undefined ? {} : { every })} />
			</Provider>
		)

		const { rerender, unmount } = render(at(5_000))
		await pass(0)
		server.set(Item, server.all(Item)[0]!, { name: 'renamed' })
		await pass(5_000)
		expect([textOf('p'), textOf('a')]).toEqual(['renamed', 'renamed'])
		expect(asked).toHaveLength(2)

		rerender(at(1_000))
		await pass(1_000)
		expect(asked).toHaveLength(3)

		rerender(at())
		await pass(60_000)
		expect(asked).toHaveLength(3)

		rerender(at(5_000))
		unmount()
		const was = asked.length
		await pass(60_000)
		expect(asked).toHaveLength(was)
	})
})

describe('one row, two places, one change', () => {
	it('re-renders both, with nothing joining them up', async () => {
		render(<Provider app={app}><Name at="a" /><Name at="b" /></Provider>)
		await flush()
		expect(asked).toEqual(['List'])

		// Somebody else changes it: a stream, another query's answer, or this
		// app's own write somewhere far from here all end up in this place.
		await act(async () => app.store.put(Item.typeName, server.set(Item, server.all(Item)[0]!, { name: 'renamed' })))
		expect([textOf('a'), textOf('b')]).toEqual(['renamed', 'renamed'])
	})

	it('does not re-render for an answer it decided to ignore', async () => {
		let renders = 0
		function Counting(): ReactNode {
			renders++

			return <Name at="c" />
		}
		function Drawing(): ReactNode {
			useQuery(list, {})

			return <Counting />
		}
		const old = server.all(Item)[0]!
		server.set(Item, old, { name: 'newer' })
		render(<Provider app={app}><Drawing /></Provider>)
		await flush()

		// Older than what is held, so the store keeps what it has -- and a
		// screen that redrew for it would be redrawing for nothing.
		const was = renders
		await act(async () => app.store.put(Item.typeName, old))
		expect(renders).toBe(was)
		expect(textOf('c')).toBe('newer')
	})
})

describe('a component is told whether its answer is live', () => {
	it('while its stream is open, and once it is not, and closes it when it goes', async () => {
		let end = (): void => {}
		let open = 0
		const live: LiveSource = {
			source: () => ({
				async *open({ signal, onOpen }) {
					open++
					;(signal as AbortSignal).addEventListener('abort', () => open--)
					onOpen()
					yield []
					await new Promise<void>((ok) => (end = ok))
				},
			}),
		}
		const queries = new Queries(app.store, server.transport, { live })
		function Live(): ReactNode {
			const { data, live } = useQuery(list, {})

			return <span data-testid="live">{`${data?.items[0]?.name} ${live}`}</span>
		}

		// Strict, which mounts everything twice: what the first mount started
		// must be gone with it.
		const { unmount } = render(<StrictMode><Provider app={{ store: app.store, queries }}><Live /></Provider></StrictMode>)
		await flush()
		await flush()
		expect(textOf('live')).toBe('saw true')
		expect(open).toBe(1)

		await act(async () => end())
		await flush()
		expect(textOf('live')).toBe('saw false')

		const calls = asked.length
		unmount()
		await new Promise((ok) => setTimeout(ok, 400))
		expect(asked).toHaveLength(calls)
	})
})

describe('useRow reads a row on its own', () => {
	it('follows the row, by a key of its kind or none, and stops when the component goes', async () => {
		let renders = 0
		function Neighbour(props: { code?: string }): ReactNode {
			renders++
			const v = useRow<ItemMsg>(Item.typeName, id)
			const w = useRow<LockerMsg>(Locker.typeName, props.code)

			return <span data-testid="n">{`${v?.name ?? 'nothing'} ${w?.label ?? 'nothing'}`}</span>
		}
		const at = (code?: string) => <Provider app={app}><Neighbour {...(code === undefined ? {} : { code })} /></Provider>
		const { rerender, unmount } = render(at())

		// Nothing has it yet, which is the caller's cue to go and ask.
		expect(textOf('n')).toBe('nothing nothing')
		await act(async () => {
			app.store.put(Item.typeName, server.all(Item)[0]!)
			app.store.put(Locker.typeName, server.put(Locker, { code: 'A-1', label: 'mine' }))
		})
		expect(textOf('n')).toBe('saw nothing')
		rerender(at('A-1'))
		expect(textOf('n')).toBe('saw mine')

		unmount()
		const was = renders
		await act(async () => app.store.apply(Item.typeName, [{ key: id }]))
		expect(renders).toBe(was)
	})
})

describe('a write shows up wherever the row is', () => {
	let caught: unknown
	beforeEach(() => (caught = undefined))

	/** Rename is a form, reduced to the part that matters. */
	function Rename(): ReactNode {
		const patch = useCall(ItemService.method.patch)

		return (
			<button data-testid="rename" onClick={() => void patch.call({ ref, name: 'renamed' }).catch((err: unknown) => (caught = err))}>
				{`${patch.state} ${patch.data?.name}`}
			</button>
		)
	}

	it('re-renders what was drawing it, and reads the lists again, because a set can change', async () => {
		render(<Provider app={app}><Name at="a" /><Rename /></Provider>)
		await flush()
		expect([textOf('a'), textOf('rename')]).toEqual(['saw', 'idle undefined'])

		// Held, so that what the list draws can only be from the store.
		let open = (): void => {}
		server.gate = new Promise((ok) => (open = ok))
		await act(async () => void fireEvent.click(screen.getByTestId('rename')))
		await flush()
		expect([textOf('a'), textOf('rename')]).toEqual(['renamed', 'ok renamed'])
		expect(asked).toEqual(['List', 'Patch', 'List'])
		open()
		await flush()
	})

	it('says so when the write failed, and still throws', async () => {
		render(<Provider app={app}><Rename /></Provider>)
		server.way.offline = true
		await act(async () => void fireEvent.click(screen.getByTestId('rename')))
		await flush()
		expect(textOf('rename')).toBe('error undefined')
		expect(caught).toBeInstanceOf(Error)
	})
})

describe('useWrites draws what is waiting to be sent', () => {
	it('follows a write from kept to sent', async () => {
		function Waiting(): ReactNode {
			return <span data-testid="waiting">{useWrites().filter((w) => w.state === 'waiting').length}</span>
		}
		render(<Provider app={app}><Waiting /></Provider>)
		expect(textOf('waiting')).toBe('0')

		server.way.offline = true
		await act(async () => void (await app.queries.send(ItemService.method.patch, { ref, name: 'kept' })))
		await flush()
		expect(textOf('waiting')).toBe('1')

		server.way.offline = false
		await act(() => app.queries.flush())
		expect(textOf('waiting')).toBe('0')
		expect(app.store.row(Item.typeName, id)).toMatchObject({ name: 'kept' })
	})
})

describe('a framework with queries of its own', () => {
	interface Meta {
		readonly note?: string
	}
	interface Said {
		readonly note?: string
	}

	/** Its kept write, with what it keeps under a name of its own. */
	interface Noted extends Omit<Write<Meta>, 'meta'> {
		readonly note: string | undefined
	}
	const noted = ({ meta, ...v }: Write<Meta>): Noted => ({ ...v, note: meta?.note })

	class Mine extends Queries<Meta, Said> {
		private shown: { of: readonly Write<Meta>[]; v: readonly Noted[] } | undefined

		constructor(store: Store<Meta>) {
			super(store, server.transport, {
				context: {
					meta: (opts) => (opts?.note === undefined ? undefined : { note: opts.note }),
					headers: (call) => ('meta' in call && call.meta?.note !== undefined ? { 'x-note': call.meta.note } : {}),
				},
			})
		}

		override async send<I extends DescMessage, O extends DescMessage>(
			method: DescMethodUnary<I, O>,
			input: MessageInitShape<I>,
			opts?: Said,
		): Promise<Noted> {
			return noted(await super.send(method, input, opts))
		}

		override writes(): readonly Noted[] {
			const of = super.writes()
			if (this.shown?.of !== of) this.shown = { of, v: of.map(noted) }

			return this.shown.v
		}
	}

	// All a framework writes to offer the hooks for it.
	interface App extends Base<Mine> {}
	const mine = hooksOf<App>()

	it('offers the hooks typed for it, over the one context', async () => {
		const store = Store.open<Meta>(entities, { name: 'mine', identity: 'x' })
		const own: App = { store, queries: new Mine(store) }

		function Panel(): ReactNode {
			const patch = mine.useCall(ItemService.method.patch)
			const [w] = mine.useWrites()
			expectTypeOf(mine.useApp()).toEqualTypeOf<App>()
			expectTypeOf(mine.useWrites()).toEqualTypeOf<readonly Noted[]>()
			expectTypeOf(patch.call).parameter(1).toEqualTypeOf<(CallOpts & Said) | undefined>()

			return (
				<button data-testid="own" onClick={() => void patch.call({ ref, name: 'renamed' }, { note: 'why', revalidate: false })}>
					{`${patch.state} ${w?.note}`}
				</button>
			)
		}

		// `Name` is written against the package and `Panel` against the
		// framework, and either's Provider serves both.
		for (const One of [Provider, mine.Provider]) {
			const { unmount } = render(<One app={own}><Name at="a" /><Panel /></One>)
			await flush()
			await act(async () => void fireEvent.click(screen.getByTestId('own')))
			await flush()
			expect([textOf('a'), textOf('own')]).toEqual(['renamed', 'ok undefined'])
			expect(server.way.heads[asked.lastIndexOf('Patch')]).toMatchObject({ 'x-note': 'why' })

			server.way.offline = true
			await act(async () => void (await own.queries.send(ItemService.method.patch, { ref, name: 'later' }, { note: 'kept' })))
			await flush()
			expect(textOf('own')).toBe('ok kept')
			server.way.offline = false
			await act(() => own.queries.flush())
			expect(textOf('own')).toBe('ok undefined')
			unmount()
		}
		own.queries.close()
	})

	it('and the package\'s own say only what every queries has', () => {
		function Plain(): ReactNode {
			expectTypeOf(useApp().queries).toEqualTypeOf<Queries>()
			expectTypeOf(useWrites()).toEqualTypeOf<readonly Write[]>()
			const patch = useCall(ItemService.method.patch)
			// @ts-expect-error a word of no queries here
			void (() => patch.call({ ref }, { note: 'why' }))

			return null
		}
		render(<Provider app={app}><Plain /></Provider>)
	})
})
