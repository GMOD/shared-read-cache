# @gmod/shared-read-cache

[![NPM version](https://img.shields.io/npm/v/@gmod/shared-read-cache.svg?style=flat-square)](https://npmjs.org/package/@gmod/shared-read-cache)
![Build Status](https://img.shields.io/github/actions/workflow/status/GMOD/shared-read-cache/publish.yml?branch=main)

A cache for async reads that several callers want at once. Callers asking for
the same key share one read, and the read is cancelled only once all of them
have aborted.

<img src="docs/img/sharing.svg" alt="When one of two callers aborts, the read continues and the other caller gets the value. When both callers abort, the read is cancelled." width="830">

A cache that runs each read under its first caller's `AbortSignal` has a bug:
when that caller aborts, every other caller waiting on the read gets the abort
too. In a genome browser, panning away from one block then fails the neighboring
blocks that are still in view. This package runs each read under a separate
signal instead.

## Install

```sh
npm install @gmod/shared-read-cache
```

## Usage

```js
import { SharedReadCache } from '@gmod/shared-read-cache'

const cache = new SharedReadCache({
  fill: async (url, signal) => {
    const response = await fetch(url, { signal })
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} fetching ${url}`)
    }
    return new Uint8Array(await response.arrayBuffer())
  },
})

const controller = new AbortController()
const bytes = await cache.get('https://example.com/data', controller.signal)
```

`fill` does the read. Pass on the `signal` it receives, so that the read stops
when nobody wants it. A key that is not a string or number also needs a
`cacheKey` function that turns it into a string.

- **A caller that aborts gets its rejection at once,** while the read continues
  for the others.
- **A caller that passes no signal keeps the read running,** even if every other
  caller aborts.
- **A failed read is not cached.** The next `get` for that key reads again.

## Limiting memory

By default the cache keeps every value. For large values or a long-lived cache,
set a limit and an idle timeout:

```js
const cache = new SharedReadCache({
  fill,
  sizeOf: bytes => bytes.byteLength,
  maxSize: 1024 * 2 ** 20, // 1 GiB
  idleTimeoutMs: 180_000, // 3 minutes
})
```

| option          | effect                                                                       |
| --------------- | ---------------------------------------------------------------------------- |
| `sizeOf`        | gives the size of a value; without it, every value counts as 1               |
| `maxSize`       | drops the least recently used values when the total size goes over the limit |
| `idleTimeoutMs` | drops a value that nothing has read for this long                            |
| `budget`        | shares one limit between several caches                                      |

- **Set `maxSize` larger than the values one operation reads,** such as drawing
  one view. Below that, the cache drops each value before the next operation can
  reuse it.
- **`maxSize` limits what the cache keeps.** It does not limit reads in
  progress, and the cache always keeps the most recently requested value, even
  one larger than `maxSize`.
- **`idleTimeoutMs` frees memory while nothing is happening.** The cache checks
  `maxSize` when a read finishes or when you change it, so an idle cache would
  otherwise stay at the size it reached.

### One limit for several caches

An app that opens a cache per file can give them all one `SharedBudget`, which
drops the least recently used value across all of them:

```js
import { SharedBudget, SharedReadCache } from '@gmod/shared-read-cache'

const budget = new SharedBudget(1024 * 2 ** 20)
const sizeOf = bytes => bytes.byteLength
const cacheA = new SharedReadCache({ budget, sizeOf, fill: readFileA })
const cacheB = new SharedReadCache({ budget, sizeOf, fill: readFileB })
```

Every cache on a budget must measure size in the same unit. The caches need no
cleanup: one that is no longer referenced is garbage-collected and leaves the
budget.

## Documentation

- [docs/api.md](docs/api.md): every option and method
- [docs/dataflow.md](docs/dataflow.md): how one `get()` works, and how aborts
  are handled
- [docs/memory.md](docs/memory.md): how values leave the cache, with
  measurements
- [docs/consumers.md](docs/consumers.md): the GMOD packages that use this one,
  and what each caches

[@gmod/range-cache-filehandle](https://github.com/GMOD/range-cache-filehandle)
works one level lower, and caches the byte ranges a parser reads over HTTP.

## Replaces `@gmod/abortable-promise-cache`

This package fixes two problems in the older one:

- A caller that aborted was not told until the shared read finished.
- The listener on a caller's signal was never removed, so a long-lived signal
  collected one for every read it joined.

## License

MIT
