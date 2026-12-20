import {
  AddonContext,
  AddonObserverTimelineItem,
  AddonObserverTimelineProvider,
  AppError,
  Either,
} from '@rastrokit/sdk'

import { InFlightRequests } from './client/InFlightRequests'
import { type AtomEntryDTO, NativeAtomParser } from './client/NativeAtomParser'
import { RedmineClient } from './client/RedmineClient'
import { RedmineTimeEntriesResponse } from './types/redmine'

const OBSERVER_ACTIVITY_TTL_MS = 5 * 60_000

const inFlightTimeline = new InFlightRequests<
  Either<AppError, { items: AddonObserverTimelineItem[] }>
>()

const observerActivityCache = new Map<
  string,
  { readonly expiresAt: number; readonly items: AddonObserverTimelineItem[] }
>()

interface CachedObserverClient {
  readonly signature: string
  readonly http: AddonContext['http']
  readonly client: RedmineClient
}

const observerClients = new Map<string, CachedObserverClient>()

function getOrCreateObserverClient(
  connectionId: string,
  http: AddonContext['http'],
  config: {
    apiUrl: string
    apiKey: string
    atomKey: string
    version: string
  },
): RedmineClient {
  const signature = `${config.apiUrl}|${config.apiKey}|${config.atomKey}|${config.version}`
  const cached = observerClients.get(connectionId)
  if (
    cached !== undefined &&
    cached.http === http &&
    cached.signature === signature
  ) {
    return cached.client
  }

  const client = new RedmineClient(http, {
    ...config,
    pageSpacingMs: RedmineClient.PRODUCTION_PAGE_SPACING_MS,
  })
  observerClients.set(connectionId, { signature, http, client })
  return client
}

export const readRedmineTimeline = async (
  context: AddonContext,
  { scope, date }: Parameters<AddonObserverTimelineProvider>[0],
): Promise<Either<AppError, { items: AddonObserverTimelineItem[] }>> => {
  if (scope.kind !== 'workspace') return Either.success({ items: [] })
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date))
    return Either.failure(
      AppError.ValidationError('REDMINE_OBSERVER_INVALID_DATE'),
    )
  const start = new Date(`${date}T00:00:00`)
  if (!Number.isFinite(start.getTime()))
    return Either.failure(
      AppError.ValidationError('REDMINE_OBSERVER_INVALID_DATE'),
    )

  return inFlightTimeline.run(`${scope.workspaceId}|${date}`, () =>
    loadRedmineTimeline(context, scope.workspaceId, date, start),
  )
}

async function loadRedmineTimeline(
  context: AddonContext,
  workspaceId: string,
  date: string,
  start: Date,
): Promise<Either<AppError, { items: AddonObserverTimelineItem[] }>> {
  const end = new Date(start)
  end.setDate(end.getDate() + 1)
  const connections = await context.core.connections.list(workspaceId, {
    scope: 'own',
  })
  if (connections.isFailure()) return connections.forwardFailure()

  const items: AddonObserverTimelineItem[] = []

  for (const connection of connections.success) {
    if (connection.status !== 'connected') continue
    const connectionScope = {
      workspaceId,
      connectionInstanceId: connection.connectionInstanceId,
    }
    const result = await context.core.connections.withCredentials(
      connectionScope,
      async (credentials, configuration) => {
        const { apiUrl, redmineVersion } = configuration
        const { apiKey, atomKey } = credentials
        if (
          typeof apiUrl !== 'string' ||
          typeof apiKey !== 'string' ||
          typeof atomKey !== 'string' ||
          !apiUrl.trim() ||
          !apiKey.trim() ||
          !atomKey.trim()
        ) {
          return Either.failure(
            AppError.ValidationError('REDMINE_OBSERVER_CONNECTION_INCOMPLETE'),
          )
        }

        let version = 'auto'
        if (typeof redmineVersion === 'string') version = redmineVersion
        const normalizedUrl = apiUrl.replace(/\/+$/, '')
        const activityCacheKey = `${connection.connectionInstanceId}|${date}|${normalizedUrl}`
        const cached = observerActivityCache.get(activityCacheKey)
        if (cached !== undefined && Date.now() < cached.expiresAt) {
          items.push(...cached.items)
          return Either.success()
        }

        const client = getOrCreateObserverClient(
          connection.connectionInstanceId,
          context.http,
          {
            apiUrl,
            apiKey,
            atomKey,
            version,
          },
        )
        const activity = await readRedmineActivity(
          client,
          connection.connectionInstanceId,
          date,
          start,
          end,
        )
        if (activity.isFailure()) return activity.forwardFailure()
        observerActivityCache.set(activityCacheKey, {
          expiresAt: Date.now() + OBSERVER_ACTIVITY_TTL_MS,
          items: activity.success,
        })
        items.push(...activity.success)
        return Either.success()
      },
    )
    if (result.isFailure()) return result.forwardFailure()
  }

  return Either.success({
    items: items.sort((first, second) =>
      first.startedAt.localeCompare(second.startedAt),
    ),
  })
}

export async function readRedmineActivity(
  client: RedmineClient,
  connectionId: string,
  date: string,
  start: Date,
  end: Date,
): Promise<Either<AppError, AddonObserverTimelineItem[]>> {
  const profile = await client.getCurrentUser()
  if (profile.isFailure()) return profile.forwardFailure()

  const userId = String(profile.success.user.id)
  const [feed, timeEntries] = await Promise.all([
    client.getActivityAtom({ user_id: userId, show_issues: '1', from: date }),
    readRecentTimeEntries(client, userId, date),
  ])
  if (feed.isFailure()) return feed.forwardFailure()
  if (timeEntries.isFailure()) return timeEntries.forwardFailure()

  const items = new Map<string, AddonObserverTimelineItem>()

  for (const entry of NativeAtomParser.parseEntries(feed.success)) {
    const occurredAt = withinDay(entry.updated, start, end)
    if (occurredAt === null) continue
    const match = /\/issues\/(\d+)(?:#change-(\d+))?$/.exec(entry.id)
    const issueId = match?.at(1)
    if (issueId === undefined) continue

    const journalId = match?.at(2)
    const task = `#${issueId}`
    const issueUrl = `${client.getApiUrl()}/issues/${issueId}`
    if (journalId !== undefined) {
      const itemId = `${connectionId}:journal:${journalId}`
      const sourceUrl = `${issueUrl}#change-${journalId}`
      const { metadata, ...description } = describeJournal(entry, issueId)
      items.set(itemId, {
        itemId,
        ...description,
        startedAt: occurredAt,
        endedAt: occurredAt,
        durationSeconds: 0,
        availableActions: [],
        metadata: {
          ...metadata,
          correlationKey: task,
          sourceUrl,
          journalId,
          issueId,
        },
      })
      continue
    }

    const itemId = `${connectionId}:issue:${issueId}`
    items.set(itemId, {
      itemId,
      title: `Criou a tarefa ${task}`,
      subtitle: entry.title,
      eventGroup: { id: 'issue-created', label: 'Tarefas criadas' },
      startedAt: occurredAt,
      endedAt: occurredAt,
      durationSeconds: 0,
      availableActions: [],
      metadata: { correlationKey: task, sourceUrl: issueUrl },
    })
  }

  for (const entry of timeEntries.success.response.time_entries) {
    const occurredAt = withinDay(entry.created_on, start, end)
    if (occurredAt === null) continue
    const itemId = `${connectionId}:time-entry:${entry.id}`
    const metadata: Record<string, string | number> = {
      reportedSeconds: Math.round(entry.hours * 3600),
      spentOn: entry.spent_on,
      sourceUrl: `${client.getApiUrl()}/time_entries/${entry.id}/edit`,
    }
    let target = entry.project.name
    if (entry.issue !== undefined) {
      target = `#${entry.issue.id}`
      metadata.correlationKey = target
    }
    let title = `Registrou horas em ${target}`
    if (!timeEntries.success.byAuthor)
      title = `Horas registradas em seu nome em ${target}`

    items.set(itemId, {
      itemId,
      title,
      subtitle: `${entry.hours} h · ${entry.spent_on}`,
      eventGroup: { id: 'time-logged', label: 'Apontamentos' },
      startedAt: occurredAt,
      endedAt: occurredAt,
      durationSeconds: 0,
      availableActions: [],
      metadata,
    })
  }

  return Either.success(Array.from(items.values()))
}

function describeJournal(
  entry: AtomEntryDTO,
  issueId: string,
): Pick<AddonObserverTimelineItem, 'title' | 'subtitle' | 'eventGroup'> & {
  readonly metadata: Readonly<Record<string, string | boolean>>
} {
  const task = `#${issueId}`
  // Redmine inserts the journal's new status between the issue number and subject.
  const titlePattern = new RegExp(` ${task}(?: \\((.+?)\\))?: (.+)$`, 'u')
  const titleMatch = titlePattern.exec(entry.title)
  const newStatus = titleMatch?.at(1)
  let subtitle = entry.title
  const subject = titleMatch?.at(2)
  if (subject !== undefined) subtitle = subject

  const hasNote = entry.contentHtml.trim().length > 0
  const metadata: Record<string, string | boolean> = {
    eventType: 'issue_journal_entry',
    summary: `History entry for issue ${task}.`,
  }
  if (hasNote) metadata.hasNote = true

  if (newStatus === undefined) {
    if (hasNote) {
      metadata.summary = `History entry with a note for issue ${task}.`
      return {
        title: `Nota no histórico da tarefa ${task}`,
        subtitle,
        eventGroup: { id: 'issue-note', label: 'Notas no histórico' },
        metadata,
      }
    }

    return {
      title: `Atualização no histórico da tarefa ${task}`,
      subtitle,
      eventGroup: { id: 'issue-journal', label: 'Histórico de tarefas' },
      metadata,
    }
  }

  metadata.newStatus = newStatus
  metadata.summary = `Changed the status of issue ${task} to "${newStatus}".`
  subtitle = `Novo status: ${newStatus} · ${subtitle}`
  if (hasNote) {
    metadata.summary += ' The history entry includes a note.'
    subtitle = `Com nota no histórico · ${subtitle}`
  }

  return {
    title: `Mudou o status da tarefa ${task}`,
    subtitle,
    eventGroup: { id: 'status-changed', label: 'Mudanças de status' },
    metadata,
  }
}

async function readRecentTimeEntries(
  client: RedmineClient,
  userId: string,
  date: string,
): Promise<
  Either<AppError, { response: RedmineTimeEntriesResponse; byAuthor: boolean }>
> {
  let byAuthor = client.getVersion() !== '3.4'

  if (client.getVersion() === 'auto') {
    const cachedSupport = client.getAuthorFilterSupported()
    if (cachedSupport !== undefined) {
      byAuthor = cachedSupport
    }

    if (cachedSupport === undefined) {
      // Older Redmine versions silently ignore the author filter. No author has ID 0.
      const probe = await client.listTimeEntries({
        ...authorFilter('0'),
        limit: '1',
      })
      if (probe.isFailure()) return probe.forwardFailure()
      byAuthor = probe.success.total_count === 0
      client.setAuthorFilterSupported(byAuthor)
    }
  }

  const params: Record<string, string> = { limit: '100' }
  if (byAuthor)
    Object.assign(params, authorFilter(userId), { sort: 'created_on:desc' })
  if (!byAuthor)
    Object.assign(params, { user_id: userId, from: date, to: date })
  const result = await client.listTimeEntries(params)
  if (result.isFailure()) return result.forwardFailure()
  return Either.success({ response: result.success, byAuthor })
}

function authorFilter(userId: string): Record<string, string> {
  return {
    set_filter: '1',
    'f[]': 'author_id',
    'op[author_id]': '=',
    'v[author_id][]': userId,
  }
}

function withinDay(timestamp: string, start: Date, end: Date): string | null {
  const instant = Date.parse(timestamp)
  if (
    !Number.isFinite(instant) ||
    instant < start.getTime() ||
    instant >= end.getTime()
  )
    return null
  return new Date(instant).toISOString()
}
