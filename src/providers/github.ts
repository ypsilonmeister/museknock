import { Buffer } from 'node:buffer'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { identifier } from '../identifiers.ts'
import { parseJson, verifyHmac, type ProviderDelivery } from '../provider.ts'
import type { WorkerEnv } from '../webhook.ts'

const repositoryEvent = z.object({
  repository: z.object({ full_name: z.string().min(1) }),
  sender: z.object({ login: z.string() }).nullish(),
})
const action = repositoryEvent.extend({ action: z.string().min(1) })
const item = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  html_url: z.string(),
})
const summaries = new Map<string, z.ZodType>(
  Object.entries({
    push: repositoryEvent.extend({
      ref: z.string(),
      before: z.string(),
      after: z.string(),
      compare: z.string().optional(),
    }),
    issues: action.extend({ issue: item }),
    pull_request: action.extend({ pull_request: item.extend({ merged: z.boolean().optional() }) }),
    release: action.extend({
      release: z.object({ tag_name: z.string(), name: z.string().nullish(), html_url: z.string() }),
    }),
    workflow_run: action.extend({
      workflow_run: z.object({
        name: z.string().nullish(),
        status: z.string(),
        conclusion: z.string().nullable(),
        html_url: z.string(),
      }),
    }),
  }),
)
const ping = z.object({ zen: z.string() })

// Registration names of dedicated chats that take a repo's GitHub events
// directly instead of via the job-notification relay chat. Names must match
// the name the destination chat registers under in MuseKnock settings.
// Mirrors ~/workspace/quota-fleet/ops/notification-routing.md.
const directDeliveryChats = new Map<string, string>([
  ['ypsilonmeister/history-sim', 'history-sim'],
  ['ypsilonmeister/clipboard-translator', 'clipboard-translator'],
  ['ypsilonmeister/quota-fleet', 'quota-fleet'],
  ['ypsilonmeister/qf-publish-pilot', 'quota-fleet'],
  ['ypsilonmeister/spartanTypeWeb', 'spartanTypeWeb'],
  ['ypsilonmeister/jinken-card-battle', 'jinken-card-battle'],
  ['ypsilonmeister/card-battle-engine', 'card-battle-engine'],
  ['ypsilonmeister/rag-share', 'home-mcp'],
  ['ypsilonmeister/home-mcp', 'home-mcp'],
  ['ypsilonmeister/number-law-map', 'number-law-map'],
  ['ypsilonmeister/art-architecture-map', 'art-architecture-map'],
  ['ypsilonmeister/music-map', 'music-map'],
  ['ypsilonmeister/philosophy-map', 'philosophy-map'],
  ['ypsilonmeister/linguistics-map', 'linguistics-map'],
  ['ypsilonmeister/design-map', 'design-map'],
  ['ypsilonmeister/ai-map', 'ai-map'],
  ['ypsilonmeister/map-engine', 'map-engine'],
  ['ypsilonmeister/yubi-labo', 'yubi-labo'],
  ['ypsilonmeister/BodyEcho', 'BodyEcho'],
])

// Actions that change nothing a reader acts on (branch pushes, title/body
// edits, label/assignee churn) and intermediate PR states (opened, reopened,
// ready_for_review, converted_to_draft) only spend notification tokens, so
// they are acknowledged without queueing. Terminal transitions stay: closed
// for pull requests, and published for releases.
const ignoredActions = new Map<string, ReadonlySet<string>>([
  [
    'pull_request',
    new Set([
      // Intermediate states (2026-12-28, owner decision to cut the
      // job-notification chat's token spend): only the terminal merged
      // close (and failures/releases) are worth waking an LLM for. The
      // chain publish step already signals PR Ready separately.
      'opened',
      'reopened',
      'ready_for_review',
      'converted_to_draft',
      'synchronize',
      'edited',
      'labeled',
      'unlabeled',
      'assigned',
      'unassigned',
      'review_requested',
      'review_request_removed',
      'auto_merge_enabled',
      'auto_merge_disabled',
      'locked',
      'unlocked',
      'milestoned',
      'demilestoned',
      'enqueued',
      'dequeued',
    ]),
  ],
  ['release', new Set(['edited', 'deleted', 'unpublished'])],
])

export async function github(
  request: Request,
  env: WorkerEnv['Bindings'],
): Promise<ProviderDelivery> {
  const secret = env.GITHUB_WEBHOOK_SECRET
  if (!secret) throw new HTTPException(503, { message: 'Configure GITHUB_WEBHOOK_SECRET first' })
  const signature = /^sha256=([a-f0-9]{64})$/.exec(request.headers.get('X-Hub-Signature-256') ?? '')
  if (!signature) throw new HTTPException(401, { message: 'Missing or invalid GitHub signature' })
  const body = await request.arrayBuffer()
  if (!(await verifyHmac('SHA-256', secret, body, Buffer.from(signature[1], 'hex')))) {
    throw new HTTPException(401, { message: 'Invalid GitHub signature' })
  }

  const type = request.headers.get('X-GitHub-Event') ?? ''
  if (!identifier.test(type)) throw new HTTPException(400, { message: 'Invalid GitHub event type' })
  const payload = parseJson(body)
  const response = new Response(null)
  if (type === 'ping') {
    if (!ping.safeParse(payload).success)
      throw new HTTPException(400, { message: 'Invalid GitHub ping' })
    return { response }
  }
  const schema = summaries.get(type)
  if (!schema) return { response }
  const summary = schema.safeParse(payload)
  if (!summary.success) throw new HTTPException(400, { message: 'Invalid GitHub event payload' })
  const eventAction = (summary.data as { action?: string }).action
  if (eventAction && ignoredActions.get(type)?.has(eventAction)) return { response }
  const githubDeliveryId = request.headers.get('X-GitHub-Delivery')?.toLowerCase()
  if (githubDeliveryId !== undefined && !z.guid().safeParse(githubDeliveryId).success) {
    throw new HTTPException(400, { message: 'Invalid GitHub delivery ID' })
  }
  // GitHub signs only the body. Changing a delivery ID on a replay must not create another event.
  const key = Buffer.from(await crypto.subtle.digest('SHA-256', body)).toString('hex')
  // Direct delivery (step 3 of the notification token cut, 2026-12-29):
  // events for a repo with a dedicated chat carry that chat's registration
  // name. The store falls back to the active relay chat until the named
  // chat is registered, so this map can be filled in ahead of registration.
  const repoName = (summary.data as { repository?: { full_name?: string } })
    .repository?.full_name
  const targetChat = repoName ? directDeliveryChats.get(repoName) : undefined
  return { events: [{ key, type, text: JSON.stringify(summary.data), githubDeliveryId, targetChat }], response }
}
