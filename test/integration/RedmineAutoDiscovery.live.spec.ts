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
const NON_ADMIN_MEMBER_ID = '5'

describe.each(DOCKER_TARGETS)(
  'Docker Redmine $version Zero-Config Auto-Discovery & Sync',
  ({ port }) => {
    const apiUrl = `http://127.0.0.1:${port}`

    it('non-admin automatically captures assigned, commented, watched, single user CF & multi user CF tasks without leaking decoys', async () => {
      const client = new RedmineClient(new AxiosHttpClient(), {
        apiUrl,
        apiKey: NON_ADMIN_KEY,
      })
      const provider = new RedmineTaskProvider(client)

      const res = await provider.pull(
        NON_ADMIN_MEMBER_ID,
        { updatedAt: new Date(0), id: '' },
        100,
      )

      expect(res.isSuccess()).toBe(true)
      if (res.isFailure()) return

      const titles = res.success.map((t) => t.title)
      expect(
        titles.some((t) =>
          t.includes(`[SEED-DEV-${NON_ADMIN_MEMBER_ID}] Assigned`),
        ),
      ).toBe(true)
      expect(
        titles.some((t) =>
          t.includes(`[SEED-DEV-${NON_ADMIN_MEMBER_ID}] Commented`),
        ),
      ).toBe(true)
      expect(
        titles.some((t) =>
          t.includes(`[SEED-DEV-${NON_ADMIN_MEMBER_ID}] Watched`),
        ),
      ).toBe(true)
      expect(
        titles.some((t) =>
          t.includes(`[SEED-DEV-${NON_ADMIN_MEMBER_ID}] CF Single Revisor`),
        ),
      ).toBe(true)
      expect(
        titles.some((t) =>
          t.includes(`[SEED-DEV-${NON_ADMIN_MEMBER_ID}] CF Multi QA`),
        ),
      ).toBe(true)

      const leakedDecoys = titles.filter((t) =>
        t.includes(`[SEED-DECOY-${NON_ADMIN_MEMBER_ID}]`),
      )
      expect(leakedDecoys).toEqual([])
      expect(client.getParticipationCustomFieldIds()).toContain('5')
      expect(client.getParticipationCustomFieldIds()).toContain('6')
      expect(client.isRejectedParticipationCustomField('3')).toBe(true)
      expect(client.getParticipationCustomFieldIds()).not.toContain('7')
      expect(client.getParticipationCustomFieldIds()).not.toContain('8')
      expect(client.getParticipationCustomFieldIds()).not.toContain('9')
      expect(client.getParticipationCustomFieldIds()).not.toContain('10')
    }, 30_000)

    it('admin automatically discovers user custom fields via /custom_fields.json and catches unassigned issue #648', async () => {
      const client = new RedmineClient(new AxiosHttpClient(), {
        apiUrl,
        apiKey: ADMIN_KEY,
      })
      const provider = new RedmineTaskProvider(client)

      const res = await provider.pull(
        '1',
        { updatedAt: new Date(0), id: '' },
        100,
      )
      expect(res.isSuccess()).toBe(true)
      if (res.isFailure()) return

      expect(client.isAdminCustomFieldsAvailable()).toBe(true)
      expect(client.getParticipationCustomFieldIds()).toContain('5')
      expect(client.getParticipationCustomFieldIds()).toContain('6')
      expect(client.getParticipationCustomFieldIds()).not.toContain('1')
      expect(client.getParticipationCustomFieldIds()).not.toContain('2')
      expect(client.getParticipationCustomFieldIds()).not.toContain('3')
    }, 30_000)
  },
)
