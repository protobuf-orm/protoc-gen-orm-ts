/**
 * React over a store and its queries, which is deliberately this small.
 *
 * What is worth having once is below this: normalizing, ordering two answers
 * about one row, keeping an answer current. A view framework is taste, and a
 * store that required one would be a store for half the apps there are.
 *
 * So this is a binding and not a layer: the `useSyncExternalStore` over
 * [Queries.subscribe] under these hooks is twenty lines, and the same file for
 * Vue or Svelte is the same length. An app that wants neither leaves this entry
 * unimported and gives up nothing the store does.
 *
 * `react` is an **optional** peer dependency. Importing this entry is what
 * makes it required, and nothing else in the package reaches for it.
 *
 * # For a framework whose queries say more
 *
 * One that has a `Queries` of its own, extending this package's, offers these
 * same hooks typed for it; see [hooksOf].
 *
 * @module
 */

import {
	createContext,
	createElement,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
	type ReactNode,
} from 'react'

import type { DescMessage, DescMethodUnary, Message, MessageInitShape, MessageShape } from '@bufbuild/protobuf'

import type { CallOpts, Entry, Queries, QueryOpts, SubscribeOpts, Write } from '../query/index.js'
import type { KeyValue, Store } from '../store/index.js'

/** AnyQueries is these queries whatever a write of them remembers and may say. */
type AnyQueries = Queries<any, any>

/** App is what a page reads through. `Q` is its queries and `S` its store, where they are classes of its own. */
export interface App<Q extends AnyQueries = Queries, S extends Store = Store> {
	readonly store: S
	readonly queries: Q
}

/** One context, whoever's types the hooks have, so that any of them reads what any [Provider] gave. */
const Ctx = createContext<App<AnyQueries> | undefined>(undefined)

/** Provider puts one app's store and queries in reach of the tree under it. */
export function Provider(props: { app: App<AnyQueries>; children?: ReactNode }): ReactNode {
	return createElement(Ctx.Provider, { value: props.app }, props.children)
}

/** useApp is the store and queries this tree was given. */
export function useApp(): App {
	const v = useContext(Ctx)
	if (v === undefined) {
		throw new Error('react: no <Provider app={...}> above this component')
	}

	return v
}

/**
 * useQuery reads one RPC and re-renders when what it answered with changes.
 *
 *   const { data } = useQuery(CatalogService.method.list, { shelf })
 *
 * The dependency is not declared anywhere: calling this **is** the declaration.
 * The rows the answer carried are what this component is drawing, so a change
 * to any of them -- from this query, from another one showing the same row,
 * from a stream, from a write -- re-renders it, and every other place that row
 * appears at the same time.
 *
 * Two components asking the same thing share one call, one entry and one
 * stream; the last one to unmount is what closes them.
 *
 * `{ every: 5000 }` reads it again that long after each answer while this
 * component is there; see [SubscribeOpts.every] for when that is wanted.
 */
export function useQuery<I extends DescMessage, O extends DescMessage>(
	method: DescMethodUnary<I, O>,
	input: MessageInitShape<I>,
	opts?: QueryOpts & SubscribeOpts,
): Entry<MessageShape<O>> {
	const { queries } = useApp()

	// The entry is created on the first read and is the same object until it
	// changes, which is what `useSyncExternalStore` requires of a snapshot: one
	// that is rebuilt every call renders forever.
	const entry = queries.get(method, input, opts)
	const every = opts?.every

	const [subscribe, snapshot] = useMemo(
		() => [(cb: () => void) => queries.subscribe(entry.key, cb, every === undefined ? {} : { every }), () => queries.get(method, input, opts)],
		// The key is the method and the request, so this is "the same question"
		// rather than "the same object" -- a request rebuilt on every render is
		// still one query.
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[queries, entry.key, every],
	)

	return useSyncExternalStore(subscribe, snapshot, snapshot)
}

/** Call is a write, and where it has got to. `P` is what may be said of it beside its request. */
export interface Call<I extends DescMessage, O extends DescMessage, P = CallOpts> {
	/**
	 * Make the write.
	 *
	 * Answers with what the server answered, and **throws what it threw** --
	 * so an ordinary `try`/`catch` around an await works, and a caller who
	 * would rather render the failure reads `error` instead. A caller who does
	 * neither leaves a rejected promise, which is a caller ignoring a failed
	 * write.
	 */
	readonly call: (input: MessageInitShape<I>, opts?: P) => Promise<MessageShape<O>>

	readonly state: 'idle' | 'pending' | 'ok' | 'error'
	readonly data: MessageShape<O> | undefined
	readonly error: unknown
}

/**
 * useCall is a write that puts what it answered with where everything reading
 * will see it.
 *
 *   const add = useCall(ItemService.method.add)
 *   await add.call({ id, name, shelf })
 *
 * There is no invalidation to declare and no list to update. The row the write
 * answered with goes into the store, so every place already showing it is
 * right at once; the lists it may now belong to are read again. See
 * [Queries.call] for why the second one is a round trip and not a local
 * insertion.
 *
 * Unlike [useQuery] this is **not** shared: two components calling the same
 * write are two writes, which is what a person clicking two buttons means.
 * What they share is where the answers land.
 */
export function useCall<I extends DescMessage, O extends DescMessage>(method: DescMethodUnary<I, O>): Call<I, O> {
	const { queries } = useApp()

	const [at, setAt] = useState<{
		state: 'idle' | 'pending' | 'ok' | 'error'
		data: MessageShape<O> | undefined
		error: unknown
	}>({ state: 'idle', data: undefined, error: undefined })

	// Which write is the current one, so that two in flight settle in the order
	// they were made rather than the order they answered -- and so that a
	// component gone from the screen is not told about either.
	const gen = useRef(0)
	const live = useRef(true)
	useEffect(() => {
		live.current = true

		return () => {
			live.current = false
		}
	}, [])

	const call = useCallback(
		async (input: MessageInitShape<I>, opts?: CallOpts): Promise<MessageShape<O>> => {
			const n = ++gen.current
			setAt({ state: 'pending', data: undefined, error: undefined })

			try {
				const data = await queries.call(method, input, opts)
				if (live.current && n === gen.current) setAt({ state: 'ok', data, error: undefined })

				return data
			} catch (error) {
				if (live.current && n === gen.current) setAt({ state: 'error', data: undefined, error })

				throw error
			}
		},
		[queries, method],
	)

	return { call, state: at.state, data: at.data, error: at.error }
}

/**
 * useRow reads one row straight from the store, by its key or the text of it.
 *
 * For a neighbour: a listed item names its shelf and does not carry it, so a
 * component showing the shelf's name asks for it here. It answers with what is
 * held now and re-renders when that changes -- and if nothing has it, with
 * undefined, which is the caller's cue to ask the server for it.
 */
export function useRow<T extends Message>(typeName: string, id: KeyValue | undefined): T | undefined {
	const { store } = useApp()

	const [subscribe, snapshot] = useMemo(() => {
		if (id === undefined) return [() => () => {}, () => undefined] as const

		const key = store.rowKey(typeName, id)

		return [
			(cb: () => void) => store.subscribe([key], cb),
			() => store.row(typeName, id),
		] as const
	}, [store, typeName, id === undefined ? undefined : store.rowKey(typeName, id)])

	const row = useSyncExternalStore(subscribe, snapshot, snapshot)

	return useMemo(() => (row === undefined ? undefined : store.message<T>(typeName, row)), [store, typeName, row])
}

/**
 * useWrites is every write [Queries.send] is holding, and re-renders when one
 * is kept, sent or refused.
 *
 *   const waiting = useWrites().filter((w) => w.state === 'waiting')
 *
 * What a page draws from it is its own: a count in a corner, or a list with a
 * way to let a refused one go -- `useApp().queries.dismiss(w.id)`.
 */
export function useWrites(): readonly Write[] {
	const { queries } = useApp()

	const [subscribe, snapshot] = useMemo(
		() => [(cb: () => void) => queries.subscribeWrites(cb), () => queries.writes()] as const,
		[queries],
	)

	return useSyncExternalStore(subscribe, snapshot, snapshot)
}

/** CallOptsOf is what the `call` of these queries may be told, theirs or a subclass's. */
export type CallOptsOf<Q extends AnyQueries> = NonNullable<Parameters<Q['call']>[2]>

/** WriteOf is a kept write as these queries answer with one. */
export type WriteOf<Q extends AnyQueries> = ReturnType<Q['writes']>[number]

/** Hooks is this module's hooks, for an app whose queries or store are a class of its own. */
export interface Hooks<A extends App<AnyQueries>> {
	/** Puts the app's store and queries in reach of the tree under it. */
	Provider(props: { app: A; children?: ReactNode }): ReactNode
	/** The app this tree was given. */
	useApp(): A
	/** Reads one RPC, and draws again when what it answered with changes. */
	useQuery: typeof useQuery
	/** A write that puts what it answered with where everything reading will see it. */
	useCall<I extends DescMessage, O extends DescMessage>(method: DescMethodUnary<I, O>): Call<I, O, CallOptsOf<A['queries']>>
	/** One row straight from the store, by its key or the text of it. */
	useRow: typeof useRow
	/** Every write that is kept, waiting or refused. */
	useWrites(): readonly WriteOf<A['queries']>[]
}

/**
 * hooksOf is the hooks above, typed for one app:
 *
 *   export interface App extends Base<MyQueries, MyStore> {}
 *   export const { Provider, useApp, useCall, useQuery, useRow, useWrites } = hooksOf<App>()
 *
 * What a caller may say of a write and what a kept one shows are read off the
 * class, so a subclass that overrides `call` or `writes` is typed by what it
 * says there. That is also how it leaves out an option of [CallOpts] it does not
 * offer.
 *
 * An editor shows no comment on a name taken out of an object as above. One that
 * is to have its own is exported by itself: `export const useCall = hooks.useCall`.
 *
 * They are the same functions over the same context, and only their types
 * differ: a component of the framework's and one written against this module
 * read one app under one [Provider], whichever of the two it is. That the app
 * under it is an `A` is what the caller says here, as nothing can check it.
 */
export function hooksOf<A extends App<AnyQueries>>(): Hooks<A> {
	return { Provider, useApp, useQuery, useCall, useRow, useWrites } as unknown as Hooks<A>
}
