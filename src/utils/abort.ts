/**
 * Cancellation and deadline helpers shared by every provider client.
 *
 * These were private to `semanticScholarClient`, so Crossref and INSPIRE ran
 * with no deadline at all: a hung connection blocked the update queue
 * indefinitely -- and because the queue is serialized, one stalled request
 * stalled every subsequent item until Zotero restarted.
 *
 * **The abort primitives are not always real.** On Firefox 140 Zotero only
 * creates a hidden DOM window on macOS, so the bootstrap bridge harvests
 * `AbortController` and `DOMException` and installs *throwing stubs* when it
 * cannot. `typeof AbortController === 'function'` is true for those stubs, so
 * capability must come from the bridge's report, not a typeof probe. Semantic
 * Scholar is dropped entirely in that mode, but Crossref and INSPIRE keep
 * working -- so anything they depend on must degrade rather than throw.
 *
 * Keep this module free of runtime Zotero dependencies.
 */

import { cancellation, type WorkScope } from './work.ts'

/** A timeout signal plus the disposer that stops its timer. */
export interface TimeoutSignal {
  signal: AbortSignal
  /**
   * Clear the pending timer. Must be called once the request settles: the
   * previous inline implementation never did, leaking one timer per request
   * that fired long after the response had arrived.
   */
  dispose: () => void
}

/**
 * A timeout signal built from `setTimeout`.
 *
 * `AbortSignal.timeout` is `Exposed=(Window,Worker)` and therefore absent from
 * the plugin's sandbox realm, so it cannot be used here.
 */
export function createTimeoutSignal(ms: number): TimeoutSignal {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new DOMException('The operation timed out', 'TimeoutError'))
  }, ms)
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer)
    },
  }
}

export function combineAbortSignals(signals: AbortSignal[]): AbortSignal {
  return AbortSignal.any(signals)
}

/** Sleep that rejects with `AbortError` as soon as `signal` aborts. */
export function interruptibleSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export interface DeadlineOptions {
  timeoutMs: number
  /** Aborted on plugin shutdown, when the runtime supports it. */
  shutdownSignal?: AbortSignal
  /**
   * Whether the runtime's abort primitives were verified by the bootstrap
   * bridge. When false, the request cannot be cancelled and the deadline only
   * releases the caller.
   */
  canAbort: boolean
  fetchImpl?: typeof fetch
  scope?: WorkScope
}

/** The deadline includes consuming the body. A stalled body must release the worker even without native abort. */
export function fetchWithDeadline(
  url: string,
  init: RequestInit | undefined,
  options: DeadlineOptions,
): Promise<Response>
export function fetchWithDeadline<T>(
  url: string,
  init: RequestInit | undefined,
  options: DeadlineOptions,
  consume: (response: Response) => Promise<T>,
): Promise<T>
export async function fetchWithDeadline<T>(
  url: string,
  init: RequestInit | undefined,
  options: DeadlineOptions,
  consume?: (response: Response) => Promise<T>,
): Promise<T | Response> {
  const { scope, timeoutMs, shutdownSignal, canAbort } = options
  scope?.check()
  const controller = canAbort ? new AbortController() : undefined
  const end = Promise.withResolvers<never>()
  function stop(reason: Error) {
    end.reject(reason)
    controller?.abort(reason)
  }
  const onStop = () => stop(cancellation())
  const unsubscribe = scope?.subscribe(onStop)
  const signals = [shutdownSignal, init?.signal].filter((s): s is AbortSignal => !!s)
  const timer = setTimeout(() => {
    const error = new Error('Request timed out after ' + timeoutMs + 'ms')
    error.name = 'TimeoutError'
    stop(error)
  }, timeoutMs)
  try {
    for (const signal of signals) {
      if (signal.aborted) throw cancellation()
      signal.addEventListener('abort', onStop, { once: true })
    }
    const request = async () => {
      const response = await (options.fetchImpl ?? fetch)(
        url,
        controller ? { ...init, signal: controller.signal } : init,
      )
      scope?.check()
      return consume ? consume(response) : response
    }
    // Race observes a late rejection even if the native transport cannot be aborted.
    return await Promise.race([request(), end.promise])
  } finally {
    clearTimeout(timer)
    unsubscribe?.()
    for (const signal of signals) signal.removeEventListener('abort', onStop)
  }
}
