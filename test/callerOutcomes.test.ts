import { getEventListeners } from 'node:events'

import { expect, test, vi } from 'vitest'

import { SharedBudget, SharedReadCache } from '../src/index.ts'

// invariants.test.ts checks the accounting across a random sequence. This one
// runs the same kind of sequence against fills and a sizeOf that misbehave, and
// checks what each caller was told as well as what the cache holds.

/** Deterministic PRNG (mulberry32), so a failure is reproducible from its seed. */
function rng(seed: number) {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function tick() {
  return new Promise(resolve => {
    setImmediate(resolve)
  })
}

class SharedReadAborted extends Error {
  name = 'SharedReadAborted'
}
class FillFailed extends Error {
  name = 'FillFailed'
}
class FillThrewBeforeReading extends Error {
  name = 'FillThrewBeforeReading'
}

interface Abortable {
  aborted: boolean
  reason?: unknown
}

const KEYS = ['a', 'b', 'c', 'd']

const valueFor = (key: string) => key.repeat(1 + (key.charCodeAt(0) % 3))

function world(seed: number) {
  const random = rng(seed)
  const pick = <T>(xs: T[]) => xs[Math.floor(random() * xs.length)]!
  const budget = new SharedBudget(12)
  const parked: { land: () => void; fail: () => void }[] = []
  const takeParked = () =>
    parked.splice(Math.floor(random() * parked.length), 1)[0]
  const controllers: AbortController[] = []
  const recentController = () =>
    controllers.length > 0 ? pick(controllers.slice(-6)) : undefined
  const waiting: { signal: AbortSignal; read: Promise<string> }[] = []
  const settled = new WeakSet<Promise<string>>()
  const outstanding: Promise<unknown>[] = []
  const broken: string[] = []
  const hostile = { sizeOf: false }

  const build = (maxSize: number, idleTimeoutMs?: number, shared = true) => {
    const cache = new SharedReadCache<string, string>({
      budget: shared ? budget : undefined,
      maxSize,
      idleTimeoutMs,
      sizeOf: value => {
        const roll = random()
        const key = value.charAt(0)
        if (hostile.sizeOf && roll < 0.05) {
          cache.delete(key)
        } else if (hostile.sizeOf && roll < 0.08) {
          cache.clear()
        } else if (hostile.sizeOf && roll < 0.12) {
          watch(cache.get(key), key)
        }
        if (roll > 0.95) {
          throw new Error('unweighable')
        }
        return roll > 0.92 ? NaN : value.length
      },
      fill: (key, signal) => {
        const onAbort = pick(['reject at once', 'reject late', 'ignore'])
        if (random() < 0.03) {
          throw new FillThrewBeforeReading()
        }
        return new Promise<string>((resolve, reject) => {
          parked.push({
            land: () => {
              if (signal.aborted && onAbort === 'reject late') {
                reject(new SharedReadAborted())
              } else {
                resolve(valueFor(key))
              }
            },
            fail: () => {
              reject(new FillFailed())
            },
          })
          if (onAbort === 'reject at once') {
            signal.addEventListener('abort', () => {
              reject(new SharedReadAborted())
            })
          }
        })
      },
    })
    return cache
  }

  const members = [build(6), build(8, 50)]
  const caches = [...members, build(5, 50, false)]

  function watch(read: Promise<string>, key: string, signal?: Abortable) {
    if (signal instanceof AbortSignal) {
      waiting.push({ signal, read })
    }
    outstanding.push(
      read.then(
        value => {
          settled.add(read)
          if (signal?.aborted) {
            broken.push(`a caller that aborted was handed ${value}`)
          } else if (value !== valueFor(key)) {
            broken.push(`a caller asking for ${key} was handed ${value}`)
          }
        },
        (error: unknown) => {
          settled.add(read)
          // rejected inside get(), before any later abort of the same signal
          if (!(error instanceof FillThrewBeforeReading)) {
            if (signal?.aborted) {
              if (error !== signal.reason) {
                broken.push(`a caller that aborted was told ${String(error)}`)
              }
            } else if (!(error instanceof FillFailed)) {
              broken.push(`a caller still waiting was told ${String(error)}`)
            }
          }
        },
      ),
    )
  }

  const check = (step: number) => {
    const at = `seed ${seed} step ${step}`
    expect(broken, at).toEqual([])
    let held = 0
    let settledMembers = 0
    let onlyLastEntries = true
    for (const cache of caches) {
      const spare = cache.lruSpare(true)
      expect(Number.isFinite(cache.totalSize), at).toBe(true)
      expect(cache.totalSize, at).toBeGreaterThanOrEqual(0)
      if (!spare) {
        expect(cache.totalSize, at).toBe(0)
      } else if (!spare.last) {
        expect(cache.totalSize, at).toBeLessThanOrEqual(cache.maxSize)
      }
      if (members.includes(cache)) {
        held += cache.totalSize
        settledMembers += spare ? 1 : 0
        onlyLastEntries &&= spare?.last !== false
      }
    }
    expect(budget.total, at).toBe(held)
    if (settledMembers > 1 || !onlyLastEntries) {
      expect(budget.total, at).toBeLessThanOrEqual(budget.limit)
    }
  }

  const steps: (() => void)[] = [
    () => {
      const controller = new AbortController()
      controllers.push(controller)
      const key = pick(KEYS)
      watch(pick(caches).get(key, controller.signal), key, controller.signal)
    },
    () => {
      const controller = recentController()
      const key = pick(KEYS)
      watch(pick(caches).get(key, controller?.signal), key, controller?.signal)
    },
    () => {
      const key = pick(KEYS)
      const duck: Abortable = { aborted: false }
      watch(pick(caches).get(key, duck as AbortSignal), key, duck)
      if (random() < 0.5) {
        duck.reason = new Error('the duck gave up')
        duck.aborted = true
      }
    },
    () => {
      recentController()?.abort(random() < 0.5 ? undefined : 'a string reason')
    },
    () => {
      recentController()?.abort()
    },
    () => {
      takeParked()?.land()
    },
    () => {
      takeParked()?.land()
    },
    () => {
      if (random() < 0.4) {
        takeParked()?.fail()
      }
    },
    () => {
      pick(caches).delete(pick(KEYS))
    },
    () => {
      if (random() < 0.15) {
        pick(caches).clear()
      }
    },
    () => {
      void pick(caches)
        .getIfCached(pick(KEYS))
        ?.catch(() => 'not a waiter')
    },
    () => {
      pick(caches).has(pick(KEYS))
    },
    () => {
      pick(caches).maxSize = 1 + Math.floor(random() * 10)
    },
    () => {
      budget.limit = 2 + Math.floor(random() * 14)
    },
    () => {
      vi.advanceTimersByTime(Math.floor(random() * 40))
      pick(caches).sweepIdle()
    },
    () => {
      hostile.sizeOf = random() < 0.5
    },
  ]

  return {
    random,
    pick,
    budget,
    caches,
    parked,
    controllers,
    waiting,
    settled,
    outstanding,
    hostile,
    steps,
    check,
  }
}

test.each(Array.from({ length: 20 }, (_, i) => i + 1))(
  'every caller is told its own outcome, whatever the fills do (seed %i)',
  async seed => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const {
        random,
        pick,
        budget,
        caches,
        parked,
        controllers,
        waiting,
        settled,
        outstanding,
        hostile,
        steps,
        check,
      } = world(seed)

      for (let step = 0; step < 400; step++) {
        pick(steps)()
        check(step)
        if (random() < 0.3) {
          const aborted = waiting.filter(({ signal }) => signal.aborted)
          await tick()
          expect(
            aborted.filter(({ read }) => !settled.has(read)),
            `seed ${seed} step ${step}: callers still waiting after their abort`,
          ).toEqual([])
          check(step)
        }
      }

      hostile.sizeOf = false
      while (parked.length > 0) {
        parked.shift()?.land()
        await tick()
      }
      await Promise.all(outstanding)
      check(400)

      for (const controller of controllers) {
        expect(getEventListeners(controller.signal, 'abort')).toEqual([])
      }
      for (const cache of caches) {
        for (const key of KEYS) {
          expect(cache.waiterCount(key)).toBe(0)
        }
        cache.clear()
        expect(cache.size).toBe(0)
        expect(cache.totalSize).toBe(0)
      }
      expect(budget.total).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  },
)
