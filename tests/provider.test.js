import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Hono } from 'hono'
import { registerProvider } from '../src/provider.ts'

test('LINE sends a multi-event webhook to Inbox in one batch RPC', async () => {
  const app = new Hono()
  const events = ['one', 'two', 'three'].map((key) => ({ key, type: 'message', text: key }))
  const enqueue = test.mock.fn(() => ({ id: 'receipt', state: 'queued', duplicate: false }))
  const enqueueBatch = test.mock.fn(() => 'accepted')
  const env = { INBOX: { getByName: () => ({ enqueue, enqueueBatch }) } }
  registerProvider(app, 'line', async () => ({ events, response: new Response() }))

  const response = await app.request('/v1/hooks/line', { method: 'POST' }, env)
  assert.equal(response.status, 200)
  assert.equal(enqueue.mock.callCount(), 0)
  assert.deepEqual(enqueueBatch.mock.calls.map(({ arguments: args }) => args), [['line', events]])
})
