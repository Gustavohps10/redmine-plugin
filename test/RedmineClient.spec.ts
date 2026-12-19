import { describe, expect, it } from 'vitest'

import { RedmineClient } from '../src/client/RedmineClient'
import issuesFixture from './fixtures/issues.json'
import userFixture from './fixtures/user.json'
import { MockHttpClient } from './helpers/MockHttpClient'

describe('RedmineClient', () => {
  it('deve falhar com ValidationError se apiUrl não for informada', async () => {
    const httpClient = new MockHttpClient()
    const client = new RedmineClient(httpClient, {
      apiUrl: '',
      apiKey: 'token-123',
    })

    const result = await client.getCurrentUser()

    expect(result.isFailure()).toBe(true)
    if (result.isFailure()) {
      expect(result.failure.statusCode).toBe(422)
    }
  })

  it('deve falhar com ValidationError se apiKey não for informada', async () => {
    const httpClient = new MockHttpClient()
    const client = new RedmineClient(httpClient, {
      apiUrl: 'https://redmine.test',
      apiKey: '',
    })

    const result = await client.getCurrentUser()

    expect(result.isFailure()).toBe(true)
    if (result.isFailure()) {
      expect(result.failure.statusCode).toBe(422)
    }
  })

  it('deve configurar o httpClient com baseURL e header X-Redmine-API-Key', () => {
    const httpClient = new MockHttpClient()
    const client = new RedmineClient(httpClient, {
      apiUrl: 'https://redmine.test/api/',
      apiKey: 'secret-key-xyz',
    })

    expect(client.getApiUrl()).toBe('https://redmine.test/api')
    expect(httpClient.configuredConfig?.baseURL).toBe(
      'https://redmine.test/api',
    )
    expect(httpClient.configuredConfig?.headers?.['X-Redmine-API-Key']).toBe(
      'secret-key-xyz',
    )
  })

  it('deve buscar usuário atual via getCurrentUser', async () => {
    const httpClient = new MockHttpClient()
    httpClient.setRoute('GET', '/users/current.json', 200, userFixture)

    const client = new RedmineClient(httpClient, {
      apiUrl: 'https://redmine.test',
      apiKey: 'secret-key-xyz',
    })

    const result = await client.getCurrentUser()
    expect(result.isSuccess()).toBe(true)
    if (result.isSuccess()) {
      expect(result.success.user.id).toBe(1)
      expect(result.success.user.login).toBe('admin')
    }
  })

  it('deve repassar falha 401 Unauthorized do httpClient', async () => {
    const httpClient = new MockHttpClient()
    httpClient.setRoute('GET', '/users/current.json', 401, {}, 'INVALID_TOKEN')

    const client = new RedmineClient(httpClient, {
      apiUrl: 'https://redmine.test',
      apiKey: 'wrong-key',
    })

    const result = await client.getCurrentUser()
    expect(result.isFailure()).toBe(true)
    if (result.isFailure()) {
      expect(result.failure.statusCode).toBe(401)
      expect(result.failure.messageKey).toBe('INVALID_TOKEN')
    }
  })

  it('deve listar tarefas via listIssues', async () => {
    const httpClient = new MockHttpClient()
    httpClient.setRoute('GET', '/issues.json', 200, issuesFixture)

    const client = new RedmineClient(httpClient, {
      apiUrl: 'https://redmine.test',
      apiKey: 'key-123',
    })

    const result = await client.listIssues({ status_id: '*' })
    expect(result.isSuccess()).toBe(true)
    if (result.isSuccess()) {
      expect(result.success.issues.length).toBe(2)
      expect(result.success.issues[0].subject).toBe(
        'Corrigir falha no checkout de pagamentos',
      )
    }
  })

  it('deve criar apontamento de horas via createTimeEntry', async () => {
    const httpClient = new MockHttpClient()
    const createdResponse = {
      time_entry: {
        id: 999,
        project: { id: 1, name: 'Projeto Alpha' },
        user: { id: 1, name: 'Admin' },
        activity: { id: 9, name: 'Desenvolvimento' },
        hours: 2,
        spent_on: '2026-09-25',
        created_on: '2026-09-25T14:00:00Z',
        updated_on: '2026-09-25T14:00:00Z',
      },
    }
    httpClient.setRoute('POST', '/time_entries.json', 201, createdResponse)

    const client = new RedmineClient(httpClient, {
      apiUrl: 'https://redmine.test',
      apiKey: 'key-123',
    })

    const result = await client.createTimeEntry({
      time_entry: {
        issue_id: 101,
        activity_id: 9,
        hours: 2,
        spent_on: '2026-09-25',
      },
    })

    expect(result.isSuccess()).toBe(true)
    if (result.isSuccess()) {
      expect(result.success.time_entry.id).toBe(999)
    }
  })

  it('deve extrair token de atomKey quando o usuário colar a URL completa do feed Atom', async () => {
    const httpClient = new MockHttpClient()
    httpClient.setRoute(
      'GET',
      'activity.atom',
      200,
      '<feed xmlns="http://www.w3.org/2005/Atom"></feed>',
      undefined,
      { key: 'abcde12345fedcba' },
    )

    const client = new RedmineClient(httpClient, {
      apiUrl: 'https://redmine.test',
      apiKey: 'key-123',
      atomKey: 'https://redmine.test/activity.atom?key=abcde12345fedcba',
    })

    expect(client.hasAtomFeed()).toBe(true)
    const res = await client.getActivityAtom()
    expect(res.isSuccess()).toBe(true)
  })

  it('deve armazenar e retornar a versão configurada ou padrão auto', () => {
    const httpClient = new MockHttpClient()
    const clientAuto = new RedmineClient(httpClient, {
      apiUrl: 'https://redmine.test',
      apiKey: 'key-123',
    })
    expect(clientAuto.getVersion()).toBe('auto')

    const client34 = new RedmineClient(httpClient, {
      apiUrl: 'https://redmine.test',
      apiKey: 'key-123',
      version: '3.4',
    })
    expect(client34.getVersion()).toBe('3.4')
  })

  it('caches getCurrentUser on the client instance and activates canonical 429 cooldown on burst 403 or 429', async () => {
    const httpClient = new MockHttpClient()
    httpClient.setRoute('GET', '/users/current.json', 200, userFixture)

    const client = new RedmineClient(httpClient, {
      apiUrl: 'https://redmine-cache.test',
      apiKey: 'key-123',
    })

    const first = await client.getCurrentUser()
    const second = await client.getCurrentUser()
    expect(first.isSuccess()).toBe(true)
    expect(second.isSuccess()).toBe(true)
    expect(httpClient.getRequestHistory()).toHaveLength(1)

    httpClient.setRoute('POST', '/time_entries.json', 403, {}, 'HTTP 403')
    const firstForbidden = await client.createTimeEntry({
      time_entry: {
        issue_id: 101,
        activity_id: 9,
        hours: 1,
        spent_on: '2026-12-18',
      },
    })
    expect(firstForbidden.isFailure()).toBe(true)
    if (firstForbidden.isFailure()) {
      expect(firstForbidden.failure.statusCode).toBe(403)
    }

    const secondForbidden = await client.createTimeEntry({
      time_entry: {
        issue_id: 102,
        activity_id: 9,
        hours: 1,
        spent_on: '2026-12-18',
      },
    })
    expect(secondForbidden.isFailure()).toBe(true)
    if (secondForbidden.isFailure()) {
      expect(secondForbidden.failure.statusCode).toBe(429)
      expect(secondForbidden.failure.details?.retryAfter).toBeDefined()
    }

    const duringCooldown = await client.createTimeEntry({
      time_entry: {
        issue_id: 103,
        activity_id: 9,
        hours: 1,
        spent_on: '2026-12-18',
      },
    })
    expect(duringCooldown.isFailure()).toBe(true)
    if (duringCooldown.isFailure()) {
      expect(duringCooldown.failure.statusCode).toBe(429)
      expect(duringCooldown.failure.details?.retryAfter).toBeDefined()
    }
    expect(httpClient.getRequestHistory()).toHaveLength(3)
  })
})
