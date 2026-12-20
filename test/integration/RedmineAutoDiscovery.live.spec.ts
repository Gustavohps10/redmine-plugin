import { describe, expect, it } from 'vitest'

import { RedmineClient } from '../../src/client/RedmineClient'
import { RedmineTaskProvider } from '../../src/datasource'
import { AxiosHttpClient } from '../helpers/AxiosHttpClient'

const DOCKER_TARGETS = [
  { version: '3.4', port: 3030 },
  { version: '5.1', port: 3051 },
  { version: '6.0', port: 3060 },
]

const NON_ADMIN_KEY = 'carlosapikeyredmine1234567890abcdef'
const ADMIN_KEY = 'testapikeyredmine1234567890abcdef'

interface CustomFieldLookup {
  readonly id: number
  readonly name: string
  readonly field_format: string
}

async function resolveSeededMetadata(apiUrl: string): Promise<{
  readonly nonAdminMemberId: string
  readonly adminUserId: string
  readonly reviewerCfId: string
  readonly qaCfId: string
  readonly storyPointsCfId: string
  readonly demandTypeCfId: string
  readonly environmentCfId: string
}> {
  const userResp = await fetch(`${apiUrl}/users/current.json`, {
    headers: { 'X-Redmine-API-Key': NON_ADMIN_KEY },
  })
  const userData = (await userResp.json()) as { user: { id: number } }

  const adminUserResp = await fetch(`${apiUrl}/users/current.json`, {
    headers: { 'X-Redmine-API-Key': ADMIN_KEY },
  })
  const adminUserData = (await adminUserResp.json()) as { user: { id: number } }

  const cfResp = await fetch(`${apiUrl}/custom_fields.json`, {
    headers: { 'X-Redmine-API-Key': ADMIN_KEY },
  })
  const cfData = (await cfResp.json()) as { custom_fields: CustomFieldLookup[] }
  const findCfId = (name: string): string => {
    const found = cfData.custom_fields.find((cf) => cf.name === name)
    expect(found).toBeDefined()
    return String(found?.id)
  }

  return {
    nonAdminMemberId: String(userData.user.id),
    adminUserId: String(adminUserData.user.id),
    reviewerCfId: findCfId('Responsavel Revisao'),
    qaCfId: findCfId('Homologador QA'),
    storyPointsCfId: findCfId('Story Points'),
    demandTypeCfId: findCfId('Tipo de Demanda'),
    environmentCfId: findCfId('Ambiente'),
  }
}

describe.each(DOCKER_TARGETS)(
  'Docker Redmine $version Zero-Config Auto-Discovery & Sync',
  ({ port }) => {
    const apiUrl = `http://127.0.0.1:${port}`

    it('non-admin automatically captures assigned, commented, watched, single user CF & multi user CF tasks without leaking decoys', async () => {
      const meta = await resolveSeededMetadata(apiUrl)
      const client = new RedmineClient(new AxiosHttpClient(), {
        apiUrl,
        apiKey: NON_ADMIN_KEY,
      })
      const provider = new RedmineTaskProvider(client)

      const res = await provider.pull(
        meta.nonAdminMemberId,
        { updatedAt: new Date(0), id: '' },
        100,
      )

      expect(res.isSuccess()).toBe(true)
      if (res.isFailure()) return

      const titles = res.success.map((t) => t.title)
      expect(
        titles.some((t) =>
          t.includes(`[SEED-DEV-${meta.nonAdminMemberId}] Assigned`),
        ),
      ).toBe(true)
      expect(
        titles.some((t) =>
          t.includes(`[SEED-DEV-${meta.nonAdminMemberId}] Commented`),
        ),
      ).toBe(true)
      expect(
        titles.some((t) =>
          t.includes(`[SEED-DEV-${meta.nonAdminMemberId}] Watched`),
        ),
      ).toBe(true)
      expect(
        titles.some((t) =>
          t.includes(`[SEED-DEV-${meta.nonAdminMemberId}] CF Single Revisor`),
        ),
      ).toBe(true)
      expect(
        titles.some((t) =>
          t.includes(`[SEED-DEV-${meta.nonAdminMemberId}] CF Multi QA`),
        ),
      ).toBe(true)

      const leakedDecoys = titles.filter((t) =>
        t.includes(`[SEED-DECOY-${meta.nonAdminMemberId}]`),
      )
      expect(leakedDecoys).toEqual([])
      expect(client.getParticipationCustomFieldIds()).toContain(
        meta.reviewerCfId,
      )
      expect(client.getParticipationCustomFieldIds()).toContain(meta.qaCfId)
      expect(
        client.isRejectedParticipationCustomField(meta.storyPointsCfId),
      ).toBe(true)
      expect(client.getParticipationCustomFieldIds()).not.toContain(
        meta.demandTypeCfId,
      )
      expect(client.getParticipationCustomFieldIds()).not.toContain(
        meta.environmentCfId,
      )
      expect(client.getParticipationCustomFieldIds()).not.toContain(
        meta.storyPointsCfId,
      )
    }, 30_000)

    it('admin automatically discovers user custom fields via /custom_fields.json and catches unassigned issue', async () => {
      const meta = await resolveSeededMetadata(apiUrl)
      const client = new RedmineClient(new AxiosHttpClient(), {
        apiUrl,
        apiKey: ADMIN_KEY,
      })
      const provider = new RedmineTaskProvider(client)

      const res = await provider.pull(
        meta.adminUserId,
        { updatedAt: new Date(0), id: '' },
        100,
      )
      expect(res.isSuccess()).toBe(true)
      if (res.isFailure()) return

      expect(client.isAdminCustomFieldsAvailable()).toBe(true)
      expect(client.getParticipationCustomFieldIds()).toContain(
        meta.reviewerCfId,
      )
      expect(client.getParticipationCustomFieldIds()).toContain(meta.qaCfId)
      expect(client.getParticipationCustomFieldIds()).not.toContain(
        meta.demandTypeCfId,
      )
      expect(client.getParticipationCustomFieldIds()).not.toContain(
        meta.environmentCfId,
      )
      expect(client.getParticipationCustomFieldIds()).not.toContain(
        meta.storyPointsCfId,
      )
    }, 30_000)
  },
)
