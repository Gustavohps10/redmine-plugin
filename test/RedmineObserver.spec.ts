import { type AddonContext, Either } from '@rastrokit/sdk'
import { describe, expect, it, vi } from 'vitest'

import { RedmineClient } from '../src/client/RedmineClient'
import { readRedmineActivity, readRedmineTimeline } from '../src/observer'
import user from './fixtures/user.json'
import { MockHttpClient } from './helpers/MockHttpClient'

const accountUrl = 'https://redmine.test'
const day = '2026-12-09'
const start = new Date(`${day}T00:00:00Z`)
const end = new Date('2026-12-10T00:00:00Z')

function feedEntry(
  path: string,
  updated: string,
  content = '',
  title = 'Tarefa de teste',
) {
  return `<entry><id>${accountUrl}${path}</id><updated>${updated}</updated><title>${title}</title><content type="html">${content}</content></entry>`
}

function prepare(version: string) {
  const http = new MockHttpClient()
  http.setRoute('GET', '/users/current.json', 200, user)
  http.setRoute(
    'GET',
    'activity.atom',
    200,
    `<feed>
      ${feedEntry('/issues/42', `${day}T13:00:00Z`)}
      ${feedEntry('/issues/42#change-7', `${day}T13:05:00Z`, 'Comentário de teste')}
      ${feedEntry('/issues/42#change-7', `${day}T13:05:00Z`, 'Comentário de teste')}
      ${feedEntry('/issues/43#change-8', `${day}T13:06:00Z`, '', 'Tarefa #43 (Em revisão): Revisar testes')}
      ${feedEntry('/issues/42#change-9', `${day}T13:07:00Z`, 'Comentário de teste', 'Projeto (ERP) - Bug #42 (Aguardando Teste): Ajustar validação (ERP)')}
      ${feedEntry('/issues/99', '2026-12-08T23:00:00Z')}
    </feed>`,
  )
  http.setRoute('GET', '/time_entries.json', 200, {
    offset: 0,
    limit: 100,
    total_count: 1,
    time_entries: [
      {
        id: 55,
        issue: { id: 42 },
        project: { id: 2, name: 'Projeto' },
        user: { id: 1, name: 'Pessoa' },
        activity: { id: 1, name: 'Trabalho' },
        hours: 1.5,
        spent_on: '2026-12-08',
        created_on: `${day}T14:00:00Z`,
        updated_on: `${day}T14:00:00Z`,
      },
    ],
  })
  const client = new RedmineClient(http, {
    apiUrl: accountUrl,
    apiKey: 'test-rest',
    atomKey: 'test-atom',
    version,
  })
  return { http, client }
}

describe('Redmine observer', () => {
  it('captures the day in bulk with titles from the feed and no per-event requests', async () => {
    const { http, client } = prepare('6.0')
    const result = await readRedmineActivity(
      client,
      'connection',
      day,
      start,
      end,
    )

    expect(result.isSuccess()).toBe(true)
    if (result.isFailure()) return
    expect(result.success.map((item) => item.title)).toEqual([
      'Criou a tarefa #42',
      'Nota no histórico da tarefa #42',
      'Mudou o status da tarefa #43',
      'Mudou o status da tarefa #42',
      'Registrou horas em #42',
    ])
    expect(result.success.map((item) => item.eventGroup?.id)).toEqual([
      'issue-created',
      'issue-note',
      'status-changed',
      'status-changed',
      'time-logged',
    ])
    const note = result.success.find((item) =>
      item.itemId.endsWith(':journal:7'),
    )
    expect(note?.metadata).toMatchObject({
      eventType: 'issue_journal_entry',
      hasNote: true,
      summary: 'History entry with a note for issue #42.',
    })
    expect(note?.metadata).not.toHaveProperty('newStatus')

    const status = result.success.find((item) =>
      item.itemId.endsWith(':journal:8'),
    )
    expect(status).toMatchObject({
      subtitle: 'Novo status: Em revisão · Revisar testes',
      metadata: { eventType: 'issue_journal_entry', newStatus: 'Em revisão' },
    })
    expect(status?.metadata).not.toHaveProperty('hasNote')

    expect(
      result.success.find((item) => item.itemId.endsWith(':journal:9')),
    ).toMatchObject({
      subtitle:
        'Com nota no histórico · Novo status: Aguardando Teste · Ajustar validação (ERP)',
      metadata: {
        issueId: '42',
        journalId: '9',
        eventType: 'issue_journal_entry',
        hasNote: true,
        newStatus: 'Aguardando Teste',
        summary:
          'Changed the status of issue #42 to "Aguardando Teste". The history entry includes a note.',
      },
    })
    expect(
      http
        .getRequestHistory()
        .map(({ method, url }) => `${method} ${url}`)
        .sort(),
    ).toEqual([
      'GET /time_entries.json',
      'GET /users/current.json',
      'GET activity.atom',
    ])
    expect(
      result.success.every(
        (item) => item.startedAt === item.endedAt && item.durationSeconds === 0,
      ),
    ).toBe(true)
    expect(
      result.success.find((item) => item.itemId.endsWith(':55'))?.metadata,
    ).toMatchObject({
      reportedSeconds: 5400,
      spentOn: '2026-12-08',
    })
  })

  it('does not attribute the act of logging time to the credited user in Redmine 3.4', async () => {
    const { client } = prepare('3.4')
    const result = await readRedmineActivity(
      client,
      'connection',
      day,
      start,
      end,
    )

    expect(result.isSuccess()).toBe(true)
    if (result.isFailure()) return
    expect(result.success.map((item) => item.title)).toContain(
      'Horas registradas em seu nome em #42',
    )
  })
})

describe('readRedmineTimeline', () => {
  it('returns empty items when scope is not workspace', async () => {
    const listConnections = vi.fn()
    const context = {
      core: { connections: { list: listConnections } },
    } as unknown as AddonContext

    const result = await readRedmineTimeline(context, {
      scope: { kind: 'addon' },
      date: day,
    })

    expect(result.isSuccess()).toBe(true)
    if (result.isFailure()) return
    expect(result.success.items).toEqual([])
    expect(listConnections).not.toHaveBeenCalled()
  })

  it('returns validation error for invalid date format', async () => {
    const context = {
      core: { connections: { list: vi.fn() } },
    } as unknown as AddonContext

    const result = await readRedmineTimeline(context, {
      scope: { kind: 'workspace', workspaceId: 'ws-1' },
      date: 'invalid-date',
    })

    expect(result.isFailure()).toBe(true)
    if (result.isSuccess()) return
    expect(result.failure.messageKey).toBe('REDMINE_OBSERVER_INVALID_DATE')
  })

  it('returns validation error when connection credentials are incomplete or blank', async () => {
    const context = {
      core: {
        connections: {
          list: vi.fn(async () =>
            Either.success([
              {
                connectionInstanceId: 'conn-1',
                status: 'connected',
              },
            ]),
          ),
          withCredentials: vi.fn(async (scope, callback) => {
            expect(scope.connectionInstanceId).toBe('conn-1')
            return callback(
              { apiKey: 'test-rest', atomKey: '   ' },
              { apiUrl: accountUrl },
            )
          }),
        },
      },
    } as unknown as AddonContext

    const result = await readRedmineTimeline(context, {
      scope: { kind: 'workspace', workspaceId: 'ws-1' },
      date: day,
    })

    expect(result.isFailure()).toBe(true)
    if (result.isSuccess()) return
    expect(result.failure.messageKey).toBe(
      'REDMINE_OBSERVER_CONNECTION_INCOMPLETE',
    )
  })

  it('skips disconnected connections and sorts items across connected instances', async () => {
    const { http } = prepare('6.0')
    const withCredentials = vi.fn(async (scope, callback) => {
      expect(scope.connectionInstanceId).toBe('conn-on')
      return callback(
        { apiKey: 'test-rest', atomKey: 'test-atom' },
        { apiUrl: accountUrl, redmineVersion: '6.0' },
      )
    })
    const context = {
      http,
      core: {
        connections: {
          list: vi.fn(async () =>
            Either.success([
              { connectionInstanceId: 'conn-off', status: 'disconnected' },
              { connectionInstanceId: 'conn-on', status: 'connected' },
            ]),
          ),
          withCredentials,
        },
      },
    } as unknown as AddonContext

    const result = await readRedmineTimeline(context, {
      scope: { kind: 'workspace', workspaceId: 'ws-1' },
      date: day,
    })

    expect(result.isSuccess()).toBe(true)
    if (result.isFailure()) return
    expect(withCredentials).toHaveBeenCalledTimes(1)
    expect(result.success.items.length).toBeGreaterThan(0)
    const timestamps = result.success.items.map((item) => item.startedAt)
    expect(timestamps).toEqual([...timestamps].sort())
  })

  it('caches readRedmineTimeline results for 5 minutes per connection and date', async () => {
    const { http } = prepare('6.0')
    const withCredentials = vi.fn(async (scope, callback) => {
      void scope
      return callback(
        { apiKey: 'test-rest', atomKey: 'test-atom' },
        { apiUrl: 'https://redmine-observer-ttl.test', redmineVersion: '6.0' },
      )
    })
    const context = {
      http,
      core: {
        connections: {
          list: vi.fn(async () =>
            Either.success([
              { connectionInstanceId: 'conn-ttl', status: 'connected' },
            ]),
          ),
          withCredentials,
        },
      },
    } as unknown as AddonContext

    const first = await readRedmineTimeline(context, {
      scope: { kind: 'workspace', workspaceId: 'ws-1' },
      date: day,
    })
    const requestsAfterFirst = http.getRequestHistory().length
    const second = await readRedmineTimeline(context, {
      scope: { kind: 'workspace', workspaceId: 'ws-1' },
      date: day,
    })

    expect(first.isSuccess()).toBe(true)
    expect(second.isSuccess()).toBe(true)
    expect(requestsAfterFirst).toBe(3)
    expect(http.getRequestHistory()).toHaveLength(3)
  })
})
