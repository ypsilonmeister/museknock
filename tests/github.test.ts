import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { z } from 'zod'
import { connect } from './mcp-client.ts'
import { openSettings } from './settings-client.ts'
import { startConfiguredWorker, startWorker } from './worker.ts'

const secret = 'github-webhook-test-secret'
const repository = { full_name: 'example/project' }
const issue = { number: 1, title: '桜', html_url: 'https://github.com/example/project/issues/1' }

function post(origin: URL, event: string, body: string, signed = body, deliveryId: string = randomUUID()) {
  return fetch(new URL('/v1/hooks/github', origin), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-GitHub-Event': event,
      'X-GitHub-Delivery': deliveryId,
      'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', secret).update(signed).digest('hex'),
    },
    body,
  })
}

test('GitHub authenticates the exact payload before acknowledging a ping or parsing events', async (t) => {
  const worker = await startWorker(undefined, {
    GITHUB_WEBHOOK_SECRET: secret,
  })
  t.after(() => worker.close())
  const ping = JSON.stringify({ zen: 'Keep it logically awesome.', hook_id: 123, hook: {} })
  const pingResponse = await post(worker.url, 'ping', ping)
  assert.equal(pingResponse.status, 200)
  assert.equal(await pingResponse.text(), '')
  assert.equal((await post(worker.url, 'ping', ping, ping + ' ')).status, 401)
  assert.equal((await post(worker.url, 'issues', '{')).status, 400)
  assert.equal(
    (
      await fetch(new URL('/v1/hooks/github', worker.url), {
        method: 'POST',
        headers: { Authorization: 'Bearer HOOK_TOKEN-test' },
        body: ping,
      })
    ).status,
    401,
  )
  const issues = JSON.stringify({ repository, action: 'opened', issue })
  assert.equal((await post(worker.url, 'issues', issues)).status, 503)
  assert.equal((await post(worker.url, 'pull_request', issues)).status, 400)
  assert.equal(
    (await post(worker.url, 'star', JSON.stringify({ action: 'created', repository }))).status,
    200,
  )
})

test('GitHub queues supported repository events with bounded summaries and deduplicates signed bodies', async (t) => {
  const worker = await startConfiguredWorker(undefined, { GITHUB_WEBHOOK_SECRET: secret })
  t.after(() => worker.close())
  const details = 'private content '.repeat(4000)
  const events = [
    [
      'push',
      {
        repository,
        ref: 'refs/heads/main',
        before: 'a'.repeat(40),
        after: 'b'.repeat(40),
        commits: [{ message: details }],
      },
    ],
    ['issues', { repository, action: 'opened', issue: { ...issue, body: details } }],
    // 'closed' (not 'opened'): intermediate PR states are filtered upstream
    // since 2026-12-28 and would not count toward the intake limit.
    ['pull_request', { repository, action: 'closed', pull_request: { ...issue, body: details, merged: false } }],
    [
      'release',
      {
        repository,
        action: 'published',
        release: {
          tag_name: 'v1',
          name: null,
          html_url: 'https://github.com/example/project/releases/tag/v1',
          body: details,
        },
      },
    ],
    [
      'workflow_run',
      {
        repository,
        action: 'completed',
        workflow_run: {
          name: 'Build',
          status: 'completed',
          conclusion: 'success',
          html_url: 'https://github.com/example/project/actions/runs/1',
        },
      },
    ],
  ] as const
  for (const [event, payload] of events) {
    assert.equal((await post(worker.url, event, JSON.stringify(payload))).status, 200, event)
  }
  const nextIssue = (n: number) =>
    JSON.stringify({ repository, action: 'opened', issue: { ...issue, number: n } })
  for (let n = 2; n <= 6; n++)
    assert.equal((await post(worker.url, 'issues', nextIssue(n))).status, 200)
  assert.equal((await post(worker.url, 'issues', nextIssue(6))).status, 200)
  const limited = await post(worker.url, 'issues', nextIssue(7))
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get('Retry-After'), '60')
})

test('GitHub receipts resolve by delivery ID for queued, duplicate and suppressed events', async (t) => {
  const worker = await startConfiguredWorker(undefined, { GITHUB_WEBHOOK_SECRET: secret })
  t.after(() => worker.close())
  const url = new URL('/mcp', worker.url)
  const reader = await connect(url, 'MCP_TOKEN-test')
  const admin = await connect(url, 'MCP_ADMIN_TOKEN-test')
  t.after(() => Promise.all([reader.close(), admin.close()]))
  const status = (args: Record<string, string>) =>
    reader.callTool({ name: 'get_delivery_status', arguments: args })
  const delivery = z.object({ id: z.uuid(), source: z.literal('github'), state: z.string() })
  const lookup = async (args: Record<string, string>) => {
    const result = await status(args)
    assert.equal(result.isError ?? false, false)
    return delivery.passthrough().parse(result.structuredContent)
  }

  const body = JSON.stringify({ repository, action: 'opened', issue })
  const githubDeliveryId = randomUUID()
  const first = await post(worker.url, 'issues', body, body, githubDeliveryId)
  assert.equal(first.status, 200)
  const receipt = await first.json()
  assert.equal(receipt.duplicate, false)
  const byReceipt = await lookup({ id: receipt.id })
  assert.deepEqual(
    await lookup({ githubDeliveryId: githubDeliveryId.toUpperCase() }),
    byReceipt,
  )

  const alias = randomUUID()
  for (const deliveryId of [githubDeliveryId, alias]) {
    const retry = await post(worker.url, 'issues', body, body, deliveryId)
    assert.equal(retry.status, 200)
    const retryReceipt = await retry.json()
    assert.equal(retryReceipt.id, receipt.id)
    assert.equal(retryReceipt.duplicate, true)
    assert.equal((await lookup({ githubDeliveryId: deliveryId })).id, receipt.id)
  }

  const nextBody = JSON.stringify({ repository, action: 'closed', issue })
  assert.equal((await post(worker.url, 'issues', nextBody, nextBody, githubDeliveryId)).status, 409)
  assert.equal((await lookup({ githubDeliveryId })).id, receipt.id)
  assert.equal((await status({})).isError, true)
  assert.equal((await status({ id: receipt.id, githubDeliveryId })).isError, true)

  const settings = await openSettings(worker.url, admin)
  assert.equal((await settings.pause('github', true)).status, 303)
  const suppressedId = randomUUID()
  assert.equal((await post(worker.url, 'issues', nextBody, nextBody + ' ', suppressedId)).status, 401)
  assert.equal((await status({ githubDeliveryId: suppressedId })).isError, true)
  const suppressed = await post(worker.url, 'issues', nextBody, nextBody, suppressedId)
  assert.equal(suppressed.status, 200)
  const suppressedReceipt = await suppressed.json()
  assert.equal(suppressedReceipt.state, 'suppressed')
  assert.equal(suppressedReceipt.duplicate, false)
  const suppressedStatus = await lookup({ githubDeliveryId: suppressedId })
  assert.equal(suppressedStatus.id, suppressedReceipt.id)
  assert.equal(suppressedStatus.state, 'suppressed')
})

test('GitHub limits delivery IDs per receipt and preserves registered IDs', async (t) => {
  const worker = await startConfiguredWorker(undefined, { GITHUB_WEBHOOK_SECRET: secret })
  t.after(() => worker.close())
  const reader = await connect(new URL('/mcp', worker.url), 'MCP_TOKEN-test')
  t.after(() => reader.close())
  const status = (githubDeliveryId: string) =>
    reader.callTool({ name: 'get_delivery_status', arguments: { githubDeliveryId } })

  const body = JSON.stringify({ repository, action: 'opened', issue })
  const registered = Array.from({ length: 10 }, () => randomUUID())
  const first = await post(worker.url, 'issues', body, body, registered[0])
  assert.equal(first.status, 200)
  const { id } = await first.json()
  for (const deliveryId of registered.slice(1)) {
    const response = await post(worker.url, 'issues', body, body, deliveryId)
    assert.equal(response.status, 200)
    assert.equal((await response.json()).id, id)
  }

  const overflow = randomUUID()
  assert.equal((await post(worker.url, 'issues', body, body, overflow)).status, 422)
  assert.equal((await status(overflow)).isError, true)
  for (const deliveryId of registered) {
    const redelivery = await post(worker.url, 'issues', body, body, deliveryId)
    assert.equal(redelivery.status, 200)
    assert.equal((await redelivery.json()).duplicate, true)
    assert.equal(z.object({ id: z.uuid() }).parse((await status(deliveryId)).structuredContent).id, id)
  }
})

test('GitHub requires a configured webhook secret', async (t) => {
  const worker = await startConfiguredWorker()
  t.after(() => worker.close())
  assert.equal((await post(worker.url, 'ping', '{}')).status, 503)
})

test('GitHub redelivery recovers missing ingress but does not reopen a suppressed event', async (t) => {
  const worker = await startWorker(undefined, { GITHUB_WEBHOOK_SECRET: secret })
  t.after(() => worker.close())
  const deliveryId = randomUUID()
  const body = JSON.stringify({ repository, action: 'opened', issue })

  const rejected = await post(worker.url, 'issues', body, body, deliveryId)
  assert.equal(rejected.status, 503)
  assert.equal(await rejected.text(), 'Register a destination side chat first')
  assert.deepEqual(await worker.storedEvents(), [])

  await worker.setFixtureChat('local-vm')
  const accepted = await post(worker.url, 'issues', body, body, deliveryId)
  assert.equal(accepted.status, 200)
  const receipt = z.object({ id: z.uuid(), state: z.string(), duplicate: z.boolean() })
  const acceptedReceipt = receipt.parse(await accepted.json())
  assert.equal(acceptedReceipt.state, 'queued')
  assert.equal(acceptedReceipt.duplicate, false)
  assert.deepEqual((await worker.storedEvents()).map(({ state }) => state), ['queued'])

  const admin = await connect(new URL('/mcp', worker.url), 'MCP_ADMIN_TOKEN-test')
  t.after(() => admin.close())
  const settings = await openSettings(worker.url, admin)
  assert.equal((await settings.pause('github', true)).status, 303)
  const suppressed = await worker.storedEvents()
  assert.deepEqual(suppressed.map(({ state, text }) => ({ state, text })), [
    { state: 'suppressed', text: '' },
  ])

  assert.equal((await settings.pause('github', false)).status, 303)
  const redelivery = await post(worker.url, 'issues', body, body, deliveryId)
  assert.equal(redelivery.status, 200)
  assert.deepEqual(receipt.parse(await redelivery.json()), {
    id: acceptedReceipt.id,
    state: 'suppressed',
    duplicate: true,
  })
  assert.deepEqual(await worker.storedEvents(), suppressed)
})

test('GitHub acknowledges noisy pull request and release actions without queueing them', async (t) => {
  const worker = await startConfiguredWorker(undefined, { GITHUB_WEBHOOK_SECRET: secret })
  t.after(() => worker.close())
  for (const action of ['synchronize', 'edited', 'labeled']) {
    const payload = JSON.stringify({ repository, action, pull_request: issue })
    assert.equal((await post(worker.url, 'pull_request', payload)).status, 200, action)
  }
  const release = {
    tag_name: 'v1',
    name: null,
    html_url: 'https://github.com/example/project/releases/tag/v1',
  }
  const editedRelease = JSON.stringify({ repository, action: 'edited', release })
  assert.equal((await post(worker.url, 'release', editedRelease)).status, 200)
  assert.deepEqual(await worker.storedEvents(), [])
  // Intermediate PR states are acknowledged but not queued (2026-12-28:
  // only terminal transitions are worth waking the notification chat for).
  for (const action of ['opened', 'ready_for_review']) {
    const payload = JSON.stringify({
      repository,
      action,
      pull_request: { ...issue, number: action.length, merged: false },
    })
    assert.equal((await post(worker.url, 'pull_request', payload)).status, 200, action)
  }
  assert.deepEqual(await worker.storedEvents(), [])
  const payload = JSON.stringify({
    repository,
    action: 'closed',
    pull_request: { ...issue, number: 6, merged: true },
  })
  assert.equal((await post(worker.url, 'pull_request', payload)).status, 200, 'closed')
  const stored = await worker.storedEvents()
  assert.equal(stored.length, 1)
  assert.ok(stored.every((event) => event.type === 'pull_request'))
})
