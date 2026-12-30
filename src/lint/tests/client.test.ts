import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLintClient } from '../client.js'
import type { LintRequest, LintResponse } from '../types.js'

/** 可编排的假 Worker：记录 postMessage 请求，由测试手动响应 */
class FakeWorker {
  onmessage: ((event: MessageEvent<LintResponse>) => void) | null = null
  onerror: ((event: ErrorEvent) => void) | null = null
  onmessageerror: ((event: MessageEvent) => void) | null = null
  posted: LintRequest[] = []
  terminated = 0

  postMessage(request: LintRequest): void {
    this.posted.push(request)
  }

  terminate(): void {
    this.terminated += 1
  }

  respond(response: LintResponse): void {
    this.onmessage?.({ data: response } as MessageEvent<LintResponse>)
  }

  fail(message: string): void {
    this.onerror?.({ message } as ErrorEvent)
  }
}

const makeClient = () => {
  const worker = new FakeWorker()
  const client = createLintClient({
    workerFactory: () => worker as unknown as Worker,
  })
  return { client, worker }
}

test('client: 同一时刻多次调用只采纳最新结果（新版本优先）', async () => {
  const { client, worker } = makeClient()
  const first = client.lint('<p>1</p>')
  const second = client.lint('<p>2</p>')
  // 两个请求都已发出
  assert.equal(worker.posted.length, 2)
  assert.deepEqual(
    worker.posted.map((r) => r.id),
    [1, 2]
  )
  // 先返回旧请求 1：必须被丢弃为 superseded
  worker.respond({ id: 1, diagnostics: [{ id: 'old' } as never], durationMs: 1 })
  // 再返回新请求 2：采纳
  worker.respond({ id: 2, diagnostics: [], durationMs: 2 })
  const [a, b] = await Promise.all([first, second])
  assert.deepEqual(a, { diagnostics: [], superseded: true })
  assert.equal(b.diagnostics.length, 0)
  assert.equal(b.durationMs, 2)
})

test('client: Worker 返回 stale 标记时也按 superseded 丢弃', async () => {
  const { client, worker } = makeClient()
  const call = client.lint('<p>x</p>')
  worker.respond({ id: 1, stale: true })
  assert.deepEqual(await call, { diagnostics: [], superseded: true })
})

test('client: Worker error 事件使在途请求 reject 且后续调用直接失败', async () => {
  const { client, worker } = makeClient()
  const call = client.lint('<p>x</p>')
  worker.fail('boom')
  await assert.rejects(call, /boom/)
  assert.equal(client.getLastError(), 'boom')
  await assert.rejects(client.lint('<p>y</p>'), /boom/)
})

test('client: 请求级 error 字段 reject（无诊断时）', async () => {
  const { client, worker } = makeClient()
  const call = client.lint('<p>x</p>')
  worker.respond({ id: 1, error: 'wasm exploded' })
  await assert.rejects(call, /wasm exploded/)
})

test('client: 防抖——窗口内多次调用只发最后一个请求，旧调用 superseded', async () => {
  const { client, worker } = makeClient()
  const a = client.lint('<p>a</p>', { debounceMs: 20 })
  const b = client.lint('<p>b</p>', { debounceMs: 20 })
  assert.equal(worker.posted.length, 0)
  assert.deepEqual(await a, { diagnostics: [], superseded: true })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(worker.posted.length, 1)
  assert.equal(worker.posted[0]?.html, '<p>b</p>')
  worker.respond({ id: 1, diagnostics: [] })
  assert.deepEqual(await b, { diagnostics: [] })
})

test('client: cancel 让在途请求立即以 superseded 结束；dispose 终止 Worker', async () => {
  const { client, worker } = makeClient()
  const call = client.lint('<p>x</p>')
  client.cancel()
  assert.deepEqual(await call, { diagnostics: [], superseded: true })
  // 迟到的 Worker 响应被忽略，不抛错
  worker.respond({ id: 1, diagnostics: [] })
  client.dispose()
  assert.equal(worker.terminated, 1)
  assert.equal(client.isStarted(), false)
})

test('client: worker 工厂抛错时给出可读错误', async () => {
  const client = createLintClient({
    workerFactory: () => {
      throw new Error('no worker')
    },
  })
  await assert.rejects(client.lint('<p>x</p>'), /lint worker failed to start: no worker/)
})

test('client: 无效响应被忽略且不会让请求悬挂', async () => {
  const { client, worker } = makeClient()
  const call = client.lint('<p>x</p>')
  worker.respond({ id: -99, diagnostics: [] })
  worker.respond({ id: 1, diagnostics: [{ id: 'html:x:0:1' } as never] })
  const result = await call
  assert.equal(result.diagnostics.length, 1)
})
