/**
 * Reads that keep themselves up to date.
 *
 * # What this is for
 *
 * A screen calls an RPC to show something. Because the call goes through here,
 * this knows **which rows were drawn** -- so when one of them changes, whatever
 * drew it is told, and every place it appears changes at once. Nothing is
 * declared: the dependency is what rendering asked for.
 *
 * That is the whole of it, and everything else follows:
 *
 *   - two components asking the same thing share one call and one entry;
 *   - a row written by any answer -- another query, a stream, a write -- shows
 *     up wherever it is on screen, because they are all reading one copy;
 *   - and what a stream is *for* becomes clear. Without it "stale" is a guess
 *     with a timer on it. With it the server says which row changed and what it
 *     is now, so a row on screen and watched is not stale, and cache
 *     invalidation shrinks to the rows on screen that nobody is watching.
 *
 * # What it does not do
 *
 * Decide anything about the wire. A query is a method descriptor and a request;
 * what carries it is the `Transport` handed in, and what is at the other end of
 * that is not known here.
 *
 * # And the writes that wait
 *
 * A write made with no connection is kept rather than failed -- see
 * [Queries.send] -- and sent in the order it was made once there is somebody
 * to send it to. It is drawn as what it is, a write waiting, and **not** as the
 * row it will make: guessing the row is the optimistic update this layer does
 * not have, and the reason is the same one. The answer is the row.
 *
 * # What an app plugs in
 *
 * What a call says of its caller and a kept write remembers ([CallContext]),
 * what pushes changes ([LiveSource]), what an error means ([Faults]), where the
 * writes that wait are ([WriteQueue]), and which may not ([Keepable]). Every one
 * may be left out; see [QueriesOpts].
 *
 * @module
 */

import {
	create,
	fromBinary,
	isFieldSet,
	toBinary,
	type DescMessage,
	type DescMethod,
	type DescMethodUnary,
	type DescService,
	type Message,
	type MessageInitShape,
	type MessageShape,
} from '@bufbuild/protobuf'
import { Code, ConnectError, createClient, type CallOptions, type Transport } from '@connectrpc/connect'

import type { Entities, EntityDesc } from '../desc.js'
import { fieldOf, isBytes, read } from '../field.js'
import { key, keyOf as keyOfRow, type KeyValue } from '../key.js'
import { keyIn, picks, refOf } from '../ref.js'
import { versioned, type Selected } from '../select.js'
import type { Queued } from '../store/disk.js'
import type { Key, Store } from '../store/store.js'
import type { CallContext } from './context.js'
import { comesBack, errorOf, fateOf, refusalOf, retryAfter, unjudged, type Faults } from './faults.js'
import type { LiveSource, LiveStream, RowChange, Signal } from './live.js'
import { exclusive, mint, nameOf, queueOf, type Keepable, type WriteQueue } from './queue.js'
import { itemsOf, keyOf, made, messageOf, put } from './shape.js'

/** MAX_WAIT is the longest a timer takes; one asked for more fires at once. */
const MAX_WAIT = 2 ** 31 - 1

/**
 * How long a query that lost its stream waits before it asks again: `LEAST`
 * the first time, twice that each time after, and never more than `MOST`.
 *
 * A page takes a random part of the upper half of it: a deploy ends every stream
 * of every page at once, and they would otherwise all come back at once, and
 * again after each wait.
 */
const LEAST = 250
const MOST = 8_000

/**
 * STEADY is how long a stream stays open before it counts as one that worked,
 * whether or not it had anything to say; see [Queries.watch].
 */
const STEADY = 5_000

// Declared rather than putting `DOM` in `lib`: these are in a page, a
// worker and Node, and they are all this module needs from outside the
// language. See `store/digest.ts` for the same reasoning.
declare function setTimeout(f: () => void, ms: number): unknown
declare function clearTimeout(id: unknown): void
type Aborter = { readonly signal: Signal; abort(): void }
declare const AbortController: { new (): Aborter }

// `onLine` is a page's and a worker's; Node has none, and is never offline.
declare const navigator: { readonly onLine?: boolean } | undefined
// A page has a `document` and says there whether anybody can see it. A worker
// and Node have none, and are never hidden.
declare const document:
	| (Record<'addEventListener' | 'removeEventListener', (type: 'visibilitychange', cb: () => void) => void> & {
			readonly visibilityState: string
	  })
	| undefined
type Page = Record<'addEventListener' | 'removeEventListener', (type: 'online', cb: () => void) => void>

/** State is where a query has got to. */
export type State = 'pending' | 'ok' | 'error'

/** Entry is one query: the same object for as long as anybody is asking. */
export interface Entry<O extends Message = Message> {
	readonly key: string
	readonly state: State

	/**
	 * The answer, with every row in it read from the store rather than from
	 * what arrived -- which is what makes one row shown in six places six
	 * views of one thing.
	 */
	readonly data: O | undefined

	readonly error: unknown

	/**
	 * Whether other people's writes are reaching this answer now.
	 *
	 *   - `true`: its stream is open and has answered.
	 *   - `false`: it is meant to be, and is not. The stream ended, and is being
	 *     opened again or was refused; `data` is as of when it was last read.
	 *   - `undefined`: nothing is wrong and nothing is watched. A query the
	 *     [LiveSource] has no stream for, `{ watch: false }`, a deployment that
	 *     publishes no changes -- or a stream that has not answered yet.
	 *
	 * So what a page draws a warning for is `live === false`, not `!live`.
	 */
	readonly live?: boolean | undefined

	/** How many times this answer has changed, for whoever caches on it. */
	readonly rev: number
}

interface Live<O extends Message = Message> {
	key: string
	method: DescMethod
	input: Message
	entry: Entry<O>

	/** What this query was asked with, kept so a re-read is the same query. */
	opts: QueryOpts

	/** The rows this answer named, in the order they were found. */
	refs: { typeName: string; id: string }[]

	/** What arrived, kept as the shape to rebuild from the store. */
	res: Message | undefined

	/** Who is drawing it, and how often each asked for it to be read; see [Queries.pace]. */
	listeners: Map<() => void, number>
	off: (() => void) | undefined
	/** Nobody is drawing this; see [Queries.rest]. */
	idle: boolean

	/** How long the next wait to open its stream again is; see [LEAST]. */
	wait: number

	/** Calls off what will ask again -- a timer, or the browser's `online` -- while something will. */
	waiting: (() => void) | undefined

	/**
	 * Asks again when any other call is answered, rather than after a time: it
	 * was refused for its credential, or the browser is offline. See
	 * [Queries.answered].
	 */
	parked: boolean

	/** The timer of a stream that is open and not yet [STEADY]. */
	settling: unknown

	/** What has been tried once since a stream was last [STEADY]; see [Queries.lost]. */
	tried: { credential: boolean; atOnce: boolean }

	/** Its stream was refused in a way asking again does not change; see [Fate]. */
	over: 'refused' | 'absent' | undefined

	/** Which read is the current one; see [Queries.run]. */
	gen: number

	/** When the last read was over, and undefined while one is on its way. */
	read: number | undefined

	/** Calls off the next read by [SubscribeOpts.every], while one is planned. */
	pacing: (() => void) | undefined

	stop: Aborter | undefined
	cache: { rev: number; data: Message | undefined } | undefined
}

/** CallOpts is what a write may be told beyond its request, and beside what a [CallContext] takes. */
export interface CallOpts {
	/**
	 * Re-read the lists whose membership this write may have changed.
	 *
	 * On by default. Off for a caller making a run of writes who reads once
	 * when they are done -- and who then owns that read, since nothing else
	 * will make it.
	 */
	readonly revalidate?: boolean

	/**
	 * Make the call over this transport and not the queries' own.
	 *
	 * The answer lands in the store and the lists are read again as after any
	 * write, over the queries' own; and the writes kept for later still go where
	 * they always did.
	 */
	readonly transport?: Transport
}

/**
 * Write is one write [Queries.send] is holding: waiting to be sent, or refused
 * when it was.
 */
export interface Write<M = unknown> {
	/** What it is called here, from when it was made until it is let go. */
	readonly id: string

	/** `<service>/<method>`, which is what it was made with. */
	readonly name: string

	/**
	 * The method, and undefined when this page knows no service by that name --
	 * a write kept by a deploy that had one. It waits rather than being dropped;
	 * see [QueriesOpts.services].
	 */
	readonly method: DescMethod | undefined

	/** The request, read back, and undefined wherever `method` is. */
	readonly input: Message | undefined

	readonly at: Date

	/** What it remembers of its caller; see [CallContext.meta]. */
	readonly meta?: M | undefined

	readonly state: 'waiting' | 'refused'

	/**
	 * What the server refused it with: the `ConnectError` a call would have
	 * thrown, details and all, so whatever reads one reads this the same way.
	 */
	readonly error: ConnectError | undefined
}

/**
 * QueriesOpts is what the query layer may be told beyond its store.
 *
 * With none of it, calls carry no headers of this layer's, nothing is watched,
 * errors are read by gRPC's codes, and any write may wait, beside the store's
 * rows.
 */
export interface QueriesOpts<M = unknown, O = unknown> {
	readonly context?: CallContext<M, O>
	readonly live?: LiveSource

	/** Those left out are the ones in `faults.ts`. */
	readonly faults?: Partial<Faults>

	/** Where writes wait, in place of the store's own queue. */
	readonly queue?: WriteQueue<M>

	readonly keepable?: Keepable

	/**
	 * Services beside the entities', for a write [Queries.send] kept to one of
	 * them.
	 *
	 * Every entity's service is known already, an app's own RPCs on it
	 * included. A write to some other service is kept by name, and reading it
	 * back after a reload needs the descriptor -- which a page that has not sent
	 * through that service yet has only if it was told here.
	 */
	readonly services?: readonly DescService[]
}

/** Opts is what a query may be told beyond its request. */
export interface QueryOpts {
	/**
	 * Keep a stream open for as long as anybody is asking this, so the rows it
	 * answered with stay current without anybody polling.
	 *
	 * On by default where the [LiveSource] has one for it, because the
	 * alternative is a screen that is quietly wrong and a timer somebody has to
	 * tune. `true` insists where it would have judged that the server gives
	 * none, and `false` opens none. Whether it is live now is [Entry.live].
	 */
	readonly watch?: boolean
}

/** SubscribeOpts is what one who draws a query may ask of it for as long as they do. */
export interface SubscribeOpts {
	/**
	 * Read the query again this many milliseconds after its last answer, or
	 * failure, for as long as this subscriber is there.
	 *
	 * For what a stream does not reach, such as a row somebody else added to a
	 * list whose stream is about the rows it began with. This is polling, and
	 * what it shows is as old as the interval.
	 *
	 * The shortest interval of those drawing a query is the one it is read at.
	 * Nothing is read while the page is hidden, and once when it is shown again.
	 * A read that fails leaves the answer as it was, says `error`, and is
	 * followed by the next, which waits longer where the refusal says how long
	 * -- a page shown again before that is over included.
	 * Left out, or not above zero, is none.
	 */
	readonly every?: number
}

/**
 * Queries is every read a page has asked for, and what each of them named.
 *
 * `M` is what a kept write remembers and `O` what a caller may say of one; both
 * are the [CallContext]'s.
 */
export class Queries<M = unknown, O = unknown> {
	private readonly store: Store<M>
	private readonly context: CallContext<M, O>
	private readonly faults: Faults
	private readonly source: LiveSource | undefined
	private readonly queue: WriteQueue<M>
	private readonly keepable: Keepable | undefined
	private closed = false
	private readonly transport: Transport
	private readonly live = new Map<string, Live>()
	private readonly clients = new Map<DescService, Record<string, unknown>>()

	/** Which entities each method answers with; see [Queries.answersOf]. */
	private readonly answers = new Map<DescMethod, Touched>()

	/** Which message types are entities, by full name: the store's, since that is where their rows go. */
	private readonly entities: Entities

	/** The entity each service of the contract is about, by the service's full name; see [Queries.verb]. */
	private readonly owners = new Map<string, EntityDesc>()

	/** Every service a kept write may name, by full name; see [Queries.methodOf]. */
	private readonly services = new Map<string, DescService>()

	/** The drain that is running, and the one waiting to; see [Queries.flush]. */
	private flushing: Promise<void> = Promise.resolve()
	private next: Promise<void> | undefined

	/** The timer of the wait a server asked for, while there is one; see [Queries.later]. */
	private held: unknown

	/** What [Queries.writes] last answered, and what it was answered from. */
	private seen: { of: readonly Queued<M>[]; v: readonly Write<M>[] } | undefined

	constructor(store: Store<M>, transport: Transport, opts: QueriesOpts<M, O> = {}) {
		this.store = store
		this.context = opts.context ?? { meta: () => undefined, headers: () => ({}) }
		this.source = opts.live
		this.faults = { retryAfter, unjudged, fate: fateOf, ...opts.faults }
		this.queue = opts.queue ?? queueOf(store)
		this.keepable = opts.keepable
		this.transport = transport
		this.entities = store.entities

		for (const v of this.entities.values()) {
			if (v.service === undefined) continue

			this.owners.set(v.service.typeName, v)
			this.services.set(v.service.typeName, v.service)
		}
		for (const v of opts.services ?? []) this.services.set(v.typeName, v)
	}

	/** Stops every read and stream, without discarding what waits in the queue. */
	close(): void {
		this.closed = true
		clearTimeout(this.held)
		this.held = undefined
		for (const v of this.live.values()) {
			v.gen++
			v.stop?.abort()
			this.still(v)
			v.off?.()
			v.listeners.clear()
			this.pace(v)
		}
		this.live.clear()
	}

	/**
	 * raw is the transport these queries are asked over, for a caller that
	 * wants the answer and **not** the bookkeeping.
	 *
	 * Everything else here puts what it read into the store, which is the
	 * point: a page asks a question and every screen holding one of those rows
	 * is right afterwards. That is exactly wrong for a caller whose subject is
	 * the store -- something showing what the server says beside what this side
	 * believes would make the two agree by looking at them.
	 *
	 * So it hands over the transport rather than a method to call: what to do
	 * with it is `createClient`, and nothing here is in the way -- the headers of
	 * [CallContext] included. A call made through it is asked as whoever the
	 * transport carries, and is not bound to this store.
	 */
	get raw(): Transport {
		return this.transport
	}

	/**
	 * get answers with the entry for one query, starting it if nobody has.
	 *
	 * The same request twice is the same entry: `keyOf` is the method and the
	 * request, so two components showing the same thing make one call.
	 */
	get<I extends DescMessage, R extends DescMessage>(
		method: DescMethodUnary<I, R>,
		input: MessageInitShape<I>,
		opts: QueryOpts = {},
	): Entry<MessageShape<R>> {
		if (this.closed) throw new Error('query: these queries are closed')
		// Created before it is keyed, so that two callers who wrote the same
		// request differently -- one leaving a default out -- ask one question.
		const req = create(method.input, input) as Message
		const k = keyOf(method, req)

		let v = this.live.get(k)
		if (v === undefined) {
			v = {
				key: k,
				method: method as DescMethod,
				input: req,
				entry: { key: k, state: 'pending', data: undefined, error: undefined, rev: 0 },
				opts,
				refs: [],
				res: undefined,
				listeners: new Map(),
				off: undefined,
				idle: false,
				wait: LEAST,
				waiting: undefined,
				parked: false,
				settling: undefined,
				tried: { credential: false, atOnce: false },
				over: undefined,
				gen: 0,
				read: undefined,
				pacing: undefined,
				stop: undefined,
				cache: undefined,
			}
			this.live.set(k, v)

			// What this query answered last time the page was open, if the
			// store was given a mirror and has been hydrated. It is settled
			// **before** the read behind it starts, so a component that just
			// mounted draws its list on its first frame rather than a spinner
			// for something the tab had a second ago.
			this.restore(v)
			void this.run(v)
		}

		return v.entry as Entry<MessageShape<R>>
	}

	/**
	 * call makes a write and puts what it answered with into the store.
	 *
	 * This is the read path run backwards, and for the same reason. A write
	 * answers with the row it wrote, so absorbing it means **every place
	 * showing that row is right immediately** -- the form that submitted it,
	 * the list it is in, the header counting them -- without any of them being
	 * told, and without waiting for a stream to come back around.
	 *
	 * What the answer cannot say is that a set changed. A row that was just
	 * created belongs in lists whose answers were settled before it existed,
	 * and no amount of reading the response reveals which. So after a write the
	 * lists over the entities it touched are read again -- only the ones
	 * somebody is drawing, since a query at rest re-reads when it is drawn
	 * again anyway.
	 *
	 * Deciding that locally instead -- inserting the row into the list it looks
	 * like it belongs in -- would mean evaluating the server's filter and the
	 * server's order against a partial copy, and being confidently wrong about
	 * a page boundary. The re-read is a round trip and it is the true answer.
	 *
	 * A removal is the one write whose answer names no row -- `Erase` answers
	 * with whether this call erased, not with what it erased -- so the subject
	 * is read from the request: `Erase` names a row, by its key or by anything
	 * else that is unique, and the row it names is gone here at once. Where the
	 * store cannot tell which row that is, whatever draws one of that entity is
	 * read again; see [Queries.erased]. Anything else that removes -- an app's
	 * own `Deactivate` -- says so with `store.apply`.
	 *
	 * Refused `Canceled` once the caller is done, with [Store.forget] or
	 * [Queries.close], and then nothing is sent. A call that was on its way by
	 * then is refused as well, and may have been made.
	 *
	 * What `opts` says of the write goes on its own call. The reads this layer
	 * makes after it -- the lists read again -- say nothing of it: they are not
	 * the write.
	 */
	async call<I extends DescMessage, R extends DescMessage>(
		method: DescMethodUnary<I, R>,
		input: MessageInitShape<I>,
		opts?: CallOpts & O,
	): Promise<MessageShape<R>> {
		// Before anything is asked of the context, whose caller this no longer is.
		if (this.closed || this.store.writes.closed) throw new ConnectError('query: this operator is done', Code.Canceled)
		const meta = this.context.meta(opts)
		const req = create(method.input, input) as Message
		const res = (await this.invoke(method as DescMethod, req, this.context.headers({ kind: 'write', meta }), opts?.transport)) as Message

		if (this.closed || this.store.writes.closed) throw new ConnectError('query: this operator is done', Code.Canceled)
		const touched = this.landed(method as DescMethod, req, res)
		if (opts?.revalidate !== false) this.revalidate(touched)
		this.answered()
		this.resume()

		return res as MessageShape<R>
	}

	/**
	 * send is [Queries.call] for a write that may have to wait for a
	 * connection, and it answers once the write is **kept** -- not once it is
	 * made.
	 *
	 * The write goes to the queue first, on disk where the store has a mirror,
	 * so a page closed a moment later still has it, and is then tried. Answered,
	 * it lands the way a call's answer does. Not answered -- no network, or a
	 * server that is not there -- it waits, and the ones made after it wait
	 * behind it, so they are sent in the order they were made. Refused, it stays
	 * in [Queries.writes] with the error the call would have thrown, until
	 * somebody lets it go.
	 *
	 * # The same write, however many times it is sent
	 *
	 * An answer can be lost on the way back, and the write is then sent again.
	 * So what is worth queueing is a write that is the same write twice, and an
	 * `Add` that names its row is the case this knows: the identifier is minted
	 * here, the second `Add` is refused `AlreadyExists`, and the row is read by
	 * that identifier instead -- which is the answer the first one never got.
	 * An `AddMany` whose every item names its row is that many of them, read
	 * back a row at a time. An `Erase` is the same write by nature. A `Patch`
	 * that names the version it read is refused the second time, which is right
	 * about the row and wrong about the write; and an app's own RPC is the same
	 * write twice when its request carries an identifier the server knows it by.
	 *
	 * A key somebody chose, a word or a number, may be another row's. There the
	 * row has to say what the write said, as far as it can be told, or the
	 * refusal stands.
	 *
	 * So the server has to keep the identifier a request names. One that
	 * replaces it makes a second row of the second `Add`, and the answer this
	 * relies on never comes.
	 *
	 * # When it is sent
	 *
	 * Now, and then whenever anything answers: a read that came back is a
	 * connection that came back. A page that would like to try sooner -- on the
	 * browser's `online`, say -- calls [Queries.flush].
	 *
	 * # What it says of its caller
	 *
	 * What it said when it was made, on every attempt, by this page or a later
	 * one: [CallContext.meta] is kept with it. The transport carries whoever it
	 * carries **when the write is sent**, so an app whose credential can change
	 * under a page says in a header whose write it is, and its server refuses it
	 * `Unauthenticated` under anybody else's -- which is about the credential
	 * and not about the write, so it waits. A write is let go when its caller is
	 * done, with [Store.forget], after which nothing is kept and nothing sent.
	 *
	 * # What it will not keep
	 *
	 * What [Keepable] throws for, before anything is kept.
	 */
	async send<I extends DescMessage, R extends DescMessage>(
		method: DescMethodUnary<I, R>,
		input: MessageInitShape<I>,
		opts?: O,
	): Promise<Write<M>> {
		if (this.closed || this.store.writes.closed) throw new Error('query: this operator is done')
		const meta = this.context.meta(opts)
		const req = create(method.input, input)
		this.keepable?.(method as DescMethod, req)
		this.services.set(method.parent.typeName, method.parent)

		const v: Queued<M> = {
			id: mint(),
			method: nameOf(method as DescMethod),
			input: toBinary(method.input, req),
			at: Date.now(),
			...(meta === undefined ? {} : { meta }),
		}
		await this.queue.writes.add(v)

		void this.flush().catch(() => {})

		return this.writeOf(v)
	}

	/**
	 * writes is every write [Queries.send] is holding, in the order they were
	 * made, **now** -- the same array until one is kept, sent or refused.
	 */
	writes(): readonly Write<M>[] {
		const of = this.queue.writes.all()
		if (this.seen?.of === of) return this.seen.v

		const v = of.filter((w) => this.owns(w)).map((w) => this.writeOf(w))
		this.seen = { of, v }

		return v
	}

	/** subscribeWrites tells `cb` when [Queries.writes] would answer differently. */
	subscribeWrites(cb: () => void): () => void {
		return this.queue.subscribe(cb)
	}

	/**
	 * flush sends what is waiting, in order, and answers when it has sent what
	 * it can.
	 *
	 * One at a time per store, across every page of the origin where the
	 * platform has Web Locks: two tabs open on one store both hold its queue,
	 * and a write is an effect, so only one of them may be sending it. The one
	 * that holds the lock reads the queue from the mirror before it starts, so
	 * what another tab sent is not sent again and what another tab kept is
	 * sent.
	 *
	 * Nothing is sent while a wait the server asked for is on: the queue is sent
	 * when it is over, whoever asks in between. The wait is kept with the queue,
	 * so it holds for every page on the store, whichever of them was told, and
	 * one that asked meanwhile sends the queue when that page has closed.
	 *
	 * Rejects only when the mirror does. What the server says lands in
	 * [Queries.writes], not here.
	 */
	flush(): Promise<void> {
		if (this.next !== undefined) return this.next

		const next = this.flushing.then(() => {
			this.next = undefined

			return exclusive(this.queue.lock, () => this.drain())
		})
		this.next = next
		this.flushing = next.catch(() => {})

		return next
	}

	/**
	 * dismiss lets a write go: a refused one somebody has read, or a waiting
	 * one taken back before it was sent.
	 *
	 * Under the same lock as sending, so a write is either sent or let go and
	 * never both. And read back first, as for sending: another page may have
	 * been told to wait since, and the write may be the one that says so; see
	 * [Writes.drop].
	 */
	dismiss(id: string): Promise<void> {
		return exclusive(this.queue.lock, async () => {
			await this.queue.writes.reload()
			await this.queue.writes.drop(id)
		})
	}

	/**
	 * subscribe tells `cb` when this query's answer changes -- because it
	 * arrived, or because one of the rows it named did.
	 *
	 * What is in `opts` is this subscriber's and ends with it, unlike the
	 * [QueryOpts] of [Queries.get], which are of whoever asked first.
	 */
	subscribe(key: string, cb: () => void, opts: SubscribeOpts = {}): () => void {
		const v = this.live.get(key)
		if (v === undefined) return () => {}

		const first = v.listeners.size === 0
		v.listeners.set(cb, opts.every !== undefined && opts.every > 0 ? opts.every : Infinity)
		if (first) this.wake(v)
		this.pace(v)

		return () => {
			v.listeners.delete(cb)
			if (v.listeners.size === 0) this.rest(v)
			this.pace(v)
		}
	}

	/**
	 * forget drops a query's answer so the next ask goes to the server.
	 *
	 * Rarely what is wanted. A row on screen and watched is not stale -- the
	 * server says when it changes -- so this is for the ones nothing is
	 * watching, and for "I have a reason to believe the world moved".
	 *
	 * It asks for the stream again too, where the server refused one: a page
	 * that signed in again, or was granted something, and makes no other call
	 * says so with this.
	 */
	forget(method?: DescMethod, input?: Message): void {
		for (const w of [...this.live.values()]) {
			if (method !== undefined && w.method !== method) continue
			if (input !== undefined && method !== undefined && w.key !== keyOf(method, input)) continue

			w.cache = undefined
			if (w.over === 'refused') w.over = undefined
			this.store.setBlob(w.key, undefined)
			void this.run(w)
		}
	}

	/**
	 * run makes the call and writes what comes back.
	 *
	 * Numbered, because a query is read again for reasons that overlap -- a
	 * write landed, a stream reopened, a rested page came back -- and two reads
	 * in flight answer in whatever order the network chose. The rows are safe
	 * either way, since the store orders them by version; the **membership** is
	 * not, so the older read stands down rather than settling an answer that
	 * has already been superseded.
	 *
	 * `again` is a read this layer makes by itself, to open a stream again or
	 * because an interval was over. It is a query's own business and no evidence
	 * for the others; see [Queries.answered].
	 */
	private async run(v: Live, again = false): Promise<void> {
		const gen = ++v.gen

		// This read is the asking it was parked for.
		if (v.parked) this.still(v)

		// The next is planned once this one is over.
		v.read = undefined
		this.pace(v)

		const named = this.named(v)
		const was = named?.key === undefined ? undefined : this.store.row(named.typeName, named.key)

		let answered = false
		let wait = 0
		try {
			const res = (await this.invoke(v.method, v.input)) as Message
			answered = true

			// Asked before the caller was done, and answered after: put away now,
			// what they saw would be back in the store and in its mirror.
			if (this.store.writes.closed) throw new ConnectError('query: this caller is done', Code.Canceled)

			if (!again) this.answered(v)
			this.resume()
			if (gen !== v.gen) return

			// Into the store first, so the rows exist before anything reads
			// them, and the entry names them afterwards.
			v.refs = this.absorb(v.method.output, res, this.asked(v.method, v.input))
			v.res = res

			this.settle(v, 'ok', undefined)
			this.watch(v)
		} catch (err) {
			if (gen !== v.gen) return
			wait = this.faults.retryAfter(err) ?? 0

			// There is no such row, which is an answer about the row and not a
			// failure to get one: what an earlier read drew is let go.
			const none = named !== undefined && ConnectError.from(err).code === Code.NotFound
			if (none) {
				v.res = undefined
				this.store.setBlob(v.key, undefined)
			}

			// Only a read nothing is open behind, and only the server's failure:
			// a stream that is still open says when it ends, and an answer this
			// side could not take is the same answer next time.
			const mine = !answered && v.stop === undefined && this.watched(v) !== undefined

			// The answer of a query that was live stays on screen through a
			// server that is restarting, and says it is not live. Replacing it
			// with an error for each read a deploy refuses would blank a page
			// every time one goes out.
			if (!(mine && v.entry.live === false && comesBack(this.faults.fate(err)))) this.settle(v, 'error', err)
			if (mine) this.lost(v, err, true)

			// Asked for by its key, the row goes from every answer, unless
			// something has written it since this was asked. Under another
			// name it may be there still, renamed.
			if (none && was !== undefined && this.store.row(named.typeName, named.key!) === was) {
				this.store.apply(named.typeName, [{ key: named.key! }])
			}
		} finally {
			if (gen === v.gen) {
				v.read = Date.now() + wait
				this.pace(v)
			}
		}
	}

	/**
	 * pace plans the next read of a query somebody asked to have read every so
	 * often, in place of the one planned before; see [SubscribeOpts.every].
	 *
	 * Called whenever what it goes by has moved: a read began or was over, or
	 * who is drawing it changed. While a read is on its way there is nothing to
	 * plan, so a server slower than the interval is asked one read at a time.
	 *
	 * A page shown again is read at once, unless the last read was refused with
	 * a wait that is not over: then the next is where it would have been had the
	 * page stayed.
	 */
	private pace(v: Live): void {
		v.pacing?.()
		v.pacing = undefined

		const every = Math.min(...v.listeners.values())
		const read = v.read
		if (read === undefined || every === Infinity) return

		const again = () => {
			if (!this.store.writes.closed) void this.run(v, true)
		}
		const page = typeof document === 'undefined' ? undefined : document
		const hidden = page?.visibilityState === 'hidden'
		const id = hidden ? undefined : setTimeout(again, Math.min(Math.max(read + every - Date.now(), 0), MAX_WAIT))
		const turned = () => (hidden && Date.now() >= read ? again() : this.pace(v))

		page?.addEventListener('visibilitychange', turned)
		v.pacing = () => {
			clearTimeout(id)
			page?.removeEventListener('visibilitychange', turned)
		}
	}

	/**
	 * landed is the answer to a write put where everything reading will see
	 * it, and answers with what is to be read again for it.
	 *
	 * A removal is the one write whose answer names no row -- see
	 * [Queries.call] -- so its subject is read from the request.
	 */
	private landed(method: DescMethod, req: Message, res: Message): Touched {
		const touched: Touched = { sets: new Set(), rows: new Set() }
		for (const r of this.absorb(method.output, res, this.asked(method, req))) touched.sets.add(r.typeName)

		const gone = this.erased(method, req, res)
		if (gone !== undefined) {
			if (gone.key !== undefined) this.store.apply(gone.typeName, [{ key: gone.key }])
			else touched.rows.add(gone.typeName)
			touched.sets.add(gone.typeName)
		}

		return touched
	}

	/**
	 * drain sends every write that is waiting, in order, and stops at the first
	 * the server did not judge -- not answered, or refused for the credential
	 * it carried or for how many calls there were, rather than for what it
	 * asked. The rest would not be judged
	 * either, and would arrive out of order if they were.
	 *
	 * A refused write does not stop it. The server judged that one, and the
	 * next is judged on its own; one that needed the refused one to have
	 * happened is refused for that, which is what it should say.
	 *
	 * The lists are read again **once**, when it stops, over every entity the
	 * writes touched: a replay of two hundred writes made in a basement is one
	 * re-read of each list on screen, not two hundred.
	 */
	private async drain(): Promise<void> {
		const q = this.queue.writes

		// The caller is done, and whatever another page left on the mirror
		// since is theirs to send, not this page's -- which no longer knows
		// who it would be sending as.
		if (this.closed || q.closed) return

		// The server said when to ask again, and [Queries.later] does.
		if (this.held !== undefined) return

		// Another page on this store may have sent some of these, or kept more.
		await q.reload()

		// Or been told to wait, which holds for this one too. It asks again
		// then as well, since the page that was told may be gone by that time.
		const wait = q.wait()
		if (wait > 0) {
			this.later(wait)
			return
		}

		const touched: Touched = { sets: new Set(), rows: new Set() }
		let sent = false
		try {
			for (const w of q.all()) {
				if (w.refused !== undefined) continue

				// Let go since the loop began: dismissed, or the caller is
				// done -- and sending what a caller who has gone wrote, under
				// whatever credential the transport carries now, is the one
				// thing this must not do.
				if (this.closed) return
				if (!q.has(w.id)) continue

				// Left waiting rather than dropped: a later deploy, or a page
				// told about the service, can still send it.
				const method = this.methodOf(w.method)
				if (method === undefined) continue

				let req: Message
				try {
					req = fromBinary(method.input, w.input) as Message
				} catch (err) {
					await q.refuse(w.id, {
						code: Code.DataLoss,
						message: `the request no longer reads as a ${method.input.typeName}: ${String(err)}`,
						details: [],
					})
					continue
				}

				let headers: Record<string, string>
				try {
					headers = this.context.headers({ kind: 'write', meta: w.meta, at: w.at })
				} catch (err) {
					if (!(err instanceof ConnectError)) throw err

					await q.refuse(w.id, refusalOf(err))
					continue
				}

				const got = await this.attempt(method, req, headers, w)
				if (got === undefined) return
				if (got instanceof ConnectError) {
					await q.refuse(w.id, refusalOf(got))
					continue
				}

				sent = true

				// Let go before it lands, so that a page closed in between
				// sends it again -- which an `Add` with its own identifier
				// survives -- rather than keeping a write that happened.
				await q.drop(w.id)
				// An answer for A must never populate B's cache, including an Add retry's Get.
				if (!this.closed && !this.store.writes.closed && this.owns(w)) {
					const { sets, rows } = this.landed(method, req, got)
					for (const t of sets) touched.sets.add(t)
					for (const t of rows) touched.rows.add(t)
				}
			}
		} finally {
			this.revalidate(touched)
			if (sent) this.answered()
		}
	}

	/**
	 * attempt sends one write, and answers with the answer, with the refusal,
	 * or with nothing when nobody judged it.
	 *
	 * [Queries.already] says other headers than the write does: what it sends is
	 * a `Get`, which the caller did not make; see [Calling].
	 */
	private async attempt(
		method: DescMethod,
		req: Message,
		headers: Record<string, string>,
		w: Queued<M>,
	): Promise<Message | ConnectError | undefined> {
		try {
			return (await this.invoke(method, req, headers, undefined, this.queue.writes)) as Message
		} catch (err) {
			if (this.faults.unjudged(err)) {
				await this.hold(err)
				return undefined
			}

			const e = ConnectError.from(err)
			if (e.code !== Code.AlreadyExists) return e

			const was = await this.already(method, req, this.context.headers({ kind: 'probe', meta: w.meta, at: w.at }))
			if (was === null) return undefined

			return was ?? e
		}
	}

	/**
	 * already is the row an `Add` made the last time it was sent, when it was --
	 * undefined when it was not, and null when that could not be asked.
	 *
	 * `AlreadyExists` is the one refusal that can mean "this already
	 * happened", and it can as well mean a unique field somebody else's row
	 * holds. So the row is read by the key the request gave it: there, it is the
	 * answer the first send never got; not there, the refusal was about something
	 * else and stands.
	 *
	 * A key of bytes is one this side minted, and nobody else's row has it. A
	 * word or a number is one somebody chose, and somebody else may have chosen
	 * it too: a row under such a key is this write's only if it says what the
	 * write said; see [made]. Taken for it otherwise, a write that never happened
	 * would be let go without a word.
	 *
	 * An `AddMany` is every row it names or none of them, so it happened only
	 * if each of its rows is there -- each read as its `Add` would be, and one
	 * that names none, or is not there, is a refusal that stands.
	 */
	private async already(method: DescMethod, req: Message, headers: Record<string, string>): Promise<Message | undefined | null> {
		const many = this.verb(method, 'AddMany')
		if (many !== undefined) {
			const add = verbOf(many, 'Add')
			const items = itemsOf(method, req)?.items
			if (add === undefined || items === undefined || items.length === 0) return undefined

			const rows: Message[] = []
			for (const item of items) {
				const was = await this.already(add, item, headers)
				if (was === undefined || was === null) return was

				rows.push(was)
			}

			return create(method.output, { items: rows } as never) as Message
		}
		const desc = this.verb(method, 'Add')
		if (desc === undefined) return undefined

		const f = method.input.fields.find((v) => v.localName === desc.key)
		const id = f === undefined ? '' : key(read(req, f) as KeyValue | undefined)
		const get = verbOf(desc, 'Get')
		if (id === '' || get === undefined || desc.ref === undefined) return undefined

		try {
			const row = (await this.invoke(get, create(get.input, { ref: refOf(desc, id) } as never) as Message, headers, undefined, this.queue.writes)) as Message
			if (isBytes(fieldOf(desc, desc.key))) return row

			return made(desc, method.input, req, row, this.entities) ? row : undefined
		} catch (err) {
			if (!this.faults.unjudged(err)) return undefined

			await this.hold(err)
			return null
		}
	}

	/**
	 * hold keeps the queue where it is for as long as the refusal says to wait,
	 * and sends it after.
	 *
	 * Kept with the queue, because the next to send may be another page; see
	 * [Writes.hold].
	 */
	private async hold(err: unknown): Promise<void> {
		const asked = this.faults.retryAfter(err)
		if (asked === undefined) return

		const ms = Math.min(asked, MAX_WAIT)
		const from = Date.now()
		this.later(ms)
		await this.queue.writes.hold({ from, until: from + ms })
	}

	/**
	 * later sends the queue in `ms`, and nothing from here before that.
	 *
	 * On a timer and not on the next call that comes back, as [Queries.resume]
	 * is: a page that is rate-limited is online, and may make no other call.
	 */
	private later(ms: number): void {
		if (this.closed || this.held !== undefined) return

		this.held = setTimeout(() => {
			this.held = undefined
			void this.flush().catch(() => {})
		}, Math.min(ms, MAX_WAIT))
	}

	/**
	 * resume sends what is waiting, once a call has shown there is somebody to
	 * send it to.
	 */
	private resume(): void {
		if (!this.queue.writes.all().some((w) => w.refused === undefined)) return

		void this.flush().catch(() => {})
	}

	/** methodOf is the unary method a kept write names, if this page has it. */
	private methodOf(name: string): DescMethod | undefined {
		const at = name.lastIndexOf('/')
		if (at < 0) return undefined

		const m = this.services.get(name.slice(0, at))?.methods.find((v) => v.name === name.slice(at + 1))

		return m?.methodKind === 'unary' ? m : undefined
	}

	/** writeOf is a kept write as a page reads one. */
	private writeOf(v: Queued<M>): Write<M> {
		const method = this.methodOf(v.method)

		let input: Message | undefined
		if (method !== undefined) {
			try {
				input = fromBinary(method.input, v.input) as Message
			} catch {
				input = undefined
			}
		}

		return {
			id: v.id,
			name: v.method,
			method,
			input,
			at: new Date(v.at),
			meta: v.meta,
			state: v.refused === undefined ? 'waiting' : 'refused',
			error: v.refused === undefined ? undefined : errorOf(v.refused),
		}
	}

	/** owns is whether a kept write is this caller's; see [CallContext.owns]. */
	private owns(write: Queued<M>): boolean {
		return this.context.owns?.(write.meta) ?? true
	}

	/**
	 * invoke is where every call but a stream goes out, and where none does once
	 * its caller is done.
	 *
	 * `of` is what says so: the store, or for a kept write the queue it was kept
	 * in, which may be there for longer than the store of any one caller.
	 */
	private async invoke(
		method: DescMethod,
		input: Message,
		headers?: Record<string, string>,
		over?: Transport,
		of: { readonly closed: boolean } = this.store.writes,
	): Promise<unknown> {
		if (this.closed) throw new ConnectError('query: these queries are closed', Code.Canceled)
		if (of.closed) throw new ConnectError('query: this caller is done', Code.Canceled)
		headers ??= this.context.headers({ kind: 'read' })
		let client = over === undefined ? this.clients.get(method.parent) : createClient(method.parent, over) as unknown as Record<string, unknown>
		if (client === undefined) {
			client = createClient(method.parent, this.transport) as unknown as Record<string, unknown>
			this.clients.set(method.parent, client)
		}

		const f = client[method.localName] as (v: Message, o: CallOptions) => Promise<unknown>

		return f(versioned(method.input, input, this.entities), { headers })
	}

	/**
	 * asked is what a request asked of the rows its reply carries: the select
	 * it was sent with -- by [versioned], so with the version too -- or
	 * undefined for a request that carried none, which the server answers
	 * with everything.
	 */
	private asked(method: DescMethod, req: Message): Selected | undefined {
		const f = method.input.fields.find((v) => v.localName === 'select')
		if (f?.fieldKind !== 'message') return undefined

		const sent = versioned(method.input, req, this.entities)
		if (!isFieldSet(sent, f)) return undefined

		return { schema: f.message, select: (sent as unknown as Record<string, Message>)['select']! }
	}

	/**
	 * absorb writes every entity a response carried into the store, told what
	 * the request asked of it, and answers with what it named.
	 *
	 * The order is the response's, because that is the order the server chose
	 * and it is the only one that means anything -- a page shows a list in the
	 * order a `List` answered, sorted by a key the server has an index for.
	 *
	 * Which entity a select is about is the declaration's to say
	 * ([EntityDesc.select]). A row of any other entity in the reply is written as
	 * everything: a select says nothing of it.
	 */
	private absorb(desc: DescMessage, v: Message, asked: Selected | undefined): { typeName: string; id: string }[] {
		const refs: { typeName: string; id: string }[] = []

		const walk = (d: DescMessage, m: Message): void => {
			const entity = this.entities.get(d.typeName)
			if (entity !== undefined) {
				const id = keyOfRow(entity, m)
				if (id !== undefined) {
					const of = asked !== undefined && asked.schema.typeName === entity.select?.typeName ? asked : undefined
					this.store.answer(d.typeName, of, m)
					refs.push({ typeName: d.typeName, id })
				}

				return
			}

			for (const f of d.fields) {
				const at = messageOf(f)
				if (at === undefined) continue

				const got = read(m, f)
				if (got === undefined) continue

				if (f.fieldKind === 'list') {
					for (const w of got as Message[]) walk(at, w)
				} else {
					walk(at, got as Message)
				}
			}
		}

		walk(desc, v)

		return refs
	}

	/**
	 * data is the answer with its rows read from the store.
	 *
	 * Cached on `rev`, which is what `useSyncExternalStore` needs: a snapshot
	 * that is the same object until something actually changed, or React
	 * renders forever.
	 */
	private materialize(v: Live): Message | undefined {
		if (v.res === undefined) return undefined
		if (v.cache !== undefined && v.cache.rev === v.entry.rev) return v.cache.data

		const rebuild = (d: DescMessage, m: Message): Message | undefined => {
			const entity = this.entities.get(d.typeName)
			if (entity !== undefined) {
				const id = keyOfRow(entity, m)

				// One with no key names no row, so all there is of it is here.
				if (id === undefined) return m

				// Every row an answer names was put in the store as it came, so
				// one that is not there is gone, whether or not its entity has a
				// version: somebody said so, or the caller is done.
				const row = this.store.row(d.typeName, id)

				return row === undefined ? undefined : this.store.message(d.typeName, row)
			}

			const out = { ...m }
			for (const f of d.fields) {
				const at = messageOf(f)
				if (at === undefined) continue

				const got = read(m, f)
				if (got === undefined) continue

				if (f.fieldKind === 'list') {
					put(out, f, (got as Message[]).map((w) => rebuild(at, w)).filter((w): w is Message => w !== undefined))
				} else {
					put(out, f, rebuild(at, got as Message))
				}
			}

			return create(d, out as never)
		}

		const data = rebuild(v.method.output, v.res)
		v.cache = { rev: v.entry.rev, data }

		return data
	}

	/**
	 * restore is what this query answered the last time the page was open.
	 *
	 * The answer is kept as the bytes of the response it was, beside the rows
	 * and under the same credential -- see [Store.blob]. Which is the whole
	 * trick: the rows came back with [Store.hydrate], so restoring the
	 * **order and the membership** is what is left, and that is exactly a
	 * response.
	 *
	 * It is as old as the tab that wrote it, and it is drawn as though it were
	 * true, because [Queries.run] is already on its way behind it. A row it
	 * names that has since been erased is on screen for one round trip; that is
	 * what "cached" costs, and it is the same bargain [Queries.rest] makes.
	 */
	private restore(v: Live): void {
		const held = this.store.blob(v.key)
		if (held === undefined) return

		try {
			const res = fromBinary(v.method.output, held) as Message
			v.refs = this.absorb(v.method.output, res, this.asked(v.method, v.input))
			v.res = res
		} catch {
			// Bytes that no longer decode, which is a response message whose
			// shape moved under a mirror the entity stamp did not cover. Drop
			// it and wait for the read, which is where this would have ended up
			// anyway.
			this.store.setBlob(v.key, undefined)

			return
		}

		this.settle(v, 'ok', undefined)
	}

	/** settle moves an entry on and tells whoever is drawing it. */
	private settle(v: Live, state: State, error: unknown): void {
		this.resubscribe(v)

		// Kept for the next time this page is opened, and kept only when there
		// is something to keep: an error is not an answer, and a query that
		// failed should ask again rather than draw what it managed last week.
		if (state === 'ok' && v.res !== undefined) {
			this.store.setBlob(v.key, toBinary(v.method.output, v.res))
		}

		this.renew(v, { state, error, rev: v.entry.rev + 1 })
	}

	/**
	 * renew is a new entry with what changed in it, told to whoever is drawing
	 * it. A new one each time, because that is how a framework sees a change.
	 *
	 * `data` is a getter over the live entry, so that reading it re-reads the
	 * store, and is cached on `rev` inside -- so an entry only [Entry.live]
	 * changed in answers with the same object it did.
	 */
	private renew(v: Live, change: Partial<Pick<Entry, 'state' | 'error' | 'live' | 'rev'>>): void {
		const { key, state, error, live, rev } = v.entry
		v.entry = Object.defineProperty({ key, state, error, live, rev, ...change }, 'data', {
			get: () => this.materialize(v),
			enumerable: true,
		}) as Entry

		for (const cb of [...v.listeners.keys()]) cb()
	}

	/** show says whether the answer is live, when that changed. */
	private show(v: Live, live: boolean | undefined): void {
		if (v.entry.live !== live) this.renew(v, { live })
	}

	/**
	 * resubscribe points this entry at the rows it now names.
	 *
	 * A row leaving the answer stops mattering to it, which is why the whole
	 * subscription is replaced rather than added to: an entry that kept every
	 * row it ever saw would redraw for rows it no longer shows.
	 */
	private resubscribe(v: Live): void {
		v.off?.()

		const keys: Key[] = v.refs.map((r) => this.store.rowKey(r.typeName, r.id))
		v.off = this.store.subscribe(keys, () => this.renew(v, { rev: v.entry.rev + 1 }))
	}

	/** watched is the stream this query is kept current by, and nothing for one that is not. */
	private watched(v: Live): LiveStream | undefined {
		if (v.opts.watch === false || v.over !== undefined) return undefined

		return this.source?.source({ method: v.method, input: v.input, insist: v.opts.watch === true })
	}

	/**
	 * watch opens a query's stream for as long as anybody is asking this; see
	 * [LiveSource] for which queries have one, and [Queries.lost] for what
	 * happens when it ends.
	 */
	private watch(v: Live): void {
		// At rest there is nobody to keep it current for: the last listener left
		// while the read was on its way.
		if (v.stop !== undefined || v.idle) return

		// Whoever was told of the answer may have been the one to sign out.
		if (this.closed || this.store.writes.closed) return

		// It lost its stream a moment ago and asks again when its wait is over,
		// which a read made in between for another reason does not shorten.
		if (v.waiting !== undefined) return

		const live = this.watched(v)
		if (live === undefined) return

		const stop = new AbortController()
		v.stop = stop

		// Open and quiet is a stream that works, once the server has answered
		// it. One it has not answered is a call that is hanging, and is not
		// called live however long it hangs.
		let opened = false
		v.settling = setTimeout(() => {
			v.settling = undefined
			v.wait = LEAST
			v.tried = { credential: false, atOnce: false }
			if (opened) this.show(v, true)
		}, STEADY)

		void (async () => {
			let failed: unknown
			try {
				for await (const changes of live.open({
					signal: stop.signal,
					transport: this.transport,
					headers: this.context.headers({ kind: 'watch' }),
					onOpen: () => {
						opened = true
						if (v.settling === undefined && !stop.signal.aborted) this.show(v, true)
					},
				})) {
					if (this.closed || this.store.writes.closed || stop.signal.aborted) return

					// It answered, so the next loss starts over rather than
					// carrying on from a wait that failures before it wound up.
					v.wait = LEAST

					this.changed(changes)

					// After what it brought is in the store, and unless drawing
					// that is what made the last listener leave.
					if (!stop.signal.aborted) this.show(v, true)
				}
			} catch (err) {
				// Fall through to the same place a stream that simply ended
				// does.
				failed = err
			}

			if (stop.signal.aborted) return

			clearTimeout(v.settling)
			v.settling = undefined
			v.stop = undefined
			this.lost(v, failed, false)
		})()
	}

	/** changed puts one batch of a stream in the store, all of one entity's at once. */
	private changed(changes: readonly RowChange[]): void {
		const by = new Map<string, RowChange[]>()
		for (const v of changes) {
			const vs = by.get(v.typeName)
			if (vs === undefined) by.set(v.typeName, [v])
			else vs.push(v)
		}

		for (const [typeName, vs] of by) this.store.apply(typeName, vs)
	}

	/**
	 * lost is what a watched query does when nothing is keeping it current: its
	 * stream ended, or the read that would have opened one failed. `err` is
	 * undefined for a stream the server simply closed.
	 *
	 * It asks again, by running the query again, for as long as somebody is
	 * drawing it. That re-reads and re-establishes, so whatever changed while it
	 * was down is seen: the read says which rows are in the answer, and what the
	 * stream begins with what happened between the read and the stream.
	 *
	 * How soon is by [Fate] and [LEAST]. Two endings are asked about once without
	 * it, and once only until a stream has been [STEADY] again, since either could
	 * follow every stream there is:
	 *
	 *   - A stream that fell behind lost its place and not its server, so it is
	 *     opened again at once. One that falls behind every time is a page that
	 *     cannot keep up, and hurrying it is the wrong help.
	 *   - A stream ended for its credential may have outlived a token the
	 *     transport has since replaced, and the read is what finds out. Refused,
	 *     that is also what tells the page, which sees no error from a stream.
	 *
	 * After that a credential is waited for; see [Queries.answered].
	 */
	private lost(v: Live, err: unknown, read: boolean): void {
		if (this.closed || this.store.writes.closed || v.idle) return

		// Asked for and never drawn, by a render that was thrown away. Nobody
		// is asking, and the first who does starts it again.
		if (v.listeners.size === 0) {
			this.rest(v)
			return
		}

		const fate = this.faults.fate(err)

		// A refused read says nothing about the stream: the next read that is
		// answered opens it.
		if (!read) {
			if (fate === 'refused' || fate === 'absent') v.over = fate
			this.show(v, fate === 'absent' ? undefined : false)

			// Whoever was told may have stopped drawing it.
			if (v.idle) return
		}
		if (v.waiting !== undefined) return

		if (fate === 'signin') {
			if (read || v.tried.credential) {
				v.parked = true
				return
			}
			v.tried.credential = true
		} else if (!comesBack(fate)) return

		if (fate === 'now' && !v.tried.atOnce) {
			v.tried.atOnce = true
			this.after(v, 0)
			return
		}

		// On top of what the server asked for and not instead of it: every page
		// it refused was told the same number.
		const ms = v.wait * (0.5 + Math.random() / 2)
		v.wait = Math.min(v.wait * 2, MOST)
		this.after(v, (this.faults.retryAfter(err) ?? 0) + ms)
	}

	/**
	 * after asks for the query again in `ms`, or once the browser is online if
	 * it says it is not by then.
	 *
	 * A browser can say so and be wrong -- a server on this machine, or in this
	 * page, is reachable with the network gone -- so another call that is
	 * answered is believed over it.
	 */
	private after(v: Live, ms: number): void {
		const id = setTimeout(() => {
			v.waiting = undefined
			if (this.store.writes.closed) return

			const page = globalThis as unknown as Partial<Page>
			if (typeof navigator === 'undefined' || navigator.onLine !== false || page.addEventListener === undefined) {
				void this.run(v, true)
				return
			}

			const online = () => {
				v.wait = LEAST
				void this.run(v, true)
			}
			page.addEventListener('online', online)
			v.waiting = () => page.removeEventListener?.('online', online)
			v.parked = true
		}, Math.min(ms, MAX_WAIT))
		v.waiting = () => clearTimeout(id)
	}

	/** still calls off everything a query has pending but its stream. */
	private still(v: Live): void {
		v.waiting?.()
		v.waiting = undefined
		v.parked = false
		clearTimeout(v.settling)
		v.settling = undefined
	}

	/**
	 * answered asks again for every query waiting on a credential, or on a
	 * browser that says it is offline, because a call has just been answered.
	 *
	 * Nothing tells this layer that somebody signed in: the credential is the
	 * transport's, or the browser's own cookie, and neither says when it
	 * changes. What it sees is that a call was served, which is what a new
	 * credential looks like from here.
	 *
	 * Only a call somebody made. A read this layer made to open a stream again
	 * does not count, or two queries whose reads are served and whose streams
	 * are not would each keep starting the other for ever.
	 */
	private answered(by?: Live): void {
		for (const v of [...this.live.values()]) if (v.parked && v !== by) void this.run(v, true)
	}

	/**
	 * revalidate reads again every drawn query whose set the write may have
	 * changed.
	 *
	 * "May have" is the whole of it, and it is deliberately coarse: a row
	 * created belongs to some lists over its entity, a row erased leaves some,
	 * and a row edited can cross a filter it was inside -- and the only thing
	 * that knows which is the server. So the test is on the **entity**, and it
	 * is answered from the method's output type rather than from the rows an
	 * answer happened to name, because a list that came back empty named none
	 * and is exactly the one a create should fill.
	 *
	 * Only lists, as a rule. A `Get` over a ref has no membership to change: if
	 * its row moved, the store already told everything drawing it, and reading
	 * again would be a call whose answer is the row that is already on screen.
	 * The exception is a row erased that the store could not pick out, which
	 * nobody was told of: any answer with a row of that entity may be it.
	 */
	private revalidate(touched: Touched): void {
		if (touched.sets.size === 0 && touched.rows.size === 0) return

		for (const v of [...this.live.values()]) {
			// A query at rest re-reads when somebody draws it again; see
			// [Queries.wake]. Reading it now is a call for a screen that is not
			// there, and a page that has been open a while has more of those
			// than it has visible ones.
			if (v.idle) continue

			const { sets, rows } = this.answersOf(v.method)
			if (meet(sets, touched.sets) || meet(rows, touched.rows)) void this.run(v)
		}
	}

	/**
	 * answersOf is the entities a method answers with: those it has a **set** of,
	 * and those it has a row of, singly or in a set.
	 *
	 * Read off the output descriptor, so it is a property of the method and is
	 * worked out once: a list's answer carries `repeated Item items`, and
	 * a `Get` answering with one `Item` carries no set at all.
	 */
	private answersOf(method: DescMethod): Touched {
		const got = this.answers.get(method)
		if (got !== undefined) return got

		const out: Touched = { sets: new Set(), rows: new Set() }
		const seen = new Set<string>()

		const walk = (d: DescMessage, inList: boolean): void => {
			const at = `${d.typeName}:${inList}`
			if (seen.has(at)) return
			seen.add(at)

			if (this.entities.has(d.typeName)) {
				out.rows.add(d.typeName)
				if (inList) out.sets.add(d.typeName)

				return
			}

			for (const f of d.fields) {
				const to = messageOf(f)
				if (to === undefined) continue

				walk(to, inList || f.fieldKind === 'list')
			}
		}

		walk(method.output, false)
		this.answers.set(method, out)

		return out
	}

	/**
	 * erased is the row a removal names, by the text of its key, and what entity
	 * it is of.
	 *
	 * The contract's `Erase` takes the entity's ref and answers with whether this
	 * call erased -- naming no row. The entity is the one whose service it is on,
	 * so a removal whose ref this cannot resolve still says *which* lists moved.
	 *
	 * A ref by a unique field or index is matched against the rows held, and only
	 * a single match is taken for the row. None is a row that is not held, or one
	 * held without the field it was named by. More than one is a name that is out
	 * of date on all but one of them at least, and nothing here says on which.
	 * There the key is undefined, and what draws such a row is read again rather
	 * than a row taken away on a guess.
	 *
	 * So it is where the server answers that this call erased nothing: the name
	 * is nobody's by now, and the row held under it may only have been renamed. A
	 * key is never another row's, and there the row is gone either way.
	 */
	private erased(method: DescMethod, input: Message, res: Message): { typeName: string; key: string | undefined } | undefined {
		const desc = this.verb(method, 'Erase')
		if (desc === undefined) return undefined

		const { typeName } = desc
		const id = keyIn(desc, input)
		if (id !== undefined) return { typeName, key: id }
		if (desc.ref === undefined) return { typeName, key: undefined }
		if ((res as { erased?: unknown }).erased === false) return { typeName, key: undefined }

		const near = (to: string, at: KeyValue) => this.store.row(to, at)
		const [row, more] = this.store.all(typeName).filter((v) => picks(desc, input, v, this.entities, near))

		return { typeName, key: row === undefined || more !== undefined ? undefined : keyOfRow(desc, row) }
	}

	/**
	 * named is the entity a query asks one row of, and the text of the key it
	 * asks by if it does by that; undefined for any query that is not the
	 * contract's `Get`.
	 */
	private named(v: Live): { typeName: string; key: string | undefined } | undefined {
		const desc = this.verb(v.method, 'Get')
		if (desc === undefined) return undefined

		const f = v.method.input.fields.find((w) => w.localName === 'ref')
		const ref = f?.fieldKind === 'message' ? read(v.input, f) : undefined

		return { typeName: desc.typeName, key: ref === undefined ? undefined : keyIn(desc, ref as Message) }
	}

	/**
	 * verb is the entity whose verb of this name a method is, and undefined for
	 * any other method.
	 *
	 * The verbs are the contract's, and are its own only on the service an entity
	 * declares. A method called `Erase` on a service of the app's is the app's,
	 * and what it takes and does is not known here.
	 */
	private verb(method: DescMethod, name: string): EntityDesc | undefined {
		return method.name === name ? this.owners.get(method.parent.typeName) : undefined
	}

	/**
	 * rest is what a query does when nobody is drawing it any more.
	 *
	 * The **answer stays**. What stops is the stream: a page that navigated away
	 * should not go on holding one open. Coming back is then instant -- the
	 * cached answer, drawn at once, with a fresh call behind it.
	 *
	 * Its rows are still followed, which tells nobody and costs a lookup. An
	 * answer that did not hear of them would be drawn as it was left, with a row
	 * erased meanwhile in it, or those of a caller who has since signed out.
	 *
	 * Dropping the entry instead is the eager version, and it makes going back
	 * a spinner for something the page had a moment ago. Keeping it is what
	 * "cached" means, and [Queries.forget] is how somebody says they have a
	 * reason to believe it moved.
	 */
	private rest(v: Live): void {
		v.stop?.abort()
		v.stop = undefined
		this.still(v)
		v.idle = true

		// Whoever draws it next is asking for the first time.
		v.wait = LEAST
		v.tried = { credential: false, atOnce: false }
		v.over = undefined
		this.show(v, undefined)
	}

	/**
	 * wake is somebody drawing a rested query again: show what is held, and
	 * find out whether it is still true.
	 */
	private wake(v: Live): void {
		if (!v.idle) return

		v.idle = false
		void this.run(v)
	}
}

/**
 * Touched is entities by full name: `sets`, where it is the set of rows that is
 * meant, and `rows`, where it is any row of one.
 */
interface Touched {
	readonly sets: Set<string>
	readonly rows: Set<string>
}

/** meet is whether two sets have something in common. */
function meet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
	for (const v of a) if (b.has(v)) return true

	return false
}

/** verbOf is an entity's own verb of this name, if its contract has it. */
function verbOf(desc: EntityDesc, name: string): DescMethod | undefined {
	return desc.service?.methods.find((m) => m.name === name && m.methodKind === 'unary')
}
