/**
 * A watched query stays live for as long as somebody is asking.
 *
 * In two halves. What a reopened stream has to bring back is asked of a server
 * whose rows move while the way to it is taken away. **When** it is reopened is
 * asked of one that answers from a script, under a clock the test moves, since a
 * wait that is measured is a wait that is flaky.
 */

import { create } from '@bufbuild/protobuf'
import { Code, ConnectError, type Transport } from '@connectrpc/connect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { entities, Item, Shelf } from '../fixture/gen/entities.g.js'
import { CatalogListResponseSchema, CatalogService } from '../fixture/gen/fixture/catalog_pb.js'
import { ItemSchema } from '../fixture/gen/fixture/fixture_pb.js'
import { ItemService } from '../fixture/gen/fixture/fixture_svc.g_pb.js'
import { newId } from '../fixture/id.js'
import { gone, Server, tick, until } from '../fixture/server.js'
import { Store } from '../store/index.js'
import { RetryInfoSchema } from './gen/google/rpc/error_details_pb.js'
import { fateOf, Queries, type Entry, type Faults, type LiveSource } from './index.js'

let n = 0

/** opened is one page's store and queries over `t`. */
function opened(t: Transport, live: LiveSource): Queries {
	return new Queries(Store.open(entities, { name: 'live', identity: `t${n++}` }), t, { live, faults })
}

/** one is the list of one shelf, which is a list that is watched. */
function one(id: Uint8Array) {
	return { shelf: { key: { case: 'id' as const, value: id as Uint8Array<ArrayBuffer> } } }
}

/** fellBehind is a stream ended the way a server ends one that did not keep up, which only its [Faults] can tell. */
const fellBehind = () => new ConnectError('fell behind', Code.ResourceExhausted)
const faults: Partial<Faults> = {
	fate: (err) => (err instanceof ConnectError && err.rawMessage === 'fell behind' ? 'now' : fateOf(err)),
}

/** later is a refusal that says how long to wait. */
const later = (seconds: number) =>
	new ConnectError('too many', Code.ResourceExhausted, undefined, [
		{ desc: RetryInfoSchema, value: { retryDelay: { seconds: BigInt(seconds), nanos: 0 } } },
	])

describe('a query whose stream ends', () => {
	let server: Server
	let shelf: Uint8Array
	let q: Queries | undefined

	/** How long each stream is let live, and what it then ends with; undefined lets it be. */
	let ends: { ms: number; with?: () => ConnectError } | undefined
	let watches: number

	/** End the stream that is open, now. */
	let cut: (err?: ConnectError) => void

	/** Whether the server takes the credential the page has. */
	let signedIn: boolean

	beforeEach(() => {
		server = new Server()
		shelf = (server.put(Shelf, { name: 'tools' }) as unknown as { id: Uint8Array }).id
		server.put(Item, { name: 'saw', shelf: { id: shelf } })
		ends = undefined
		watches = 0
		signedIn = true
	})
	afterEach(() => q?.close())

	const over: Transport = {
		unary: (...args) => (signedIn ? server.transport.unary(...args) : (server.way.calls.push('refused'), Promise.reject(who()))),
		stream: (...args) => server.transport.stream(...args),
	}
	const who = () => new ConnectError('who', Code.Unauthenticated)

	const live: LiveSource = {
		source(query) {
			const s = server.live.source(query)
			if (s === undefined) return undefined

			return {
				async *open(on) {
					watches++
					if (server.way.offline) throw gone()
					if (!signedIn) throw who()

					const ac = new AbortController()
					const over = new Promise<{ err: ConnectError | undefined }>((ok) => {
						cut = (err) => ok({ err })
						const at = ends
						if (at !== undefined) setTimeout(() => ok({ err: at.with?.() }), at.ms)
					})
					const it = s.open({ ...on, signal: ac.signal })[Symbol.asyncIterator]()
					for (;;) {
						const got = await Promise.race([it.next(), over])
						if ('err' in got) {
							ac.abort()
							if (got.err !== undefined) throw got.err
							return
						}
						if (got.done) return
						yield got.value
					}
				},
			}
		},
	}

	const renamed = (name: string) => server.set(Item, [...listed()][0]!, { name })
	const listed = () => server.all(Item)

	/** drawn draws the list, and keeps every state it was ever in. */
	function drawn() {
		q = opened(over, live)
		const at = q
		const now = () => at.get(CatalogService.method.list, one(shelf))
		const seen: Entry[] = []
		at.subscribe(now().key, () => seen.push(now()))

		return { now, seen, name: () => now().data?.items[0]?.name }
	}

	it.each([
		['normally', undefined],
		['for having fallen behind', fellBehind],
	])('%s, every 20 ms, keeps being opened and ends live', async (_, why) => {
		ends = { ms: 20, ...(why === undefined ? {} : { with: why }) }
		const { now, seen, name } = drawn()
		await until(() => watches >= 4)
		ends = undefined
		await tick(50)
		await until(() => now().live === true)

		renamed('hand saw')
		await until(() => name() === 'hand saw')
		expect(now()).toMatchObject({ state: 'ok', live: true })
		expect(seen.map((v) => v.state)).not.toContain('error')
	})

	it('with the server gone for a while, says so, keeps its answer, and comes back', async () => {
		const { now, seen, name } = drawn()
		await until(() => now().live === true)

		// Twice, because the first is the one that always worked.
		for (const next of ['one', 'two']) {
			server.way.offline = true
			setTimeout(() => (server.way.offline = false), 400)
			cut()
			await until(() => now().live === false)
			expect(name()).toBeDefined()

			// While nothing is open, so only a read or a first batch can say it.
			renamed(next)
			expect(name()).not.toBe(next)

			await until(() => now().live === true)
			expect(name()).toBe(next)
		}
		expect(seen.map((v) => v.state)).not.toContain('error')
	})

	it('for its credential, waits for another and is live under it', async () => {
		const { now, name } = drawn()
		await until(() => now().live === true)

		signedIn = false
		cut(who())

		// The server refuses the read as well, which is what a page notices.
		await until(() => now().state === 'error')
		expect(now().error).toMatchObject({ code: Code.Unauthenticated })
		expect(now().live).toBe(false)

		const calls = server.way.calls.length
		await tick(600)
		expect(server.way.calls, 'it asks again with the credential that was refused').toHaveLength(calls)

		signedIn = true
		renamed('hand saw')
		await q!.call(ItemService.method.get, { ref: { key: { case: 'id', value: (listed()[0] as never as { id: Uint8Array<ArrayBuffer> }).id } } }, { revalidate: false })
		await until(() => now().live === true)
		expect(now().state).toBe('ok')
		expect(name()).toBe('hand saw')
	})
})

describe('when a stream is opened again', () => {
	const id = newId()
	const shelf = newId()

	/** Ending is what a scripted call does: hang open after `opens`, or end. */
	type Ending = 'open' | 'silent' | 'closed' | ConnectError

	/** What the script says next; past its end, the last of it for ever. */
	let watches: Ending[]
	let lists: ('ok' | ConnectError)[]

	/** How long a `List` takes to answer. */
	let slow: number

	/** When each call was made, by the fake clock. */
	let at: { list: number[]; watch: number[] }

	const next = <T>(vs: T[], i: number): T => vs[Math.min(i, vs.length - 1)]!

	/** end ends the stream that is open. */
	let end: (err?: ConnectError) => void

	const answer = () => create(ItemSchema, { id, name: 'saw' })
	const scripted = {
		async unary(method: { name: string; parent: unknown }) {
			if (method.name === 'List') {
				at.list.push(Date.now())
				const v = next(lists, at.list.length - 1)
				if (slow > 0) await new Promise((ok) => setTimeout(ok, slow))
				if (v !== 'ok') throw v
			}

			return {
				stream: false,
				service: method.parent,
				method,
				header: new Headers(),
				message: method.name === 'List' ? create(CatalogListResponseSchema, { items: [answer()] }) : answer(),
				trailer: new Headers(),
			}
		},
	} as unknown as Transport

	/** The stream of a list of one shelf, by the script. */
	const live: LiveSource = {
		source: ({ method, input, insist }) =>
			method.name !== 'List' || (!insist && (input as { shelf?: unknown }).shelf === undefined)
				? undefined
				: {
						async *open({ signal, onOpen }) {
							at.watch.push(Date.now())
							const v = next(watches, at.watch.length - 1)
							if (v instanceof ConnectError) throw v

							const over = new Promise<void>((ok, no) => {
								end = (err) => (err === undefined ? ok() : no(err))
								;(signal as AbortSignal).addEventListener('abort', () => no(new ConnectError('aborted', Code.Canceled)))
							})
							over.catch(() => {})

							onOpen()
							if (v === 'closed') return
							if (v === 'open') yield [{ typeName: Item.typeName, key: id, value: answer() }]
							await over
						},
					},
	}

	let q: Queries

	beforeEach(() => {
		vi.useFakeTimers()
		// The whole of each wait, so that what is measured is the wait.
		vi.spyOn(Math, 'random').mockReturnValue(1)

		watches = ['open']
		lists = ['ok']
		slow = 0
		at = { list: [], watch: [] }
		q = opened(scripted, live)
	})
	afterEach(() => {
		q.close()
		expect(vi.getTimerCount(), 'closed queries left a timer').toBe(0)
		vi.useRealTimers()
		vi.restoreAllMocks()
		vi.unstubAllGlobals()
	})

	const now = (input: ReturnType<typeof one> = one(shelf)) => q.get(CatalogService.method.list, input)
	const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
	const draw = async () => {
		const off = q.subscribe(now().key, () => {})
		await pass(0)

		return off
	}

	/** gaps is how long passed between one call and the next. */
	const gaps = (vs: number[]) => vs.slice(1).map((v, i) => v - vs[i]!)

	const unavailable = new ConnectError('no', Code.Unavailable)
	const unauthenticated = new ConnectError('who', Code.Unauthenticated)

	it('waits longer each time, and never longer than eight seconds', async () => {
		watches = [unavailable]
		await draw()
		expect(now()).toMatchObject({ state: 'ok', live: false })

		await pass(60_000)
		expect(gaps(at.watch).slice(0, 8)).toEqual([250, 500, 1000, 2000, 4000, 8000, 8000, 8000])

		// Each is the query read again, not the stream alone.
		expect(at.list).toEqual(at.watch)
	})

	it('takes a random part of the upper half of a wait', async () => {
		vi.mocked(Math.random).mockReturnValue(0)
		watches = [unavailable]
		await draw()

		await pass(2_000)
		expect(gaps(at.watch).slice(0, 3)).toEqual([125, 250, 500])
	})

	it('starts over after a stream that delivered something', async () => {
		watches = [unavailable, unavailable, unavailable, 'open', unavailable]
		await draw()
		await pass(1_750)
		expect(at.watch).toHaveLength(4)
		expect(now().live).toBe(true)

		end()
		await pass(0)
		expect(now().live).toBe(false)
		await pass(249)
		expect(at.watch).toHaveLength(4)
		await pass(1)
		expect(at.watch).toHaveLength(5)
	})

	it('starts over after a stream that stayed open with nothing to say', async () => {
		watches = [unavailable, unavailable, unavailable, 'silent', unavailable]
		await draw()
		await pass(1_750)
		expect(at.watch).toHaveLength(4)
		expect(now().live).toBe(false)

		await pass(5_000)
		expect(now().live, 'a quiet stream is a live one').toBe(true)

		end()
		await pass(250)
		expect(at.watch).toHaveLength(5)
	})

	it('does not start over after one that was closed without a word', async () => {
		watches = ['closed']
		await draw()
		await pass(1_750)
		expect(gaps(at.watch)).toEqual([250, 500, 1000])
	})

	it.each(['Unavailable', 'ResourceExhausted', 'Aborted', 'Internal', 'Unknown', 'DeadlineExceeded'] as const)(
		'is opened again after %s, however often',
		async (code) => {
			watches = [...Array.from({ length: 6 }, () => new ConnectError('no', Code[code])), 'open']
			await draw()
			await pass(60_000)

			expect(at.watch).toHaveLength(7)
			expect(now()).toMatchObject({ state: 'ok', live: true })
		},
	)

	it.each(['InvalidArgument', 'PermissionDenied', 'NotFound', 'FailedPrecondition'] as const)(
		'is not opened again after %s, until somebody asks',
		async (code) => {
			watches = [new ConnectError('no', Code[code]), 'open']
			const off = await draw()
			await pass(60_000)

			expect(at).toMatchObject({ list: [expect.anything()], watch: [expect.anything()] })
			expect(vi.getTimerCount()).toBe(0)
			expect(now()).toMatchObject({ state: 'ok', live: false })

			// Drawn again, it is asked for again.
			off()
			await draw()
			expect(now().live).toBe(true)
		},
	)

	it('is asked for again by forget after a refusal', async () => {
		watches = [new ConnectError('no', Code.PermissionDenied), 'open']
		await draw()
		q.forget()
		await pass(0)
		expect(now().live).toBe(true)
	})

	it('is not opened again by a read made for another reason, after a refusal', async () => {
		for (const [code, forgotten] of [[Code.PermissionDenied, 2], [Code.Unimplemented, 1]] as const) {
			q.close()
			q = opened(scripted, live)
			at = { list: [], watch: [] }
			watches = [new ConnectError('no', code), 'open']
			await draw()
			await q.call(ItemService.method.patch, { ref: { key: { case: 'id', value: id } }, name: 'saw' })
			await pass(0)
			expect(at.list).toHaveLength(2)
			expect(at.watch).toHaveLength(1)

			// Somebody saying the world moved is a reason to ask one that was
			// refused, and none to ask a server that publishes nothing.
			q.forget()
			await pass(0)
			expect(at.watch).toHaveLength(forgotten)
		}
	})

	it('is not opened again where nothing is published, and that is not a loss', async () => {
		watches = [new ConnectError('no', Code.Unimplemented)]
		await draw()
		await pass(60_000)

		expect(at.watch).toHaveLength(1)
		expect(now().state).toBe('ok')
		expect(now().live).toBeUndefined()
	})

	it('waits as long as the server says, and its own wait after', async () => {
		watches = [
			later(3),
			'open',
		]
		await draw()
		await pass(60_000)
		expect(gaps(at.watch)).toEqual([3_250])
	})

	it('is opened again at once when it fell behind, and only once in a row', async () => {
		await draw()
		end(fellBehind())
		await pass(1)
		expect(at.watch).toHaveLength(2)

		end(fellBehind())
		await pass(249)
		expect(at.watch).toHaveLength(2)
		await pass(1)
		expect(at.watch).toHaveLength(3)

		await pass(5_000)
		end(fellBehind())
		await pass(1)
		expect(at.watch).toHaveLength(4)
	})

	it('asks once with whatever credential the page has now, then waits for a call to be answered', async () => {
		await draw()
		watches = [unauthenticated]
		end(unauthenticated)
		await pass(60_000)

		expect(at.watch).toHaveLength(2)
		expect(vi.getTimerCount()).toBe(0)
		expect(now().live).toBe(false)

		watches = ['open']
		await q.call(ItemService.method.get, { ref: { key: { case: 'id', value: id } } })
		await pass(0)
		expect(at.watch).toHaveLength(3)
		expect(now().live).toBe(true)
	})

	it('is opened again under a credential that was replaced, with nobody asking', async () => {
		await draw()
		end(unauthenticated)
		await pass(250)
		expect(now().live).toBe(true)
	})

	it('does not have two waiting queries start each other', async () => {
		watches = [unauthenticated]
		const other = one(newId())
		await draw()
		q.subscribe(now(other).key, () => {})
		await pass(60_000)

		const was = at.watch.length
		await q.call(ItemService.method.get, { ref: { key: { case: 'id', value: id } } })
		await pass(60_000)
		expect(at.watch.length - was).toBe(2)
	})

	it('reads again a watched query whose first read found nobody', async () => {
		lists = [unavailable, unavailable, 'ok']
		await draw()
		expect(now().state).toBe('error')

		await pass(750)
		expect(now()).toMatchObject({ state: 'ok', live: true })
	})

	it('waits for the browser to be online', async () => {
		const page = new EventTarget()
		vi.stubGlobal('addEventListener', page.addEventListener.bind(page))
		vi.stubGlobal('removeEventListener', page.removeEventListener.bind(page))
		const browser = { onLine: true }
		vi.stubGlobal('navigator', browser)

		await draw()
		browser.onLine = false
		end(unavailable)
		await pass(60_000)
		expect(at.list).toHaveLength(1)
		expect(vi.getTimerCount()).toBe(0)

		browser.onLine = true
		page.dispatchEvent(new Event('online'))
		await pass(0)
		expect(now().live).toBe(true)

		// Heard once: the next is somebody else's.
		page.dispatchEvent(new Event('online'))
		await pass(0)
		expect(at.list).toHaveLength(2)

		// And a query that is gone by then does not hear it.
		browser.onLine = false
		end(unavailable)
		await pass(60_000)
		q.close()
		page.dispatchEvent(new Event('online'))
		await pass(0)
		expect(at.list).toHaveLength(2)
	})

	it('believes an answered call over a browser that says it is offline', async () => {
		vi.stubGlobal('addEventListener', () => {})
		vi.stubGlobal('removeEventListener', () => {})
		vi.stubGlobal('navigator', { onLine: false })

		await draw()
		end()
		await pass(60_000)
		expect(now().live).toBe(false)

		await q.call(ItemService.method.get, { ref: { key: { case: 'id', value: id } } })
		await pass(0)
		expect(now().live).toBe(true)
	})

	it('is not while nobody draws it: while it waits, while it is open, while it is read', async () => {
		watches = ['open', unavailable]
		let off = await draw()
		expect(vi.getTimerCount()).toBe(1)
		off()
		expect(vi.getTimerCount()).toBe(0)

		off = await draw()
		expect(vi.getTimerCount()).toBe(1)
		off()
		expect(vi.getTimerCount()).toBe(0)

		// Let go before the read is answered, which opens nothing.
		q.subscribe(now().key, () => {})()
		const was = at.watch.length
		await pass(60_000)
		expect(at.watch).toHaveLength(was)
		expect(vi.getTimerCount()).toBe(0)
		expect(now().live).toBeUndefined()
	})

	it('says nothing of a query that is not watched', async () => {
		const asks = [
			[{}, {}],
			[one(shelf), { watch: false }],
		] as const
		for (const [input, opts] of asks) {
			const e = q.get(CatalogService.method.list, input as never, opts)
			const off = q.subscribe(e.key, () => {})
			await pass(60_000)
			const got = q.get(CatalogService.method.list, input as never, opts)
			expect(got.state).toBe('ok')
			expect(got.live).toBeUndefined()
			off()
		}
		expect(at.watch).toHaveLength(0)
	})

	it('keeps the same answer when only whether it is live changed', async () => {
		await draw()
		const was = now()
		end()
		await pass(0)
		expect(now()).not.toBe(was)
		expect(now().data).toBe(was.data)
		expect(now().rev).toBe(was.rev)
	})

	describe('a query read every so often', () => {
		const every = (ms: number, on = q) => {
			const e = on.get(CatalogService.method.list, {})

			return on.subscribe(e.key, () => {}, { every: ms })
		}
		const got = () => q.get(CatalogService.method.list, {})

		/** reads is when each `List` was made, from the first. */
		const reads = () => at.list.map((v) => v - at.list[0]!)

		it('is read that long after its last answer', async () => {
			slow = 2_000
			every(5_000)
			await pass(16_000)
			expect(reads()).toEqual([0, 7_000, 14_000])
		})

		it('is not read for an interval that is none', async () => {
			every(0)
			every(NaN)
			await pass(60_000)
			expect(reads()).toEqual([0])
		})

		it('is read at the shortest interval of those drawing it', async () => {
			every(10_000)
			await pass(4_000)

			// Counted from the answer that is there, not from who came.
			const off = every(5_000)
			await pass(6_000)
			expect(reads()).toEqual([0, 5_000, 10_000])

			// One that asked for none does not hold it up, and one that has gone
			// takes its interval along.
			q.subscribe(got().key, () => {})
			off()
			await pass(20_000)
			expect(reads()).toEqual([0, 5_000, 10_000, 20_000, 30_000])
		})

		it('is read at once by one who comes later than its interval', async () => {
			q.subscribe(got().key, () => {})
			await pass(60_000)
			every(5_000)
			await pass(0)
			expect(reads()).toEqual([0, 60_000])
		})

		it('counts from a read made for another reason', async () => {
			every(5_000)
			await pass(3_000)
			await q.call(ItemService.method.patch, { ref: { key: { case: 'id', value: id } }, name: 'saw' })
			await pass(5_000)
			expect(reads()).toEqual([0, 3_000, 8_000])
		})

		it('keeps its answer beside a read that failed, and reads again', async () => {
			lists = ['ok', unavailable, 'ok']
			every(5_000)
			await pass(5_000)
			expect(got()).toMatchObject({ state: 'error', error: unavailable })
			expect(got().data).toMatchObject({ items: [{ name: 'saw' }] })

			await pass(5_000)
			expect(got()).toMatchObject({ state: 'ok', error: undefined })
			expect(reads()).toEqual([0, 5_000, 10_000])
		})

		it('waits longer where it was told to', async () => {
			lists = [
				later(30),
				'ok',
			]
			every(5_000)
			await pass(36_000)
			expect(reads()).toEqual([0, 35_000])
		})

		it('is not read while the page is hidden, and once when it is shown', async () => {
			const page = Object.assign(new EventTarget(), { visibilityState: 'visible' })
			vi.stubGlobal('document', page)
			const turn = (to: string) => {
				page.visibilityState = to
				page.dispatchEvent(new Event('visibilitychange'))
			}

			every(5_000)
			await pass(1_000)
			turn('hidden')
			expect(vi.getTimerCount()).toBe(0)
			await pass(60_000)
			expect(reads()).toEqual([0])

			turn('visible')
			await pass(5_000)
			expect(reads()).toEqual([0, 61_000, 66_000])

			// Hidden while a read is on its way, it is the last until it is shown.
			slow = 1_000
			await pass(5_000)
			turn('hidden')
			await pass(60_000)
			expect(reads()).toEqual([0, 61_000, 66_000, 71_000])

			// And a page that has let go is not listening.
			q.close()
			turn('visible')
			await pass(60_000)
			expect(at.list).toHaveLength(4)
		})

		it('is not read for being shown again before the wait it was told of is over', async () => {
			const page = Object.assign(new EventTarget(), { visibilityState: 'visible' })
			vi.stubGlobal('document', page)
			const turn = (to: string) => {
				page.visibilityState = to
				page.dispatchEvent(new Event('visibilitychange'))
			}
			const wait = later(30)

			lists = [wait, wait, 'ok']
			every(5_000)
			await pass(1_000)
			turn('hidden')
			await pass(1_000)
			turn('visible')
			expect(vi.getTimerCount()).toBe(1)

			// Back and forth plans it anew each time, and it is still one read.
			turn('hidden')
			expect(vi.getTimerCount()).toBe(0)
			turn('visible')
			await pass(32_999)
			expect(reads()).toEqual([0])

			// Shown the moment the planned one is due, it is that one.
			vi.setSystemTime(Date.now() + 1)
			turn('hidden')
			turn('visible')
			await pass(1_000)
			expect(reads()).toEqual([0, 35_000])

			// Shown once the wait is over, though not yet the interval after it,
			// it is read at once, as with no wait at all.
			turn('hidden')
			await pass(30_000)
			turn('visible')
			await pass(0)
			expect(reads()).toEqual([0, 35_000, 66_000])
			await pass(4_999)
			expect(at.list).toHaveLength(3)
		})

		it('is not read once nobody draws it, or its caller has signed out', async () => {
			every(5_000)()
			await pass(60_000)
			expect(reads()).toEqual([0])
			expect(vi.getTimerCount()).toBe(0)

			const store = Store.open(entities, { name: 'live', identity: `t${n++}` })
			const mine = new Queries(store, scripted, { live })
			every(5_000, mine)
			await pass(0)
			await store.forget()
			await pass(60_000)
			expect(at.list).toHaveLength(2)
			mine.close()
		})

		it('is read beside its stream, which stays as it is', async () => {
			q.subscribe(now().key, () => {}, { every: 5_000 })
			await pass(10_000)
			expect(at.list).toHaveLength(3)
			expect(at.watch).toHaveLength(1)
			expect(now().live).toBe(true)
		})
	})
})
