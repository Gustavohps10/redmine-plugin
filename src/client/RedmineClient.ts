import {
  AddonConnectionContext,
  AppError,
  Either,
  IHttpClient,
} from '@rastrokit/sdk'

import {
  RedmineActivitiesResponse,
  RedmineCreateTimeEntryPayload,
  RedmineGroupsResponse,
  RedmineIssueCategoriesResponse,
  RedmineIssueRelationsResponse,
  RedmineIssueResponse,
  RedmineIssuesResponse,
  RedmineMembershipsResponse,
  RedminePrioritiesResponse,
  RedmineProjectsResponse,
  RedmineQueriesResponse,
  RedmineStatusesResponse,
  RedmineTimeEntriesResponse,
  RedmineTimeEntryResponse,
  RedmineTrackersResponse,
  RedmineUpdateTimeEntryPayload,
  RedmineUserResponse,
  RedmineUsersResponse,
  RedmineVersionsResponse,
} from '../types/redmine'
import { InFlightRequests } from './InFlightRequests'
import {
  isRedmineActivitiesResponse,
  isRedmineGroupsResponse,
  isRedmineIssueCategoriesResponse,
  isRedmineIssueRelationsResponse,
  isRedmineIssueResponse,
  isRedmineIssuesResponse,
  isRedmineMembershipsResponse,
  isRedminePrioritiesResponse,
  isRedmineProjectsResponse,
  isRedmineQueriesResponse,
  isRedmineStatusesResponse,
  isRedmineTimeEntriesResponse,
  isRedmineTimeEntryResponse,
  isRedmineTrackersResponse,
  isRedmineUserResponse,
  isRedmineUsersResponse,
  isRedmineVersionsResponse,
  isTextResponse,
} from './redmine-response-validators'

export interface RedmineClientConfig {
  apiUrl: string
  apiKey: string
  atomKey?: string
  version?: string
}

export class RedmineClient {
  private static readonly USER_CACHE_TTL_MS = 15 * 60_000
  private static readonly DEFAULT_COOLDOWN_MS = 60_000
  private static readonly CONSECUTIVE_403_WINDOW_MS = 10_000

  private readonly apiUrl: string
  private readonly apiKey: string
  private readonly atomKey: string
  private readonly version: string
  private readonly httpClient: IHttpClient
  private cachedCurrentUser: {
    expiresAt: number
    value: RedmineUserResponse
  } | null = null
  private blockedUntilMs = 0
  private consecutiveForbiddenCount = 0
  private lastForbiddenAtMs = 0
  private readonly inFlightUsers = new InFlightRequests<
    Either<AppError, RedmineUserResponse>
  >()
  private readonly inFlightIssues = new InFlightRequests<
    Either<AppError, RedmineIssuesResponse>
  >()
  private readonly inFlightAtom = new InFlightRequests<
    Either<AppError, string>
  >()
  private static readonly timeEntriesQueues = new Map<string, Promise<void>>()

  private readonly inFlightTimeEntries = new InFlightRequests<
    Either<AppError, RedmineTimeEntriesResponse>
  >()
  private authorFilterSupported: boolean | undefined
  private readonly inFlightActivities = new InFlightRequests<
    Either<AppError, RedmineActivitiesResponse>
  >()
  private readonly inFlightStatuses = new InFlightRequests<
    Either<AppError, RedmineStatusesResponse>
  >()
  private readonly inFlightPriorities = new InFlightRequests<
    Either<AppError, RedminePrioritiesResponse>
  >()
  private readonly inFlightTrackers = new InFlightRequests<
    Either<AppError, RedmineTrackersResponse>
  >()

  constructor(httpClient: IHttpClient, config: RedmineClientConfig) {
    let apiUrl = ''
    if (config.apiUrl) {
      apiUrl = config.apiUrl.replace(/\/+$/, '')
    }
    this.apiUrl = apiUrl

    let apiKey = ''
    if (config.apiKey) {
      apiKey = config.apiKey.trim()
    }
    this.apiKey = apiKey

    let parsedAtomKey = ''
    if (config.atomKey) {
      parsedAtomKey = config.atomKey.trim()
      if (parsedAtomKey.includes('key=')) {
        const match = parsedAtomKey.match(/key=([a-zA-Z0-9]+)/)
        if (match) parsedAtomKey = match[1]
      }
    }
    this.atomKey = parsedAtomKey

    let version = 'auto'
    if (config.version) {
      version = config.version.trim()
    }
    this.version = version

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Accept-Language': 'en-US,en;q=0.9',
    }
    if (this.apiKey) {
      headers['X-Redmine-API-Key'] = this.apiKey
    }

    if (this.apiUrl) {
      this.httpClient = httpClient.withConfig({
        baseURL: this.apiUrl,
        headers,
      })
      return
    }

    this.httpClient = httpClient
  }

  public static fromContext(context: AddonConnectionContext): RedmineClient {
    let apiUrl = ''
    if (context.config && typeof context.config.apiUrl === 'string') {
      apiUrl = context.config.apiUrl
    }
    let apiKey = ''
    if (context.credentials && typeof context.credentials.apiKey === 'string') {
      apiKey = context.credentials.apiKey
    }
    let atomKey = ''
    if (
      context.credentials &&
      typeof context.credentials.atomKey === 'string'
    ) {
      atomKey = context.credentials.atomKey
    }
    let version = 'auto'
    if (context.config && typeof context.config.redmineVersion === 'string') {
      version = context.config.redmineVersion
    }
    return new RedmineClient(context.httpClient, {
      apiUrl,
      apiKey,
      atomKey,
      version,
    })
  }

  public getApiUrl(): string {
    return this.apiUrl
  }

  public hasAtomFeed(): boolean {
    return this.atomKey.length > 0
  }

  public getVersion(): string {
    return this.version
  }

  private isHtmlLoginResponse(raw: string): boolean {
    const trimmed = raw.trimStart().toLowerCase()
    const isHtml =
      trimmed.startsWith('<!doctype html') || trimmed.startsWith('<html')
    if (isHtml) {
      return true
    }
    if (!trimmed.includes('<feed')) {
      return true
    }
    return false
  }

  private validateConfig(): Either<AppError, void> {
    if (!this.apiUrl)
      return Either.failure(
        AppError.ValidationError('URL da API do Redmine não configurada.'),
      )
    if (!this.apiKey)
      return Either.failure(
        AppError.ValidationError(
          'Chave de API (X-Redmine-API-Key) não configurada.',
        ),
      )
    return Either.success(undefined)
  }

  private parseRetryAfterMs(failure: AppError): number {
    const raw = failure.details?.retryAfter
    const first = Array.isArray(raw) ? raw[0] : raw
    const seconds = Number(first)
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(seconds * 1000, 15 * 60_000)
    }

    return RedmineClient.DEFAULT_COOLDOWN_MS
  }

  private buildCooldownError(cooldownMs: number): AppError {
    const remainingSeconds = Math.max(1, Math.ceil(cooldownMs / 1000))
    return AppError.Http(429, 'RATE_LIMIT_COOLDOWN', {
      retryAfter: [String(remainingSeconds)],
    })
  }

  private checkCooldown(): Either<AppError, void> {
    const now = Date.now()
    if (now >= this.blockedUntilMs) return Either.success(undefined)

    return Either.failure(this.buildCooldownError(this.blockedUntilMs - now))
  }

  private async executeRequest<T>(
    operation: () => Promise<Either<AppError, T>>,
  ): Promise<Either<AppError, T>> {
    const cooldown = this.checkCooldown()
    if (cooldown.isFailure()) return cooldown.forwardFailure()

    const result = await operation()
    if (result.isSuccess()) {
      this.consecutiveForbiddenCount = 0
      this.lastForbiddenAtMs = 0
      this.blockedUntilMs = 0
      return result
    }

    const status = result.failure.statusCode
    if (status === 429) {
      this.blockedUntilMs = Date.now() + this.parseRetryAfterMs(result.failure)
      return result
    }

    if (status === 403) {
      const now = Date.now()
      const hasRetryAfter =
        Array.isArray(result.failure.details?.retryAfter) &&
        result.failure.details.retryAfter.length > 0

      if (hasRetryAfter) {
        const cooldownMs = this.parseRetryAfterMs(result.failure)
        this.blockedUntilMs = now + cooldownMs
        return Either.failure(this.buildCooldownError(cooldownMs))
      }

      const withinWindow =
        now - this.lastForbiddenAtMs <= RedmineClient.CONSECUTIVE_403_WINDOW_MS
      this.consecutiveForbiddenCount = withinWindow
        ? this.consecutiveForbiddenCount + 1
        : 1
      this.lastForbiddenAtMs = now

      if (this.consecutiveForbiddenCount >= 2) {
        this.blockedUntilMs = now + RedmineClient.DEFAULT_COOLDOWN_MS
        return Either.failure(
          this.buildCooldownError(RedmineClient.DEFAULT_COOLDOWN_MS),
        )
      }
    }

    return result
  }

  public async getCurrentUser(): Promise<
    Either<AppError, RedmineUserResponse>
  > {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()

    if (
      this.cachedCurrentUser !== null &&
      Date.now() < this.cachedCurrentUser.expiresAt
    ) {
      return Either.success(this.cachedCurrentUser.value)
    }

    const result = await this.inFlightUsers.run('/users/current.json', () =>
      this.executeRequest(() =>
        this.httpClient.get<RedmineUserResponse>('/users/current.json', {
          responseValidator: isRedmineUserResponse,
        }),
      ),
    )

    if (result.isSuccess()) {
      this.cachedCurrentUser = {
        expiresAt: Date.now() + RedmineClient.USER_CACHE_TTL_MS,
        value: result.success,
      }
    }

    return result
  }

  public async getUserById(
    id: string,
  ): Promise<Either<AppError, RedmineUserResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()
    return this.inFlightUsers.run(`/users/${id}.json`, () =>
      this.httpClient.get<RedmineUserResponse>(`/users/${id}.json`, {
        responseValidator: isRedmineUserResponse,
      }),
    )
  }

  public async listIssues(
    params: Record<string, string>,
  ): Promise<Either<AppError, RedmineIssuesResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()
    return this.inFlightIssues.run(
      InFlightRequests.keyFor('/issues.json', params),
      () =>
        this.httpClient.get<RedmineIssuesResponse>('/issues.json', {
          responseValidator: isRedmineIssuesResponse,
          params,
        }),
    )
  }

  public async getIssueById(
    id: string,
    params?: Record<string, string>,
  ): Promise<Either<AppError, RedmineIssueResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()
    return this.httpClient.get<RedmineIssueResponse>(`/issues/${id}.json`, {
      responseValidator: isRedmineIssueResponse,
      params,
    })
  }

  public async getActivityAtom(
    params?: Record<string, string>,
  ): Promise<Either<AppError, string>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()

    const requestParams: Record<string, string> = {}
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        requestParams[key] = value
      }
    }
    if (!requestParams['key'] && this.atomKey) {
      requestParams['key'] = this.atomKey
    }

    const atomRes = await this.inFlightAtom.run(
      InFlightRequests.keyFor('activity.atom', requestParams),
      () =>
        this.executeRequest(() =>
          this.httpClient.get<string>('activity.atom', {
            responseValidator: isTextResponse,
            params: requestParams,
            responseType: 'text',
            headers: {
              Accept: 'application/atom+xml, application/xml, text/xml',
            },
          }),
        ),
    )
    if (atomRes.isFailure()) return atomRes.forwardFailure()

    const raw = String(atomRes.success).trim()
    if (this.isHtmlLoginResponse(raw)) {
      return Either.failure(
        AppError.Unauthorized(
          'Acesso não autorizado ao feed Atom do Redmine. Verifique se a chave de API fornecida tem permissões para ler o feed.',
        ),
      )
    }

    return Either.success(raw)
  }

  public async validateAtomKey(
    atomKey?: string,
  ): Promise<Either<AppError, boolean>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()

    let keyToValidate = this.atomKey
    if (atomKey && atomKey.trim()) {
      keyToValidate = atomKey.trim()
    }

    if (!keyToValidate) {
      return Either.failure(
        AppError.ValidationError('Chave de acesso ao feed Atom obrigatória.'),
      )
    }

    let sanitizedKey = keyToValidate
    if (sanitizedKey.includes('key=')) {
      const match = sanitizedKey.match(/key=([a-zA-Z0-9]+)/)
      if (match) sanitizedKey = match[1]
    }

    if (sanitizedKey.length < 20 || !/^[a-zA-Z0-9_-]+$/.test(sanitizedKey)) {
      return Either.failure(
        AppError.ValidationError('Chave de acesso ao feed Atom inválida.'),
      )
    }

    const atomRes = await this.httpClient.get<string>('issues/changes.atom', {
      responseValidator: isTextResponse,
      params: { key: sanitizedKey },
      responseType: 'text',
      headers: {
        Accept: 'application/atom+xml, application/xml, text/xml',
        'X-Redmine-API-Key': '',
      },
    })

    if (atomRes.isFailure()) {
      return Either.failure(
        AppError.ValidationError('Chave de acesso ao feed Atom inválida.'),
      )
    }

    const raw = String(atomRes.success).trim()
    if (this.isHtmlLoginResponse(raw) || !raw.includes(`key=${sanitizedKey}`)) {
      return Either.failure(
        AppError.ValidationError('Chave de acesso ao feed Atom inválida.'),
      )
    }

    return Either.success(true)
  }

  public async listTimeEntries(
    params: Record<string, string>,
  ): Promise<Either<AppError, RedmineTimeEntriesResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()
    return this.inFlightTimeEntries.run(
      InFlightRequests.keyFor('/time_entries.json', params),
      () => this.enqueueTimeEntriesRequest(params),
    )
  }

  public getAuthorFilterSupported(): boolean | undefined {
    return this.authorFilterSupported
  }

  public setAuthorFilterSupported(supported: boolean): void {
    this.authorFilterSupported = supported
  }

  private async enqueueTimeEntriesRequest(
    params: Record<string, string>,
  ): Promise<Either<AppError, RedmineTimeEntriesResponse>> {
    const queueKey = this.apiUrl
    let previous = RedmineClient.timeEntriesQueues.get(queueKey)
    if (previous === undefined) {
      previous = Promise.resolve()
    }
    let release!: () => void
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    RedmineClient.timeEntriesQueues.set(queueKey, next)

    await previous
    try {
      const result = await this.executeRequest(() =>
        this.httpClient.get<RedmineTimeEntriesResponse>('/time_entries.json', {
          responseValidator: isRedmineTimeEntriesResponse,
          params,
        }),
      )
      if (result.isFailure()) {
        console.warn('[RedmineClient] listTimeEntries failed:', {
          statusCode: result.failure.statusCode,
          messageKey: result.failure.messageKey,
          params,
        })
      }

      return result
    } finally {
      release()
    }
  }

  public async getTimeEntryById(
    id: string,
  ): Promise<Either<AppError, RedmineTimeEntryResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()
    return this.httpClient.get<RedmineTimeEntryResponse>(
      `/time_entries/${id}.json`,
      { responseValidator: isRedmineTimeEntryResponse },
    )
  }

  public async createTimeEntry(
    payload: RedmineCreateTimeEntryPayload,
  ): Promise<Either<AppError, RedmineTimeEntryResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()
    return this.executeRequest(() =>
      this.httpClient.post<RedmineTimeEntryResponse>(
        '/time_entries.json',
        payload,
        { responseValidator: isRedmineTimeEntryResponse },
      ),
    )
  }

  public async updateTimeEntry(
    id: string,
    payload: RedmineUpdateTimeEntryPayload,
  ): Promise<Either<AppError, void>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()
    const result = await this.executeRequest(() =>
      this.httpClient.put<string>(`/time_entries/${id}.json`, payload, {
        responseType: 'text',
        responseValidator: isTextResponse,
      }),
    )
    if (result.isFailure()) return result.forwardFailure()
    return Either.success()
  }

  public async deleteTimeEntry(id: string): Promise<Either<AppError, void>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()
    const result = await this.executeRequest(() =>
      this.httpClient.delete<string>(`/time_entries/${id}.json`, {
        responseType: 'text',
        responseValidator: isTextResponse,
      }),
    )
    if (result.isFailure()) return result.forwardFailure()
    return Either.success()
  }

  public async getActivities(): Promise<
    Either<AppError, RedmineActivitiesResponse>
  > {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()
    return this.inFlightActivities.run(
      '/enumerations/time_entry_activities.json',
      () =>
        this.httpClient.get<RedmineActivitiesResponse>(
          '/enumerations/time_entry_activities.json',
          { responseValidator: isRedmineActivitiesResponse },
        ),
    )
  }

  public async getIssueStatuses(): Promise<
    Either<AppError, RedmineStatusesResponse>
  > {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()
    return this.inFlightStatuses.run('/issue_statuses.json', () =>
      this.httpClient.get<RedmineStatusesResponse>('/issue_statuses.json', {
        responseValidator: isRedmineStatusesResponse,
      }),
    )
  }

  public async getPriorities(): Promise<
    Either<AppError, RedminePrioritiesResponse>
  > {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()
    return this.inFlightPriorities.run(
      '/enumerations/issue_priorities.json',
      () =>
        this.httpClient.get<RedminePrioritiesResponse>(
          '/enumerations/issue_priorities.json',
          { responseValidator: isRedminePrioritiesResponse },
        ),
    )
  }

  public async getTrackers(): Promise<
    Either<AppError, RedmineTrackersResponse>
  > {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()
    return this.inFlightTrackers.run('/trackers.json', () =>
      this.httpClient.get<RedmineTrackersResponse>('/trackers.json', {
        responseValidator: isRedmineTrackersResponse,
      }),
    )
  }

  public async listProjects(
    params?: Record<string, string>,
  ): Promise<Either<AppError, RedmineProjectsResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()

    return this.httpClient.get<RedmineProjectsResponse>('/projects.json', {
      params,
      responseValidator: isRedmineProjectsResponse,
    })
  }

  public async listUsers(
    params?: Record<string, string>,
  ): Promise<Either<AppError, RedmineUsersResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()

    return this.httpClient.get<RedmineUsersResponse>('/users.json', {
      params,
      responseValidator: isRedmineUsersResponse,
    })
  }

  public async listVersions(
    projectId: string,
  ): Promise<Either<AppError, RedmineVersionsResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()

    return this.httpClient.get<RedmineVersionsResponse>(
      `/projects/${projectId}/versions.json`,
      {
        responseValidator: isRedmineVersionsResponse,
      },
    )
  }

  public async listMemberships(
    projectId: string,
    params?: Record<string, string>,
  ): Promise<Either<AppError, RedmineMembershipsResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()

    return this.httpClient.get<RedmineMembershipsResponse>(
      `/projects/${projectId}/memberships.json`,
      {
        params,
        responseValidator: isRedmineMembershipsResponse,
      },
    )
  }

  public async listIssueRelations(
    issueId: string,
  ): Promise<Either<AppError, RedmineIssueRelationsResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()

    return this.httpClient.get<RedmineIssueRelationsResponse>(
      `/issues/${issueId}/relations.json`,
      {
        responseValidator: isRedmineIssueRelationsResponse,
      },
    )
  }

  public async listIssueCategories(
    projectId: string,
  ): Promise<Either<AppError, RedmineIssueCategoriesResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()

    return this.httpClient.get<RedmineIssueCategoriesResponse>(
      `/projects/${projectId}/issue_categories.json`,
      {
        responseValidator: isRedmineIssueCategoriesResponse,
      },
    )
  }

  public async listGroups(): Promise<Either<AppError, RedmineGroupsResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()

    return this.httpClient.get<RedmineGroupsResponse>('/groups.json', {
      responseValidator: isRedmineGroupsResponse,
    })
  }

  public async listQueries(
    params?: Record<string, string>,
  ): Promise<Either<AppError, RedmineQueriesResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()

    return this.httpClient.get<RedmineQueriesResponse>('/queries.json', {
      params,
      responseValidator: isRedmineQueriesResponse,
    })
  }
}
