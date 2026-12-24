import assert from 'node:assert/strict'
import { test } from 'node:test'

import { fetchWithDeadline } from '../src/utils/abort.ts'
import { describeUpdateError } from '../src/utils/errors.ts'
import { WorkScope } from '../src/utils/work.ts'

test('per-item work serializes through saves, releases on failure, and leaves other IDs independent', async () => {
  const work = new WorkScope()
  const save = Promise.withResolvers<void>()
  const log: number[] = []
  const first = work.forItem(1, async () => {
    log.push(1)
    await save.promise
    throw new Error('save failed')
  })
  const second = work.forItem(1, async () => log.push(2))
  await work.forItem(3, async () => log.push(3))
  assert.deepEqual(log, [1, 3])
  save.resolve()
  await assert.rejects(first, /save failed/)
  await second
  assert.deepEqual(log, [1, 3, 2])
})

test('shutdown drops waiters, releases pacing waits, and leaves an already-started save alone', async () => {
  const work = new WorkScope()
  const save = Promise.withResolvers<void>()
  const first = work.forItem(42, () => save.promise)
  const blocked = work.forItem(42, async () => assert.fail('queued operation started'))
  const pacing = work.sleep(60000)
  work.stop()
  await Promise.all([blocked, pacing, work.sleep(5)].map((p) => assert.rejects(p, { name: 'AbortError' })))
  save.resolve()
  await first
})

for (const canAbort of [false, true]) {
  test(`one deadline includes a stalled body (abort support ${canAbort})`, async () => {
    const body = Promise.withResolvers<string>()
    let observed: AbortSignal | null | undefined
    await assert.rejects(
      fetchWithDeadline(
        'https://example.invalid/',
        undefined,
        {
          timeoutMs: 20,
          canAbort,
          fetchImpl: async (_, init) => {
            observed = init?.signal
            return new Response('ok')
          },
        },
        () => body.promise,
      ),
      { name: 'TimeoutError' },
    )
    assert.equal(observed?.aborted, canAbort ? true : undefined)
    body.reject(new Error('late body failure'))
  })

  test(`cancelling a body prevents retries (abort support ${canAbort})`, async () => {
    const scope = new WorkScope()
    const entered = Promise.withResolvers<void>()
    let calls = 0
    const options = {
      scope,
      timeoutMs: 60000,
      canAbort,
      fetchImpl: async () => {
        calls++
        return new Response('ok')
      },
    }
    const request = fetchWithDeadline('https://example.invalid/', undefined, options, () => {
      entered.resolve()
      return new Promise<void>(() => {})
    })
    await entered.promise
    scope.stop()
    await assert.rejects(request, { name: 'AbortError' })
    await assert.rejects(fetchWithDeadline('https://example.invalid/', undefined, options), { name: 'AbortError' })
    assert.equal(calls, 1)
  })
}

test('update diagnostics report the error and bundle location without request or item details', () => {
  const error = { name: 'TypeError', message: 'sensitive text', stack: 'now@file:///private/citationtally.js:12:8\n' }
  assert.equal(describeUpdateError(error), 'TypeError at citationtally.js:12:8')
  assert.equal(describeUpdateError('unexpected payload'), 'Error')
})
