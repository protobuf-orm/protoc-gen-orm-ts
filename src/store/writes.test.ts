/** The queue of writes by itself, over a mirror's queue that is a map. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Queue, Queued } from './disk.js'
import { Writes } from './writes.js'

const refusal = { code: 3, message: 'no', details: [] }

function write(id: string): Queued {
	return { id, method: 'fixture.ItemService/Add', input: new Uint8Array(), at: 0 }
}

/** memory is a queue two pages may be on, whose next call of one kind can be held back. */
class Memory implements Queue {
	readonly held = new Map<string, Queued>()
	private gate: { on: string; wait: Promise<void> } | undefined

	/** hold holds back the next call of a method, until what it answers is called. */
	hold(on: keyof Queue): () => void {
		let go = (): void => {}
		this.gate = { on, wait: new Promise((ok) => (go = ok)) }

		return go
	}

	async load(): Promise<Queued[]> {
		const vs = [...this.held.values()].sort((a, b) => (a.id < b.id ? -1 : 1))
		await this.pass('load')

		return vs
	}

	async put(v: Queued): Promise<void> {
		this.held.set(v.id, v)
		await this.pass('put')
	}

	async drop(id: string): Promise<void> {
		await this.pass('drop')
		this.held.delete(id)
	}

	async clear(): Promise<void> {
		this.held.clear()
	}

	private async pass(on: string): Promise<void> {
		const gate = this.gate
		if (gate?.on !== on) return

		this.gate = undefined
		await gate.wait
	}
}

let disk: Memory
let told: number
let writes: Writes

beforeEach(() => {
	disk = new Memory()
	told = 0
	writes = new Writes(disk, () => told++)
})

afterEach(() => {
	vi.useRealTimers()
})

const ids = (w: Writes): string[] => w.all().map((v) => v.id)

describe('what is waiting', () => {
	it('is in the order it was made, whatever order it was kept in', async () => {
		for (const id of ['b', 'c', 'a']) await writes.add(write(id))
		expect(ids(writes)).toEqual(['a', 'b', 'c'])
		expect(told).toBe(3)

		// Kept again, it takes the place of what it was.
		await writes.add({ ...write('b'), at: 5 })
		expect(writes.all().map((v) => v.at)).toEqual([0, 5, 0])
	})

	it('is the same array until it changes', async () => {
		await writes.add(write('a'))
		expect(writes.all()).toBe(writes.all())
	})

	it('is on disk before it is here', async () => {
		const go = disk.hold('put')
		const added = writes.add(write('a'))
		expect(writes.has('a')).toBe(false)
		expect(disk.held.has('a')).toBe(true)

		go()
		await added
		expect(writes.has('a')).toBe(true)
	})

	it('is not here if the disk would not have it', async () => {
		disk.put = async () => {
			throw new Error('quota')
		}
		await expect(writes.add(write('a'))).rejects.toThrow('quota')
		expect(ids(writes)).toEqual([])
	})

	it('is gone from the disk before it is gone from here', async () => {
		await writes.add(write('a'))
		const go = disk.hold('drop')
		const dropped = writes.drop('a')
		await Promise.resolve()
		expect(writes.has('a')).toBe(true)

		go()
		await dropped
		expect(writes.has('a')).toBe(false)
		expect(disk.held.size).toBe(0)
	})

	it('is what another page left, once it is read again', async () => {
		const other = new Writes(disk, () => {})
		await writes.add(write('a'))
		await other.reload()
		await other.drop('a')
		await other.add(write('b'))

		expect(ids(writes)).toEqual(['a'])
		await writes.reload()
		expect(ids(writes)).toEqual(['b'])
	})

	it('is in memory where there is no disk', async () => {
		const w = new Writes(undefined, () => told++)
		await w.add(write('a'))
		await w.reload()
		expect(ids(w)).toEqual(['a'])
		await w.drop('a')
		expect(ids(w)).toEqual([])
	})
})

describe('a refused write', () => {
	it('is kept, with what was said of it, here and on disk', async () => {
		await writes.add({ ...write('a'), meta: { why: 'broken' } })
		await writes.refuse('a', refusal)

		const want = { ...write('a'), meta: { why: 'broken' }, refused: refusal }
		expect(writes.all()).toEqual([want])
		expect(disk.held.get('a')).toEqual(want)
	})

	it('is nothing where it was let go meanwhile', async () => {
		await writes.refuse('a', refusal)
		expect(disk.held.size).toBe(0)
		expect(told).toBe(0)
	})
})

describe('a wait the server asked for', () => {
	const now = Date.UTC(2026, 0, 1)

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'], now })
	})

	it('is the whole queue\'s, and is over when it is over', async () => {
		await writes.hold({ from: now, until: now + 1000 })
		expect(writes.wait(), 'with nothing waiting there is nothing to hold').toBe(0)

		await writes.add(write('a'))
		await writes.hold({ from: now, until: now + 1000 })
		expect(writes.wait()).toBe(1000)

		vi.setSystemTime(now + 400)
		expect(writes.wait()).toBe(600)
		vi.setSystemTime(now + 1000)
		expect(writes.wait()).toBe(0)
	})

	it('is read by another page on the mirror', async () => {
		await writes.add(write('a'))
		await writes.hold({ from: now, until: now + 1000 })

		const other = new Writes(disk, () => {})
		await other.reload()
		expect(other.wait()).toBe(1000)
	})

	it('goes to the next one waiting when the one that has it goes', async () => {
		for (const id of ['a', 'b', 'c']) await writes.add(write(id))
		await writes.refuse('b', refusal)
		await writes.hold({ from: now, until: now + 1000 })
		expect(writes.all()[0]?.held).toBeDefined()

		// Past the refused one, which nobody is about to send.
		await writes.drop('a')
		expect(writes.wait()).toBe(1000)
		expect(writes.all().map((v) => v.held !== undefined)).toEqual([false, true])
		expect(disk.held.get('c')?.held).toBeDefined()
	})

	it('is not handed on once it is over', async () => {
		for (const id of ['a', 'b']) await writes.add(write(id))
		await writes.hold({ from: now, until: now + 1000 })
		vi.setSystemTime(now + 2000)
		await writes.drop('a')
		expect(writes.all()[0]?.held).toBeUndefined()
	})

	it('is no wait on a clock set back to before it', async () => {
		await writes.add(write('a'))
		await writes.hold({ from: now, until: now + 1000 })
		vi.setSystemTime(now - 3_600_000)
		expect(writes.wait()).toBe(0)
	})

	it('is not that of a write that was refused', async () => {
		await writes.add(write('a'))
		await writes.hold({ from: now, until: now + 1000 })
		await writes.refuse('a', refusal)
		expect(writes.wait()).toBe(0)
	})
})

describe('a caller who is done', () => {
	it('has nothing waiting, and keeps nothing more', async () => {
		await writes.add(write('a'))
		writes.clear()

		expect(writes.closed).toBe(true)
		expect(ids(writes)).toEqual([])
		expect(disk.held.size).toBe(0)
		await expect(writes.add(write('b'))).rejects.toThrow(/caller is done/)
		expect(disk.held.size).toBe(0)
	})

	for (const [said, on, f] of [
		['a write being kept', 'put', () => writes.add(write('b'))],
		['a refusal being kept', 'put', () => writes.refuse('a', refusal)],
		['a wait being kept', 'put', () => writes.hold({ from: 0, until: Number.MAX_SAFE_INTEGER })],
		['a read of the mirror', 'load', () => writes.reload()],
	] as const) {
		it(`is not brought back by ${said}`, async () => {
			await writes.add(write('a'))
			const go = disk.hold(on)
			const did = f()
			writes.clear()
			go()
			await did

			expect(ids(writes)).toEqual([])
		})
	}

	it('is done whether or not the disk could be cleared', async () => {
		disk.clear = async () => {
			throw new Error('cleared nothing')
		}
		await writes.add(write('a'))
		writes.clear()
		await Promise.resolve()
		expect(ids(writes)).toEqual([])
	})
})
