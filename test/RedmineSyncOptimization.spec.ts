import { describe, expect, it } from 'vitest'

import { RedmineClient } from '../src/client/RedmineClient'
import {
  RedmineTaskProvider,
  RedmineTimeEntryProvider,
} from '../src/datasource'
import { configurationFieldGroups } from '../src/datasource/configFields'
import { readRedmineActivity } from '../src/observer'
import { MockHttpClient } from './helpers/MockHttpClient'

function makeTimeEntry(id: number, spentOn: string) {
  return {
    id,
    project: { id: 1, name: 'Projeto Alpha' },
    issue: { id: 101 },
    user: { id: 1, name: 'Redmine Admin' },
    activity: { id: 9, name: 'Desenvolvimento' },
    hours: 1,
    comments: `entry-${id}`,
    spent_on: spentOn,
    created_on: `${spentOn}T10:00:00Z`,
    updated_on: `${spentOn}T11:00:00Z`,
  }
}

function makeIssue(id: number, subject: string, updatedOn: string) {
  return {
    id,
    subject,
    description: `Descrição ${id}`,
    project: { id: 1, name: 'Projeto Alpha' },
    tracker: { id: 1, name: 'Tarefa' },
    status: { id: 1, name: 'Nova' },
    priority: { id: 2, name: 'Normal' },
    author: { id: 2, name: 'Colega' },
    created_on: updatedOn,
    updated_on: updatedOn,
  }
}

function createCustomHttp(
  onGet: (
    url: string,
    params: Record<string, string | number | boolean> | undefined,
  ) => unknown | undefined,
): MockHttpClient {
  const base = new MockHttpClient()
  const patchClient = (client: MockHttpClient): MockHttpClient => {
    const origGet = client.get.bind(client)
    const origWith = client.withConfig.bind(client)
    client.get = async (url, config) => {
      const custom = onGet(url, config?.params)
      if (custom !== undefined) {
        client.requests.push({ method: 'GET', url, params: config?.params })
        const { Either } = await import('@rastrokit/sdk')
        return Either.success(custom as never)
      }
      return origGet(url, config)
    }
    client.withConfig = (cfg) => patchClient(origWith(cfg))
    return client
  }
  return patchClient(base)
}

describe('Bloco 1 (RED) — Redmine Sync Optimization & API Native Capabilities', () => {
  it('coalesces simultaneous pull calls and enforces origin-level spacing without reusing stale mid-scan snapshots across batches', async () => {
    const day = new Date().toISOString().slice(0, 10)
    const allEntries = Array.from({ length: 211 }, (_, idx) =>
      makeTimeEntry(idx + 1, day),
    )

    const http = createCustomHttp((url, params) => {
      if (url !== '/time_entries.json') return undefined
      const offset = Number(params?.offset ?? 0)
      const limit = Number(params?.limit ?? 100)
      return {
        time_entries: allEntries.slice(offset, offset + limit),
        total_count: allEntries.length,
        offset,
        limit,
      }
    })

    const delays: number[] = []
    const client = new RedmineClient(http, {
      apiUrl: 'https://redmine-batch.test',
      apiKey: 'key',
      pageSpacingMs: 120,
      sleepFn: async (ms: number) => {
        delays.push(ms)
      },
    })
    const provider = new RedmineTimeEntryProvider(client)

    const [a, b] = await Promise.all([
      provider.pull('1', { updatedAt: new Date(0), id: '' }, 200),
      provider.pull('1', { updatedAt: new Date(0), id: '' }, 200),
    ])
    expect(a.isSuccess() && b.isSuccess()).toBe(true)
    if (a.isFailure()) return
    expect(a.success.items).toHaveLength(200)
    expect(a.success.hasMore).toBe(true)
    // Concurrent pulls coalesced to 3 HTTP requests instead of 6
    expect(
      http.requests.filter((r) => r.url === '/time_entries.json'),
    ).toHaveLength(3)

    // External mutation before continuation MUST be detected via fresh read + paced cleanly
    allEntries[0].comments = 'UPDATED_MID_SCAN'
    const continuation = await provider.pull('1', a.success.checkpoint, 200)
    expect(continuation.isSuccess()).toBe(true)
    if (continuation.isFailure()) return
    expect(continuation.success.snapshotId).not.toBe(a.success.snapshotId)
    expect(delays.length).toBeGreaterThanOrEqual(4)
  })

  it('uses a short rolling spent_on window on routine incremental timeEntries pull instead of scanning 60 days', async () => {
    const http = new MockHttpClient()
    http.setRoute('GET', '/time_entries.json', 200, {
      time_entries: [],
      total_count: 0,
      offset: 0,
      limit: 100,
    })

    const client = new RedmineClient(http, {
      apiUrl: 'https://redmine-rolling.test',
      apiKey: 'key',
    })
    const provider = new RedmineTimeEntryProvider(client)

    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000)
    const result = await provider.pull(
      '1',
      { updatedAt: yesterday, id: '999' },
      200,
    )
    expect(result.isSuccess()).toBe(true)

    const req = http.requests.find((r) => r.url === '/time_entries.json')
    expect(req?.params?.from).toBeDefined()
    const fromTime = Date.parse(`${String(req?.params?.from)}T00:00:00Z`)
    const daysLookback = (Date.now() - fromTime) / (24 * 60 * 60 * 1000)
    expect(daysLookback).toBeLessThanOrEqual(16)
  })

  it('applies inter-page pacing delay across consecutive paginated timeEntries requests', async () => {
    const delays: number[] = []
    const day = new Date().toISOString().slice(0, 10)
    const allEntries = Array.from({ length: 120 }, (_, idx) =>
      makeTimeEntry(idx + 1, day),
    )

    const http = createCustomHttp((url, params) => {
      if (url !== '/time_entries.json') return undefined
      const offset = Number(params?.offset ?? 0)
      const limit = Number(params?.limit ?? 100)
      return {
        time_entries: allEntries.slice(offset, offset + limit),
        total_count: 120,
        offset,
        limit,
      }
    })

    const client = new RedmineClient(http, {
      apiUrl: 'https://redmine-pacing.test',
      apiKey: 'key',
      pageSpacingMs: 125,
      sleepFn: async (ms: number) => {
        delays.push(ms)
      },
    } as never)
    const provider = new RedmineTimeEntryProvider(client)

    const result = await provider.pull(
      '1',
      { updatedAt: new Date(0), id: '' },
      200,
    )
    expect(result.isSuccess()).toBe(true)
    expect(delays.length).toBeGreaterThanOrEqual(1)
    expect(delays[0]).toBeGreaterThan(0)
  })

  it('discovers tasks via updated_by, watcher_id, and generic participation custom fields without relying only on 15-item Atom', async () => {
    const checkpoint = new Date('2026-12-10T00:00:00Z')
    const http = createCustomHttp((url, params) => {
      if (url === '/users/1.json') {
        return {
          user: { id: 1, login: 'dev', firstname: 'Dev', lastname: 'User' },
        }
      }
      if (url === 'activity.atom') {
        return '<feed xmlns="http://www.w3.org/2005/Atom"></feed>'
      }
      if (url === '/issues.json') {
        if (
          params?.updated_by === '1' &&
          params?.updated_on === '>=2026-12-10T00:00:00Z'
        ) {
          return {
            issues: [
              makeIssue(301, 'Task comentada por mim', '2026-12-15T10:00:00Z'),
            ],
            total_count: 1,
          }
        }
        if (
          params?.['cf_12'] === 'me' &&
          params?.updated_on === '>=2026-12-10T00:00:00Z'
        ) {
          return {
            issues: [
              makeIssue(
                302,
                'Task com custom field de revisao',
                '2026-12-15T11:00:00Z',
              ),
            ],
            total_count: 1,
          }
        }
        return { issues: [], total_count: 0 }
      }
      return undefined
    })

    const client = new RedmineClient(http, {
      apiUrl: 'https://redmine-customfields.test',
      apiKey: 'key',
      atomKey: 'atomatomatomatomatomatomatomatom',
      participationCustomFieldIds: ['12'],
      syncParticipatedIssues: true,
    })
    const provider = new RedmineTaskProvider(client)

    const result = await provider.pull(
      '1',
      { updatedAt: checkpoint, id: '1' },
      50,
    )
    expect(result.isSuccess()).toBe(true)
    if (result.isFailure()) return

    const ids = result.success.map((t) => t.id)
    expect(ids).toContain('301')
    expect(ids).toContain('302')
  })

  it('propagates 403/500 errors from fetchAssignedTasks in pullViaAtom instead of returning empty success, and caches getUserById', async () => {
    const http = new MockHttpClient()
    http.setRoute('GET', '/users/1.json', 200, {
      user: { id: 1, login: 'dev', firstname: 'Dev', lastname: 'User' },
    })
    http.setRoute('GET', '/issues.json', 500, {}, 'INTERNAL_ERROR')
    http.setRoute(
      'GET',
      'activity.atom',
      200,
      '<feed xmlns="http://www.w3.org/2005/Atom"></feed>',
    )

    const client = new RedmineClient(http, {
      apiUrl: 'https://redmine-failprop.test',
      apiKey: 'key',
      atomKey: 'atomatomatomatomatomatomatomatom',
    })
    const provider = new RedmineTaskProvider(client)

    const failed = await provider.pull(
      '1',
      { updatedAt: new Date('2026-12-10T00:00:00Z'), id: '1' },
      50,
    )
    expect(failed.isFailure()).toBe(true)

    await client.getUserById('1')
    await client.getUserById('1')
    expect(http.requests.filter((r) => r.url === '/users/1.json')).toHaveLength(
      1,
    )
  })

  it('shares origin cooldown across listIssues and observer clients on the same apiUrl', async () => {
    const http1 = new MockHttpClient()
    const http2 = new MockHttpClient()
    const apiUrl = 'https://redmine-shared-cooldown.test'

    http1.setRoute('POST', '/time_entries.json', 403, {}, 'HTTP 403')
    http2.setRoute('GET', '/users/current.json', 200, {
      user: { id: 1, login: 'dev', firstname: 'Dev', lastname: 'User' },
    })

    const syncClient = new RedmineClient(http1, { apiUrl, apiKey: 'k1' })
    const observerClient = new RedmineClient(http2, {
      apiUrl,
      apiKey: 'k1',
      atomKey: 'atomkey123456789012345',
    })

    await syncClient.createTimeEntry({
      time_entry: {
        issue_id: 1,
        activity_id: 1,
        hours: 1,
        spent_on: '2026-12-19',
      },
    })
    await syncClient.createTimeEntry({
      time_entry: {
        issue_id: 2,
        activity_id: 1,
        hours: 1,
        spent_on: '2026-12-19',
      },
    })

    const issuesDuringCooldown = await syncClient.listIssues({ status_id: '*' })
    expect(issuesDuringCooldown.isFailure()).toBe(true)
    if (issuesDuringCooldown.isFailure()) {
      expect(issuesDuringCooldown.failure.statusCode).toBe(429)
    }
    expect(http1.requests.filter((r) => r.url === '/issues.json')).toHaveLength(
      0,
    )

    const observerDuringCooldown = await readRedmineActivity(
      observerClient,
      'conn-1',
      '2026-12-19',
      new Date('2026-12-19T00:00:00Z'),
      new Date('2026-12-20T00:00:00Z'),
    )
    expect(observerDuringCooldown.isFailure()).toBe(true)
    if (observerDuringCooldown.isFailure()) {
      expect(observerDuringCooldown.failure.statusCode).toBe(429)
    }
    expect(http2.requests).toHaveLength(0)
  })

  it('adversarial: propagates 403 on participation custom field filter instead of returning partial fake success', async () => {
    const http = createCustomHttp((url, params) => {
      if (url === '/issues.json' && params?.['cf_12'] === 'me') {
        return undefined
      }
      if (url === '/issues.json') {
        return { issues: [], total_count: 0 }
      }
      return undefined
    })
    http.setRoute('GET', '/issues.json', 403, {}, 'FORBIDDEN_CUSTOM_FIELD')

    const client = new RedmineClient(http, {
      apiUrl: 'https://redmine-adv-cf.test',
      apiKey: 'k1',
      participationCustomFieldIds: ['12'],
    })
    const provider = new RedmineTaskProvider(client)

    const result = await provider.pull(
      '1',
      { updatedAt: new Date('2026-12-10T00:00:00Z'), id: '1' },
      50,
    )
    expect(result.isFailure()).toBe(true)
    if (result.isFailure()) {
      expect(result.failure.statusCode).toBe(403)
    }
  })

  it('adversarial: resuming an interrupted multi-batch cursor uses full 2-month window so snapshotId stays aligned', async () => {
    const http = new MockHttpClient()
    http.setRoute('GET', '/time_entries.json', 200, {
      time_entries: [],
      total_count: 0,
      offset: 0,
      limit: 100,
    })
    const client = new RedmineClient(http, {
      apiUrl: 'https://redmine-resume.test',
      apiKey: 'k1',
    })
    const provider = new RedmineTimeEntryProvider(client)

    const fakeSnapshotId = 'a'.repeat(64)
    await provider.pull(
      '1',
      {
        updatedAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
        id: '10',
        cursor: `te-snapshot-v1:${fakeSnapshotId}:100:211`,
      },
      200,
    )

    const req = http.requests.find((r) => r.url === '/time_entries.json')
    const fromTime = Date.parse(`${String(req?.params?.from)}T00:00:00Z`)
    const daysLookback = (Date.now() - fromTime) / (24 * 60 * 60 * 1000)
    expect(daysLookback).toBeGreaterThanOrEqual(55)
  })

  it('keeps connection modal clean without manual participationCustomFieldIds or syncParticipatedIssues controls', () => {
    const fieldIds = configurationFieldGroups.flatMap((group) =>
      group.fields.map((field) => field.id),
    )
    expect(fieldIds).toEqual(['apiUrl', 'redmineVersion'])
  })

  it('automatically queries updated_by, watcher_id, and admin user custom fields with zero connection config and caches discovery', async () => {
    const checkpoint = new Date('2026-12-10T00:00:00Z')
    const http = createCustomHttp((url, params) => {
      if (url === '/custom_fields.json') {
        return {
          custom_fields: [
            {
              id: 5,
              name: 'Responsavel Revisao',
              customized_type: 'issue',
              field_format: 'user',
            },
            {
              id: 6,
              name: 'Homologador QA',
              customized_type: 'issue',
              field_format: 'user',
              multiple: true,
            },
            {
              id: 3,
              name: 'Story Points',
              customized_type: 'issue',
              field_format: 'int',
            },
          ],
        }
      }
      if (url === '/issues.json') {
        if (params?.updated_by === '5') {
          return {
            issues: [makeIssue(701, 'Updated by dev', '2026-12-15T10:00:00Z')],
            total_count: 1,
          }
        }
        if (params?.watcher_id === '5') {
          return {
            issues: [makeIssue(702, 'Watched by dev', '2026-12-15T11:00:00Z')],
            total_count: 1,
          }
        }
        if (params?.['cf_5'] === 'me') {
          return {
            issues: [
              {
                ...makeIssue(703, 'CF Single Review', '2026-12-15T12:00:00Z'),
                custom_fields: [
                  { id: 5, name: 'Responsavel Revisao', value: '5' },
                ],
              },
            ],
            total_count: 1,
          }
        }
        if (params?.['cf_6'] === 'me') {
          return {
            issues: [
              {
                ...makeIssue(704, 'CF Multi QA', '2026-12-15T13:00:00Z'),
                custom_fields: [
                  { id: 6, name: 'Homologador QA', value: ['1', '5'] },
                ],
              },
            ],
            total_count: 1,
          }
        }
        return { issues: [], total_count: 0 }
      }
      return undefined
    })

    const client = new RedmineClient(http, {
      apiUrl: 'https://redmine-auto-admin.test',
      apiKey: 'admin-auto-key',
      pageSpacingMs: 15,
    })
    const provider = new RedmineTaskProvider(client)

    const first = await provider.pull(
      '5',
      { updatedAt: checkpoint, id: '' },
      50,
    )
    expect(first.isSuccess()).toBe(true)
    if (first.isFailure()) return
    expect(first.success.map((t) => t.id).sort()).toEqual([
      '701',
      '702',
      '703',
      '704',
    ])

    // Must never query non-user field cf_3
    const queriedCf3 = http.requests.some(
      (r) => r.url === '/issues.json' && r.params?.['cf_3'] !== undefined,
    )
    expect(queriedCf3).toBe(false)

    // Second pull must reuse cached custom fields without calling /custom_fields.json again
    await provider.pull('5', { updatedAt: checkpoint, id: '' }, 50)
    expect(
      http.requests.filter((r) => r.url === '/custom_fields.json'),
    ).toHaveLength(1)
  })

  it('adversarial: non-admin discovers single & multi user CFs passively and via safe probe without leaking decoy issues when Redmine ignores non-user cf filters', async () => {
    const checkpoint = new Date('2026-12-10T00:00:00Z')
    const decoyIssue = {
      ...makeIssue(999, 'Decoy company issue', '2026-12-15T09:00:00Z'),
      custom_fields: [
        { id: 1, name: 'Tipo', value: 'Bug' },
        { id: 3, name: 'Story Points', value: '5' },
        { id: 5, name: 'Responsavel Revisao', value: null },
        { id: 6, name: 'Homologador QA', value: ['1'] },
      ],
    }
    const cfSingleIssue = {
      ...makeIssue(801, 'Unassigned CF Single', '2026-12-15T10:00:00Z'),
      custom_fields: [
        { id: 1, name: 'Tipo', value: 'Bug' },
        { id: 3, name: 'Story Points', value: '3' },
        { id: 5, name: 'Responsavel Revisao', value: '5' },
        { id: 6, name: 'Homologador QA', value: [] },
      ],
    }
    const cfMultiIssue = {
      ...makeIssue(802, 'Unassigned CF Multi', '2026-12-15T11:00:00Z'),
      custom_fields: [
        { id: 1, name: 'Tipo', value: 'Feature' },
        { id: 3, name: 'Story Points', value: '8' },
        { id: 5, name: 'Responsavel Revisao', value: null },
        { id: 6, name: 'Homologador QA', value: ['1', '5'] },
      ],
    }
    const allIssues = [decoyIssue, cfSingleIssue, cfMultiIssue]

    const http = createCustomHttp((url, params) => {
      if (url === '/custom_fields.json') return undefined
      if (url !== '/issues.json') return undefined
      if (params?.assigned_to_id === '5') {
        return {
          issues: [
            {
              ...makeIssue(800, 'Assigned with CF5', '2026-12-15T08:00:00Z'),
              custom_fields: [
                { id: 1, name: 'Tipo', value: 'Bug' },
                { id: 3, name: 'Story Points', value: '2' },
                { id: 5, name: 'Responsavel Revisao', value: '5' },
                { id: 6, name: 'Homologador QA', value: ['9'] },
              ],
            },
          ],
          total_count: 1,
        }
      }
      if (params?.updated_by === '5' || params?.watcher_id === '5') {
        return { issues: [], total_count: 0 }
      }
      if (params?.['cf_5'] === 'me') {
        return { issues: [cfSingleIssue], total_count: 1 }
      }
      if (params?.['cf_6'] === 'me') {
        return { issues: [cfMultiIssue], total_count: 1 }
      }
      // Simulate real Redmine dropping invalid non-user filter cf_3=me and returning ALL issues!
      if (params?.['cf_3'] === 'me') {
        return { issues: allIssues, total_count: allIssues.length }
      }
      // Recent company issues sample (sort=updated_on:desc)
      if (params?.sort === 'updated_on:desc') {
        return { issues: allIssues, total_count: allIssues.length }
      }
      return { issues: allIssues, total_count: allIssues.length }
    })
    http.setRoute('GET', '/custom_fields.json', 403, {}, 'FORBIDDEN')

    const client = new RedmineClient(http, {
      apiUrl: 'https://redmine-auto-nonadmin.test',
      apiKey: 'nonadmin-auto-key',
      pageSpacingMs: 15,
    })
    const provider = new RedmineTaskProvider(client)

    const first = await provider.pull(
      '5',
      { updatedAt: checkpoint, id: '' },
      50,
    )
    expect(first.isSuccess()).toBe(true)
    if (first.isFailure()) return

    const ids = first.success.map((t) => t.id)
    expect(ids).toContain('800')
    expect(ids).toContain('801')
    expect(ids).toContain('802')
    // Adversarial guarantee: Decoy issue MUST NEVER leak into tasksMap!
    expect(ids).not.toContain('999')

    // Subsequent sync must NOT re-probe rejected cf_3 or call sample scan again!
    const requestsBeforeSecond = http.requests.length
    await provider.pull('5', { updatedAt: checkpoint, id: '' }, 50)
    const secondRequests = http.requests.slice(requestsBeforeSecond)
    expect(secondRequests.some((r) => r.params?.['cf_3'] !== undefined)).toBe(
      false,
    )
    expect(secondRequests.some((r) => r.url === '/custom_fields.json')).toBe(
      false,
    )
    expect(
      secondRequests.some((r) => r.params?.sort === 'updated_on:desc'),
    ).toBe(false)
  })

  it('adversarial: non-admin rejects filterable non-user CFs that return empty results (string/bool/list) or 422 (int) on cf_<id>=me', async () => {
    const checkpoint = new Date('2026-12-10T00:00:00Z')
    const sampleIssue = {
      ...makeIssue(910, 'Company Sample Issue', '2026-12-15T09:00:00Z'),
      custom_fields: [
        { id: 17, name: 'Filterable String', value: '5' },
        { id: 18, name: 'Filterable Int', value: '5' },
        { id: 19, name: 'Filterable Blank', value: null },
        { id: 25, name: 'Real Reviewer', value: '5' },
      ],
    }
    const reviewerIssue = {
      ...makeIssue(911, 'Reviewer Task', '2026-12-15T10:00:00Z'),
      custom_fields: [
        { id: 17, name: 'Filterable String', value: null },
        { id: 18, name: 'Filterable Int', value: null },
        { id: 19, name: 'Filterable Blank', value: null },
        { id: 25, name: 'Real Reviewer', value: '5' },
      ],
    }

    const http = createCustomHttp((url, params) => {
      if (url === '/custom_fields.json') return undefined
      if (url !== '/issues.json') return undefined
      if (params?.assigned_to_id === '5') {
        return { issues: [], total_count: 0 }
      }
      if (params?.updated_by === '5' || params?.watcher_id === '5') {
        return { issues: [], total_count: 0 }
      }
      if (params?.['cf_17'] === 'me') {
        return { issues: [], total_count: 0 }
      }
      if (params?.['cf_19'] === 'me') {
        return { issues: [], total_count: 0 }
      }
      if (params?.['cf_25'] === 'me') {
        return { issues: [reviewerIssue], total_count: 1 }
      }
      if (params?.sort === 'updated_on:desc') {
        return { issues: [sampleIssue, reviewerIssue], total_count: 2 }
      }
      return { issues: [], total_count: 0 }
    })
    http.setRoute('GET', '/custom_fields.json', 403, {}, 'FORBIDDEN')
    http.setRoute(
      'GET',
      '/issues.json?status_id=*&limit=5&cf_18=me',
      422,
      {},
      'INVALID_INT_FILTER',
    )

    const client = new RedmineClient(http, {
      apiUrl: 'https://redmine-filterable-decoy.test',
      apiKey: 'nonadmin-filterable-key',
      pageSpacingMs: 15,
    })
    const provider = new RedmineTaskProvider(client)

    const first = await provider.pull(
      '5',
      { updatedAt: checkpoint, id: '' },
      50,
    )
    expect(first.isSuccess()).toBe(true)
    if (first.isFailure()) return

    expect(first.success.map((t) => t.id)).toEqual(['911'])
    expect(client.getParticipationCustomFieldIds()).toEqual(['25'])
    expect(client.isRejectedParticipationCustomField('17')).toBe(true)
    // All-blank cf_19 must not even be probed over HTTP
    expect(http.requests.some((r) => r.params?.['cf_19'] !== undefined)).toBe(
      false,
    )

    // Subsequent poll only queries real user field cf_25 (never cf_17/18/19)
    const beforeSecond = http.requests.length
    await provider.pull('5', { updatedAt: checkpoint, id: '' }, 50)
    const secondRequests = http.requests.slice(beforeSecond)
    expect(secondRequests.some((r) => r.params?.['cf_17'] !== undefined)).toBe(
      false,
    )
    expect(secondRequests.some((r) => r.params?.['cf_18'] !== undefined)).toBe(
      false,
    )
    expect(secondRequests.some((r) => r.params?.['cf_25'] === 'me')).toBe(true)
  })

  it('clamps multi-filter pull batch at earliest saturated filter horizon so later Atom stubs do not skip saturated items', async () => {
    const checkpoint = new Date('2026-10-01T00:00:00Z')
    const http = createCustomHttp((url, params) => {
      if (url === '/users/1.json') {
        return {
          user: { id: 1, login: 'dev', firstname: 'Gustavo', lastname: 'Dev' },
        }
      }
      if (url === '/custom_fields.json') {
        return { custom_fields: [] }
      }
      if (url === 'activity.atom') {
        return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <title>Tarefa #905 (In Progress): Recent mention</title>
    <id>https://redmine-horizon.test/issues/905</id>
    <updated>2026-12-18T20:00:00Z</updated>
    <content type="html">Oi Gustavo verifica</content>
  </entry>
</feed>`
      }
      if (url !== '/issues.json') return undefined
      if (params?.assigned_to_id === '1') {
        return {
          issues: [makeIssue(901, 'Assigned old', '2026-10-10T10:00:00Z')],
          total_count: 1,
        }
      }
      if (params?.updated_by === '1') {
        return {
          issues: [
            makeIssue(902, 'Updated 1', '2026-10-15T10:00:00Z'),
            makeIssue(903, 'Updated 2 (saturated)', '2026-10-20T10:00:00Z'),
          ],
          total_count: 5,
        }
      }
      if (params?.watcher_id === '1') {
        return { issues: [], total_count: 0 }
      }
      if (params?.issue_id === '905') {
        return {
          issues: [makeIssue(905, 'Recent mention', '2026-12-18T20:00:00Z')],
          total_count: 1,
        }
      }
      return { issues: [], total_count: 0 }
    })

    const client = new RedmineClient(http, {
      apiUrl: 'https://redmine-horizon.test',
      apiKey: 'horizon-key',
      atomKey: 'atomkeyhorizon1234567890',
      pageSpacingMs: 15,
    })
    const provider = new RedmineTaskProvider(client)

    const res = await provider.pull('1', { updatedAt: checkpoint, id: '' }, 2)
    expect(res.isSuccess()).toBe(true)
    if (res.isFailure()) return

    expect(res.success.map((t) => t.id)).toEqual(['901', '902'])
  })

  it('propagates 403 during non-admin CF probe instead of blacklisting the field and succeeding silently', async () => {
    const checkpoint = new Date('2026-12-10T00:00:00Z')
    let blockCfWith403 = true
    const sampleIssue = {
      ...makeIssue(950, 'Company Sample Issue', '2026-12-15T09:00:00Z'),
      custom_fields: [{ id: 33, name: 'Responsável Revisão', value: '5' }],
    }
    const reviewerIssue = {
      ...makeIssue(951, 'Reviewer Task', '2026-12-15T10:00:00Z'),
      custom_fields: [{ id: 33, name: 'Responsável Revisão', value: '5' }],
    }

    const http = createCustomHttp((url, params) => {
      if (url === '/custom_fields.json') return undefined
      if (url !== '/issues.json') return undefined
      if (
        params?.assigned_to_id === '5' ||
        params?.updated_by === '5' ||
        params?.watcher_id === '5'
      ) {
        return { issues: [], total_count: 0 }
      }
      if (params?.['cf_33'] === 'me') {
        if (blockCfWith403) return undefined
        return { issues: [reviewerIssue], total_count: 1 }
      }
      if (params?.sort === 'updated_on:desc') {
        return { issues: [sampleIssue, reviewerIssue], total_count: 2 }
      }
      return { issues: [], total_count: 0 }
    })
    http.setRoute('GET', '/custom_fields.json', 403, {}, 'FORBIDDEN')
    http.setRoute('GET', '/issues.json', 403, {}, 'WAF_RATE_LIMIT', {
      status_id: '*',
      limit: '5',
      cf_33: 'me',
    })

    const client = new RedmineClient(http, {
      apiUrl: 'https://redmine-cf-403.test',
      apiKey: 'cf-403-key',
      pageSpacingMs: 15,
    })
    const provider = new RedmineTaskProvider(client)

    const first = await provider.pull(
      '5',
      { updatedAt: checkpoint, id: '' },
      50,
    )
    expect(first.isFailure()).toBe(true)
    if (first.isFailure()) {
      expect(first.failure.statusCode).toBe(403)
    }
    expect(client.isRejectedParticipationCustomField('33')).toBe(false)

    // Once WAF stops returning 403, retry discovers cf_33 and retrieves task #951
    blockCfWith403 = false
    http.setRoute(
      'GET',
      '/issues.json',
      200,
      {
        issues: [reviewerIssue],
        total_count: 1,
      },
      undefined,
      { status_id: '*', limit: '5', cf_33: 'me' },
    )
    const second = await provider.pull(
      '5',
      { updatedAt: checkpoint, id: '' },
      50,
    )
    expect(second.isSuccess()).toBe(true)
    if (second.isSuccess()) {
      expect(second.success.map((t) => t.id)).toContain('951')
    }
    expect(client.getParticipationCustomFieldIds()).toContain('33')
  })
})
