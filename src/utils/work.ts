/** Works even when the plugin sandbox has no abort primitives. */
export class WorkScope {
  private stopped = false
  private readonly listeners = new Set<() => void>()
  private readonly tails = new Map<number, Promise<void>>()

  stop() {
    this.stopped = true
    for (const cancel of this.listeners) cancel()
    this.listeners.clear()
    this.tails.clear()
  }

  check() {
    if (this.stopped) throw cancellation()
  }

  subscribe(cancel: () => void) {
    this.check()
    this.listeners.add(cancel)
    return () => this.listeners.delete(cancel)
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const unsubscribe = this.subscribe(() => {
        clearTimeout(timer)
        reject(cancellation())
      })
      const timer = setTimeout(() => {
        unsubscribe()
        resolve()
      }, ms)
    })
  }

  /** Serialize complete updates of one item without blocking other IDs. */
  async forItem<T>(id: number, run: () => Promise<T>): Promise<T> {
    this.check()
    const previous = this.tails.get(id)
    const { promise, resolve } = Promise.withResolvers<void>()
    this.tails.set(id, promise)
    try {
      if (previous) {
        const stopped = Promise.withResolvers<never>()
        const unsubscribe = this.subscribe(() => stopped.reject(cancellation()))
        try {
          await Promise.race([previous, stopped.promise])
        } finally {
          unsubscribe()
        }
      }
      this.check()
      return await run()
    } finally {
      resolve()
      if (this.tails.get(id) === promise) this.tails.delete(id)
    }
  }
}

export function cancellation() {
  const error = new Error('Plugin shutting down')
  error.name = 'AbortError'
  return error
}
