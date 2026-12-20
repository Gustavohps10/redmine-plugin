import {
  AppError,
  CreatedTaskResult,
  Either,
  ITaskProvider,
  PagedResultDTO,
  PaginationOptionsDTO,
  TaskDTO,
  UpdatedTaskResult,
} from '@rastrokit/sdk'

import { InFlightRequests } from '../../../client/InFlightRequests'
import {
  AtomEntryDTO,
  NativeAtomParser,
} from '../../../client/NativeAtomParser'
import { RedmineClient } from '../../../client/RedmineClient'
import { RedmineIssueAPI } from '../../../types/redmine'

class AtomTaskMatcher {
  public static wasMentioned(
    entry: AtomEntryDTO,
    userNames: { fullName: string; firstName: string },
  ): boolean {
    if (!userNames.fullName && !userNames.firstName) return true

    const fullName = userNames.fullName
      ? userNames.fullName.trim().toLowerCase()
      : ''
    const firstName = userNames.firstName
      ? userNames.firstName.trim().toLowerCase()
      : ''

    const rawBlock = entry.rawXmlBlock ? entry.rawXmlBlock : ''
    const searchableText =
      `${entry.authorName} ${entry.title} ${entry.contentHtml} ${rawBlock}`.toLowerCase()

    if (fullName && searchableText.includes(fullName)) return true
    if (firstName && searchableText.includes(firstName)) return true

    return false
  }

  public static toTaskDTO(entry: AtomEntryDTO, apiUrl: string): TaskDTO | null {
    const issueIdMatch = entry.title.match(/#(\d+)/)
    if (!issueIdMatch) return null
    const issueId = issueIdMatch[1]

    const statusMatch = entry.title.match(/\((.*?)\):/)
    const currentStatusName = statusMatch ? statusMatch[1].trim() : ''

    const titleParts = entry.title.split('): ')
    const cleanTitle =
      titleParts.length > 1
        ? titleParts[1].replace(/\)+$/, '').trim()
        : entry.title

    const projectName = entry.title.includes(' - ')
      ? entry.title.split(' - ')[0].trim()
      : undefined

    const updatedAtDate = new Date(entry.updated)

    return {
      id: issueId,
      url: apiUrl ? `${apiUrl}/issues/${issueId}` : undefined,
      title: cleanTitle,
      projectName,
      status: {
        id: '0',
        name: currentStatusName,
      },
      author: entry.authorName
        ? {
            name: entry.authorName,
          }
        : undefined,
      createdAt: updatedAtDate,
      updatedAt: updatedAtDate,
    }
  }
}

function isNumericToken(raw: string): boolean {
  return /^[1-9]\d*$/.test(raw.trim())
}

function issueMatchesMemberCustomField(
  issue: RedmineIssueAPI,
  cfId: string,
  memberId: string,
): boolean {
  if (!issue.custom_fields) return false

  for (const field of issue.custom_fields) {
    if (String(field.id) !== cfId) continue

    if (typeof field.value === 'string') {
      return field.value.trim() === memberId
    }

    if (Array.isArray(field.value)) {
      return field.value.some((item) => String(item).trim() === memberId)
    }

    return false
  }

  return false
}

interface NonAdminCustomFieldScan {
  candidateIds: Set<string>
  nonNumericIds: Set<string>
  sawNonMemberMatch: Map<string, boolean>
  sawPositiveNumericValue: Set<string>
}

function collectNonAdminCustomFieldCandidates(
  issues: readonly RedmineIssueAPI[],
  memberId: string,
): NonAdminCustomFieldScan {
  const candidateIds = new Set<string>()
  const nonNumericIds = new Set<string>()
  const sawNonMemberMatch = new Map<string, boolean>()
  const sawPositiveNumericValue = new Set<string>()

  for (const issue of issues) {
    if (!issue.custom_fields) continue

    for (const field of issue.custom_fields) {
      const cfId = String(field.id)
      candidateIds.add(cfId)

      if (field.value === undefined || field.value === null) {
        sawNonMemberMatch.set(cfId, true)
        continue
      }

      if (typeof field.value === 'string') {
        const trimmed = field.value.trim()
        if (trimmed.length === 0) {
          sawNonMemberMatch.set(cfId, true)
          continue
        }
        if (!isNumericToken(trimmed)) {
          nonNumericIds.add(cfId)
          continue
        }
        sawPositiveNumericValue.add(cfId)
        if (trimmed !== memberId) {
          sawNonMemberMatch.set(cfId, true)
        }
        continue
      }

      if (Array.isArray(field.value)) {
        if (field.value.length === 0) {
          sawNonMemberMatch.set(cfId, true)
          continue
        }
        let hasInvalidToken = false
        let containsMember = false
        let hasPositiveItem = false
        for (const item of field.value) {
          const itemStr = String(item).trim()
          if (itemStr.length === 0) continue
          if (!isNumericToken(itemStr)) {
            hasInvalidToken = true
            break
          }
          hasPositiveItem = true
          if (itemStr === memberId) {
            containsMember = true
          }
        }
        if (hasInvalidToken) {
          nonNumericIds.add(cfId)
          continue
        }
        if (hasPositiveItem) {
          sawPositiveNumericValue.add(cfId)
        }
        if (!containsMember) {
          sawNonMemberMatch.set(cfId, true)
        }
      }
    }
  }

  return {
    candidateIds,
    nonNumericIds,
    sawNonMemberMatch,
    sawPositiveNumericValue,
  }
}

function minCutoffMs(
  current: number | undefined,
  incoming: number | undefined,
): number | undefined {
  if (incoming === undefined) return current
  if (current === undefined) return incoming
  return Math.min(current, incoming)
}

function finalizePullBatch(
  tasksMap: Map<string, TaskDTO>,
  batch: number,
  saturatedCutoffMs?: number,
): TaskDTO[] {
  const candidates: TaskDTO[] = []

  for (const task of tasksMap.values()) {
    if (
      saturatedCutoffMs !== undefined &&
      task.updatedAt.getTime() > saturatedCutoffMs
    ) {
      continue
    }
    candidates.push(task)
  }

  candidates.sort((a, b) => {
    const timeDiff = a.updatedAt.getTime() - b.updatedAt.getTime()
    if (timeDiff !== 0) return timeDiff
    return Number(a.id) - Number(b.id)
  })

  if (
    saturatedCutoffMs !== undefined &&
    batch > 0 &&
    candidates.length > batch
  ) {
    return candidates.slice(0, batch)
  }

  return candidates
}

export class RedmineTaskProvider implements ITaskProvider {
  private readonly inFlightPulls = new InFlightRequests<
    Either<AppError, TaskDTO[]>
  >()

  private recentLoggedTaskIdsCache: {
    memberId: string
    timestamp: number
    taskIds: string[]
  } | null = null

  private targetUserCache: {
    memberId: string
    fullName: string
    firstName: string
  } | null = null

  constructor(private readonly client: RedmineClient) {}

  public async pull(
    memberId: string,
    checkpoint: { updatedAt: Date; id: string },
    batch: number,
  ): Promise<Either<AppError, TaskDTO[]>> {
    const checkpointMs = Number.isNaN(checkpoint.updatedAt.getTime())
      ? 0
      : checkpoint.updatedAt.getTime()
    const key = `${memberId}:${checkpointMs}:${checkpoint.id}:${batch}`

    return this.inFlightPulls.run(key, () => {
      if (this.client.hasAtomFeed()) {
        return this.pullViaAtom(memberId, checkpoint, batch)
      }

      return this.pullViaRest(memberId, checkpoint, batch)
    })
  }

  private async resolveTargetUser(
    memberId: string,
  ): Promise<{ fullName: string; firstName: string }> {
    if (this.targetUserCache && this.targetUserCache.memberId === memberId) {
      return this.targetUserCache
    }

    const userRes = await this.client.getUserById(memberId)
    if (userRes.isFailure()) {
      return { fullName: '', firstName: '' }
    }

    const u = userRes.success.user
    const resolved = {
      memberId,
      fullName: `${u.firstname} ${u.lastname}`.trim().toLowerCase(),
      firstName: u.firstname.trim().toLowerCase(),
    }
    this.targetUserCache = resolved
    return resolved
  }

  private async fetchRawIssuesByFilter(
    extraParams: Record<string, string>,
    checkpoint: { updatedAt: Date; id: string },
    batch: number,
  ): Promise<
    Either<
      AppError,
      {
        issues: RedmineIssueAPI[]
        tasks: TaskDTO[]
        saturatedCutoffMs?: number
      }
    >
  > {
    const effectiveLimit = batch > 0 ? Math.min(batch, 100) : 100
    const params: Record<string, string> = {
      status_id: '*',
      sort: 'updated_on:asc,id:asc',
      limit: String(effectiveLimit),
      ...extraParams,
    }

    const checkpointDate = checkpoint.updatedAt
    const hasValidCheckpoint =
      checkpointDate &&
      !isNaN(checkpointDate.getTime()) &&
      checkpointDate.getTime() > 0

    if (hasValidCheckpoint) {
      params.updated_on = `>=${checkpointDate.toISOString().split('.')[0]}Z`
    }

    const issuesResult = await this.client.listIssues(params)
    if (issuesResult.isFailure()) return issuesResult.forwardFailure()

    const rawIssues = issuesResult.success.issues
    let saturatedCutoffMs: number | undefined
    if (rawIssues.length >= effectiveLimit) {
      const lastRaw = rawIssues[rawIssues.length - 1]
      if (lastRaw !== undefined) {
        const parsedMs = new Date(lastRaw.updated_on).getTime()
        if (Number.isFinite(parsedMs)) {
          saturatedCutoffMs = parsedMs
        }
      }
    }

    const filteredRaw: RedmineIssueAPI[] = []
    const mappedTasks: TaskDTO[] = []

    for (const issue of rawIssues) {
      const task = this.mapIssueToTaskDTO(issue)

      if (hasValidCheckpoint) {
        const issueTime = task.updatedAt.getTime()
        const checkTime = checkpointDate.getTime()
        if (issueTime < checkTime) continue
        if (issueTime === checkTime && Number(task.id) <= Number(checkpoint.id))
          continue
      }

      filteredRaw.push(issue)
      mappedTasks.push(task)
      if (mappedTasks.length >= effectiveLimit) break
    }

    return Either.success({
      issues: filteredRaw,
      tasks: mappedTasks,
      saturatedCutoffMs,
    })
  }

  private async fetchAssignedTasks(
    memberId: string,
    checkpoint: { updatedAt: Date; id: string },
    batch: number,
  ): Promise<
    Either<
      AppError,
      {
        issues: RedmineIssueAPI[]
        tasks: TaskDTO[]
        saturatedCutoffMs?: number
      }
    >
  > {
    const filter: Record<string, string> = {}
    if (memberId) filter.assigned_to_id = memberId
    return this.fetchRawIssuesByFilter(filter, checkpoint, batch)
  }

  private async ensureUserCustomFieldsDiscovered(
    memberId: string,
    seenIssues: readonly RedmineIssueAPI[],
  ): Promise<Either<AppError, void>> {
    if (!memberId) return Either.success(undefined)

    if (!this.client.isAdminCustomFieldsChecked()) {
      const fieldsRes = await this.client.getCustomFields()
      if (fieldsRes.isSuccess()) {
        const userFieldIds: string[] = []
        for (const cf of fieldsRes.success.custom_fields) {
          if (cf.customized_type === 'issue' && cf.field_format === 'user') {
            userFieldIds.push(String(cf.id))
          }
        }
        this.client.markAdminCustomFieldsResolved(userFieldIds)
        return Either.success(undefined)
      }

      const status = fieldsRes.failure.statusCode
      if (status === 401 || status === 429 || status >= 500) {
        return fieldsRes.forwardFailure()
      }

      this.client.markAdminCustomFieldsUnavailable()
    }

    if (this.client.isAdminCustomFieldsAvailable()) {
      return Either.success(undefined)
    }

    const inspectionIssues: RedmineIssueAPI[] = [...seenIssues]
    let sampleTotalCount = Math.max(
      seenIssues.length,
      this.client.getNonAdminSampleTotalCount(),
    )

    if (!this.client.isNonAdminSampleProbed()) {
      const sampleRes = await this.client.listIssues({
        status_id: '*',
        sort: 'updated_on:desc',
        limit: '50',
      })
      if (sampleRes.isFailure()) {
        const status = sampleRes.failure.statusCode
        if (
          status === 401 ||
          status === 403 ||
          status === 429 ||
          status >= 500
        ) {
          return sampleRes.forwardFailure()
        }
        this.client.markNonAdminSampleProbed(sampleTotalCount)
      }
      if (sampleRes.isSuccess()) {
        inspectionIssues.push(...sampleRes.success.issues)
        sampleTotalCount = Math.max(
          sampleTotalCount,
          sampleRes.success.total_count,
        )
      }
    }

    if (inspectionIssues.length === 0) {
      this.client.markNonAdminSampleProbed(sampleTotalCount)
      return Either.success(undefined)
    }

    const scan = collectNonAdminCustomFieldCandidates(
      inspectionIssues,
      memberId,
    )
    const knownSet = new Set(this.client.getParticipationCustomFieldIds())

    for (const cfId of scan.candidateIds) {
      if (scan.nonNumericIds.has(cfId)) {
        this.client.markRejectedParticipationCustomField(cfId)
        continue
      }
      if (!scan.sawPositiveNumericValue.has(cfId)) {
        continue
      }
      if (
        this.client.isRejectedParticipationCustomField(cfId) ||
        knownSet.has(cfId)
      ) {
        continue
      }

      const probeRes = await this.client.listIssues(
        {
          status_id: '*',
          limit: '5',
          [`cf_${cfId}`]: 'me',
        },
        { ignoreForbiddenCooldown: true },
      )
      if (probeRes.isFailure()) {
        const status = probeRes.failure.statusCode
        if (
          status === 401 ||
          status === 403 ||
          status === 429 ||
          status >= 500
        ) {
          return probeRes.forwardFailure()
        }
        this.client.markRejectedParticipationCustomField(cfId)
        continue
      }

      const returned = probeRes.success.issues
      const hasMismatch = returned.some(
        (iss) => !issueMatchesMemberCustomField(iss, cfId, memberId),
      )
      if (hasMismatch) {
        this.client.markRejectedParticipationCustomField(cfId)
        continue
      }

      if (
        returned.length > 0 &&
        (probeRes.success.total_count < sampleTotalCount ||
          scan.sawNonMemberMatch.get(cfId) === true)
      ) {
        this.client.markDiscoveredParticipationCustomField(cfId)
        knownSet.add(cfId)
        continue
      }

      this.client.markRejectedParticipationCustomField(cfId)
    }

    this.client.markNonAdminSampleProbed(sampleTotalCount)
    return Either.success(undefined)
  }

  private async fetchSupplementaryUserTasks(
    memberId: string,
    checkpoint: { updatedAt: Date; id: string },
    batch: number,
    tasksMap: Map<string, TaskDTO>,
    seenIssues: RedmineIssueAPI[],
  ): Promise<Either<AppError, number | undefined>> {
    if (!memberId) return Either.success(undefined)

    let saturatedCutoffMs: number | undefined
    const participatedFilters: Record<string, string>[] = []
    if (this.client.getSyncParticipatedIssues()) {
      participatedFilters.push(
        { updated_by: memberId },
        { watcher_id: memberId },
      )
    }

    for (const filter of participatedFilters) {
      const res = await this.fetchRawIssuesByFilter(filter, checkpoint, batch)
      if (res.isFailure()) {
        if (
          res.failure.statusCode === 401 ||
          res.failure.statusCode === 403 ||
          res.failure.statusCode === 429 ||
          res.failure.statusCode >= 500
        ) {
          return res.forwardFailure()
        }
        continue
      }

      saturatedCutoffMs = minCutoffMs(
        saturatedCutoffMs,
        res.success.saturatedCutoffMs,
      )
      seenIssues.push(...res.success.issues)
      for (const task of res.success.tasks) {
        if (!tasksMap.has(task.id)) {
          tasksMap.set(task.id, task)
        }
      }
    }

    const discoveryRes = await this.ensureUserCustomFieldsDiscovered(
      memberId,
      seenIssues,
    )
    if (discoveryRes.isFailure()) return discoveryRes.forwardFailure()

    for (const cfId of this.client.getParticipationCustomFieldIds()) {
      const res = await this.fetchRawIssuesByFilter(
        { [`cf_${cfId}`]: 'me' },
        checkpoint,
        batch,
      )
      if (res.isFailure()) {
        if (
          res.failure.statusCode === 401 ||
          res.failure.statusCode === 403 ||
          res.failure.statusCode === 429 ||
          res.failure.statusCode >= 500
        ) {
          return res.forwardFailure()
        }
        continue
      }

      saturatedCutoffMs = minCutoffMs(
        saturatedCutoffMs,
        res.success.saturatedCutoffMs,
      )
      for (let i = 0; i < res.success.tasks.length; i += 1) {
        const rawIssue = res.success.issues[i]
        const task = res.success.tasks[i]
        if (
          rawIssue !== undefined &&
          rawIssue.custom_fields !== undefined &&
          !issueMatchesMemberCustomField(rawIssue, cfId, memberId)
        ) {
          continue
        }
        if (task !== undefined && !tasksMap.has(task.id)) {
          tasksMap.set(task.id, task)
        }
      }
    }

    return Either.success(saturatedCutoffMs)
  }

  private async fetchLoggedTaskIds(memberId: string): Promise<string[]> {
    if (!memberId) return []

    const now = Date.now()
    if (
      this.recentLoggedTaskIdsCache &&
      this.recentLoggedTaskIdsCache.memberId === memberId &&
      now - this.recentLoggedTaskIdsCache.timestamp < 120_000
    ) {
      return this.recentLoggedTaskIdsCache.taskIds
    }

    const ninetyDaysAgo = new Date()
    ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90)
    const fromStr = ninetyDaysAgo.toISOString().split('T')[0]

    const taskIdsSet = new Set<string>()
    let offset = 0
    const limit = 100
    const MAX_PAGES = 5

    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await this.client.listTimeEntries({
        user_id: memberId,
        from: fromStr,
        limit: String(limit),
        offset: String(offset),
      })

      if (result.isFailure()) break

      const entries = result.success.time_entries
      if (entries.length === 0) break

      for (const entry of entries) {
        if (entry.issue?.id) {
          taskIdsSet.add(String(entry.issue.id))
        }
      }

      if (entries.length < limit) break
      offset += limit
    }

    const taskIds = Array.from(taskIdsSet)
    this.recentLoggedTaskIdsCache = {
      memberId,
      timestamp: now,
      taskIds,
    }

    return taskIds
  }

  private async pullViaAtom(
    memberId: string,
    checkpoint: { updatedAt: Date; id: string },
    batch: number,
  ): Promise<Either<AppError, TaskDTO[]>> {
    const apiUrl = this.client.getApiUrl()
    const checkpointDate = checkpoint.updatedAt
    const hasValidCheckpoint =
      checkpointDate &&
      !isNaN(checkpointDate.getTime()) &&
      checkpointDate.getTime() > 0
    const checkpointTime = hasValidCheckpoint ? checkpointDate.getTime() : 0
    const isInitialPull = !hasValidCheckpoint

    let targetUser = { fullName: '', firstName: '' }
    if (memberId) {
      targetUser = await this.resolveTargetUser(memberId)
    }

    const tasksMap = new Map<string, TaskDTO>()
    const seenIssues: RedmineIssueAPI[] = []
    const atomStubIds = new Set<string>()

    const assignedRes = await this.fetchAssignedTasks(
      memberId,
      checkpoint,
      batch,
    )
    if (assignedRes.isFailure() && assignedRes.failure.statusCode !== 404) {
      return assignedRes.forwardFailure()
    }

    let saturatedCutoffMs: number | undefined
    if (assignedRes.isSuccess()) {
      saturatedCutoffMs = minCutoffMs(
        saturatedCutoffMs,
        assignedRes.success.saturatedCutoffMs,
      )
      seenIssues.push(...assignedRes.success.issues)
      for (const task of assignedRes.success.tasks) {
        tasksMap.set(task.id, task)
      }
    }

    const supplementaryRes = await this.fetchSupplementaryUserTasks(
      memberId,
      checkpoint,
      batch,
      tasksMap,
      seenIssues,
    )
    if (supplementaryRes.isFailure()) return supplementaryRes.forwardFailure()
    saturatedCutoffMs = minCutoffMs(saturatedCutoffMs, supplementaryRes.success)

    const atomRes = await this.client.getActivityAtom({
      show_issues: '1',
      show_time_entries: '1',
    })
    if (assignedRes.isFailure() && atomRes.isFailure()) {
      return assignedRes.forwardFailure()
    }

    if (atomRes.isSuccess()) {
      const rawXml = String(atomRes.success).trim()
      if (
        !rawXml.toLowerCase().startsWith('<!doctype html') &&
        rawXml.includes('<feed')
      ) {
        const entries = NativeAtomParser.parseEntries(rawXml)
        for (const entry of entries) {
          const entryTime = new Date(entry.updated).getTime()
          const task = AtomTaskMatcher.toTaskDTO(entry, apiUrl)
          if (!task) continue

          if (
            entryTime < checkpointTime ||
            (entryTime === checkpointTime && task.id === checkpoint.id)
          ) {
            continue
          }

          if (!AtomTaskMatcher.wasMentioned(entry, targetUser)) continue

          if (!tasksMap.has(task.id)) {
            tasksMap.set(task.id, task)
            atomStubIds.add(task.id)
          }
        }
      }
    }

    let idsToEnrich: string[] = []
    if (isInitialPull && memberId) {
      const loggedTaskIds = await this.fetchLoggedTaskIds(memberId)
      const missingLoggedIds = loggedTaskIds.filter((id) => !tasksMap.has(id))
      idsToEnrich.push(...missingLoggedIds)
    }

    const rawAtomIds = Array.from(atomStubIds)

    idsToEnrich = Array.from(new Set([...idsToEnrich, ...rawAtomIds]))

    if (idsToEnrich.length > 0) {
      const enrichedTasksRes = await this.fetchEnrichedTasks(idsToEnrich)
      if (enrichedTasksRes.isSuccess() && enrichedTasksRes.success.length > 0) {
        for (const enriched of enrichedTasksRes.success) {
          tasksMap.set(enriched.id, enriched)
        }
      }
    }

    const candidateTasks = finalizePullBatch(tasksMap, batch, saturatedCutoffMs)

    return Either.success(candidateTasks)
  }

  private async fetchEnrichedTasks(
    issueIds: string[],
  ): Promise<Either<AppError, TaskDTO[]>> {
    const tasks: TaskDTO[] = []
    const BATCH_SIZE = 100

    for (let i = 0; i < issueIds.length; i += BATCH_SIZE) {
      const chunk = issueIds.slice(i, i + BATCH_SIZE)
      const issuesRes = await this.client.listIssues({
        issue_id: chunk.join(','),
        status_id: '*',
        limit: String(BATCH_SIZE),
      })

      if (issuesRes.isFailure()) return issuesRes.forwardFailure()

      for (const issue of issuesRes.success.issues) {
        tasks.push(this.mapIssueToTaskDTO(issue))
      }
    }

    return Either.success(tasks)
  }

  private async pullViaRest(
    memberId: string,
    checkpoint: { updatedAt: Date; id: string },
    batch: number,
  ): Promise<Either<AppError, TaskDTO[]>> {
    const assignedRes = await this.fetchAssignedTasks(
      memberId,
      checkpoint,
      batch,
    )
    if (assignedRes.isFailure()) return assignedRes.forwardFailure()

    const tasksMap = new Map<string, TaskDTO>()
    const seenIssues: RedmineIssueAPI[] = [...assignedRes.success.issues]
    let saturatedCutoffMs = assignedRes.success.saturatedCutoffMs
    for (const task of assignedRes.success.tasks) {
      tasksMap.set(task.id, task)
    }

    const supplementaryRes = await this.fetchSupplementaryUserTasks(
      memberId,
      checkpoint,
      batch,
      tasksMap,
      seenIssues,
    )
    if (supplementaryRes.isFailure()) return supplementaryRes.forwardFailure()
    saturatedCutoffMs = minCutoffMs(saturatedCutoffMs, supplementaryRes.success)

    const checkpointDate = checkpoint.updatedAt
    const hasValidCheckpoint =
      checkpointDate &&
      !isNaN(checkpointDate.getTime()) &&
      checkpointDate.getTime() > 0
    const isInitialPull = !hasValidCheckpoint

    if (isInitialPull && memberId) {
      const loggedTaskIds = await this.fetchLoggedTaskIds(memberId)
      const missingLoggedIds = loggedTaskIds.filter((id) => !tasksMap.has(id))
      if (missingLoggedIds.length > 0) {
        const enrichedRes = await this.fetchEnrichedTasks(missingLoggedIds)
        if (enrichedRes.isSuccess()) {
          for (const enriched of enrichedRes.success) {
            tasksMap.set(enriched.id, enriched)
          }
        }
      }
    }

    const candidateTasks = finalizePullBatch(tasksMap, batch, saturatedCutoffMs)

    return Either.success(candidateTasks)
  }

  public async findAll(
    pagination?: PaginationOptionsDTO,
  ): Promise<Either<AppError, PagedResultDTO<TaskDTO>>> {
    const page = pagination?.page ? pagination.page : 1
    const pageSize = pagination?.pageSize ? pagination.pageSize : 25
    const offset = (page - 1) * pageSize

    const params: Record<string, string> = {
      status_id: '*',
      limit: String(pageSize),
      offset: String(offset),
    }

    if (pagination && pagination.ids && pagination.ids.length > 0) {
      params.issue_id = pagination.ids.join(',')
    }

    if (pagination && pagination.search && pagination.search.trim()) {
      params.subject = `~${pagination.search.trim()}`
    }

    const issuesResult = await this.client.listIssues(params)
    if (issuesResult.isFailure()) return issuesResult.forwardFailure()

    const items = issuesResult.success.issues.map((issue: RedmineIssueAPI) =>
      this.mapIssueToTaskDTO(issue),
    )

    return Either.success({
      items,
      total: issuesResult.success.total_count,
      page,
      pageSize,
    })
  }

  public async findById(id: string): Promise<Either<AppError, TaskDTO | null>> {
    const issueResult = await this.client.getIssueById(id)
    if (issueResult.isFailure()) {
      if (issueResult.failure.statusCode === 404) return Either.success(null)
      return issueResult.forwardFailure()
    }

    const task = this.mapIssueToTaskDTO(issueResult.success.issue)
    return Either.success(task)
  }

  public async create(
    task: TaskDTO,
  ): Promise<Either<AppError, CreatedTaskResult>> {
    return Either.success({
      id: task.id,
      updatedAt: task.updatedAt,
    })
  }

  public async update(
    task: TaskDTO,
  ): Promise<Either<AppError, UpdatedTaskResult>> {
    return Either.success({
      id: task.id,
      updatedAt: task.updatedAt,
    })
  }

  public async delete(id: string): Promise<Either<AppError, void>> {
    return Either.success(undefined)
  }

  private mapIssueToTaskDTO(issue: RedmineIssueAPI): TaskDTO {
    const apiUrl = this.client.getApiUrl()
    const task: TaskDTO = {
      id: String(issue.id),
      title: issue.subject,
      description: issue.description ? issue.description : undefined,
      url: apiUrl ? `${apiUrl}/issues/${issue.id}` : undefined,
      projectName: issue.project ? issue.project.name : undefined,
      status: {
        id: String(issue.status.id),
        name: issue.status.name,
      },
      createdAt: new Date(issue.created_on),
      updatedAt: new Date(issue.updated_on),
    }

    if (issue.priority) {
      task.priority = {
        id: String(issue.priority.id),
        name: issue.priority.name,
      }
    }

    if (issue.author) {
      task.author = {
        id: String(issue.author.id),
        name: issue.author.name,
      }
    }

    if (issue.assigned_to) {
      task.assignedTo = {
        id: String(issue.assigned_to.id),
        name: issue.assigned_to.name,
      }
    }

    if (issue.tracker) {
      task.tracker = {
        id: String(issue.tracker.id),
        name: issue.tracker.name,
      }
    }

    if (issue.start_date) task.startDate = new Date(issue.start_date)
    if (issue.due_date) task.dueDate = new Date(issue.due_date)
    if (typeof issue.done_ratio === 'number') task.doneRatio = issue.done_ratio
    if (typeof issue.spent_hours === 'number')
      task.spentHours = issue.spent_hours

    return task
  }
}
