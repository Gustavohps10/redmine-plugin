import {
  AddonConnectionContext,
  AppError,
  Either,
  IHttpClient,
  JsonValue,
} from '@rastrokit/sdk'

import {
  RedmineActivitiesResponse,
  RedmineCreateTimeEntryPayload,
  RedmineCustomFieldsResponse,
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
  isRedmineCustomFieldsResponse,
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

const EMPTY_ERROR_RESPONSE = 'EMPTY_ERROR_RESPONSE'
const TIME_ENTRY_PERMISSION_DENIED = 'TIME_ENTRY_PERMISSION_DENIED'

function readEmptyErrorResponse(payload: JsonValue): string | undefined {
  if (payload === '') return EMPTY_ERROR_RESPONSE
  return undefined
}

export interface RedmineClientConfig {
  apiUrl: string
  apiKey: string
  atomKey?: string
  version?: string
  participationCustomFieldIds?: readonly string[]
  syncParticipatedIssues?: boolean
  pageSpacingMs?: number
  sleepFn?: (ms: number) => Promise<void>
}

interface OriginRateLimitState {
  blockedUntilMs: number
  consecutiveForbiddenCount: number
  lastForbiddenAtMs: number
  lastOriginRequestAtMs: number
}

interface UserCustomFieldDiscoveryCache {
  expiresAtMs: number
  adminChecked: boolean
  adminAvailable: boolean
  nonAdminSampleProbed: boolean
  nonAdminSampleTotalCount: number
  discoveredIds: Set<string>
  rejectedIds: Set<string>
}

function normalizeCustomFieldIdList(
  rawIds: readonly (string | number)[],
): string[] {
  const normalized: string[] = []
  const seen = new Set<string>()

  for (const item of rawIds) {
    const cleaned = String(item)
      .trim()
      .replace(/^custom_field_/, '')
      .replace(/^cf_/, '')

    if (!/^\d+$/.test(cleaned) || seen.has(cleaned)) continue
    seen.add(cleaned)
    normalized.push(cleaned)
  }

  return normalized
}

export class RedmineClient {
  public static readonly PRODUCTION_PAGE_SPACING_MS = 650
  private static readonly USER_CACHE_TTL_MS = 15 * 60_000
  private static readonly USER_CF_DISCOVERY_TTL_MS = 6 * 60 * 60_000
  private static readonly DEFAULT_COOLDOWN_MS = 60_000
  private static readonly CONSECUTIVE_403_WINDOW_MS = 10_000
  private static readonly DEFAULT_PAGE_SPACING_MS = 15
  private static readonly originRateLimits = new Map<
    string,
    OriginRateLimitState
  >()
  private static readonly originQueues = new Map<string, Promise<void>>()
  private static readonly userCfDiscoveryCache = new Map<
    string,
    UserCustomFieldDiscoveryCache
  >()

  private readonly apiUrl: string
  private readonly apiKey: string
  private readonly atomKey: string
  private readonly version: string
  private readonly participationCustomFieldIds: readonly string[] = []
  private readonly syncParticipatedIssues: boolean
  private readonly pageSpacingMs: number
  private readonly sleepFn: (ms: number) => Promise<void>
  private readonly httpClient: IHttpClient
  private cachedCurrentUser: {
    expiresAt: number
    value: RedmineUserResponse
  } | null = null
  private readonly cachedUsers = new Map<
    string,
    { expiresAt: number; value: RedmineUserResponse }
  >()
  private readonly inFlightUsers = new InFlightRequests<
    Either<AppError, RedmineUserResponse>
  >()
  private readonly inFlightIssues = new InFlightRequests<
    Either<AppError, RedmineIssuesResponse>
  >()
  private readonly inFlightAtom = new InFlightRequests<
    Either<AppError, string>
  >()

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
  private readonly inFlightCustomFields = new InFlightRequests<
    Either<AppError, RedmineCustomFieldsResponse>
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

    if (config.participationCustomFieldIds) {
      this.participationCustomFieldIds = normalizeCustomFieldIdList(
        config.participationCustomFieldIds,
      )
    }

    this.syncParticipatedIssues = config.syncParticipatedIssues !== false

    let resolvedSpacing = RedmineClient.DEFAULT_PAGE_SPACING_MS
    if (
      config.pageSpacingMs !== undefined &&
      Number.isFinite(config.pageSpacingMs) &&
      config.pageSpacingMs >= 0
    ) {
      resolvedSpacing = config.pageSpacingMs
    }
    this.pageSpacingMs = resolvedSpacing

    this.sleepFn = config.sleepFn
      ? config.sleepFn
      : (ms: number) =>
          new Promise<void>((resolve) => {
            setTimeout(resolve, ms)
          })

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
      pageSpacingMs: RedmineClient.PRODUCTION_PAGE_SPACING_MS,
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

  public getParticipationCustomFieldIds(): readonly string[] {
    const cache = this.getUserCfDiscoveryCache()
    const merged: string[] = []
    const seen = new Set<string>()

    for (const id of this.participationCustomFieldIds) {
      if (cache.rejectedIds.has(id) || seen.has(id)) continue
      seen.add(id)
      merged.push(id)
    }

    for (const id of cache.discoveredIds) {
      if (cache.rejectedIds.has(id) || seen.has(id)) continue
      seen.add(id)
      merged.push(id)
    }

    return merged
  }

  public getSyncParticipatedIssues(): boolean {
    return this.syncParticipatedIssues
  }

  public isAdminCustomFieldsChecked(): boolean {
    return this.getUserCfDiscoveryCache().adminChecked
  }

  public isAdminCustomFieldsAvailable(): boolean {
    return this.getUserCfDiscoveryCache().adminAvailable
  }

  public isNonAdminSampleProbed(): boolean {
    return this.getUserCfDiscoveryCache().nonAdminSampleProbed
  }

  public getNonAdminSampleTotalCount(): number {
    return this.getUserCfDiscoveryCache().nonAdminSampleTotalCount
  }

  public markNonAdminSampleProbed(totalCount = 0): void {
    const cache = this.getUserCfDiscoveryCache()
    cache.nonAdminSampleProbed = true
    cache.nonAdminSampleTotalCount = Math.max(
      cache.nonAdminSampleTotalCount,
      totalCount,
    )
  }

  public markAdminCustomFieldsResolved(userCfIds: readonly string[]): void {
    const cache = this.getUserCfDiscoveryCache()
    cache.adminChecked = true
    cache.adminAvailable = true

    for (const id of normalizeCustomFieldIdList(userCfIds)) {
      cache.rejectedIds.delete(id)
      cache.discoveredIds.add(id)
    }
  }

  public markAdminCustomFieldsUnavailable(): void {
    const cache = this.getUserCfDiscoveryCache()
    cache.adminChecked = true
    cache.adminAvailable = false
  }

  public markDiscoveredParticipationCustomField(cfId: string): void {
    const cache = this.getUserCfDiscoveryCache()
    for (const normalized of normalizeCustomFieldIdList([cfId])) {
      if (cache.rejectedIds.has(normalized)) continue
      cache.discoveredIds.add(normalized)
    }
  }

  public markRejectedParticipationCustomField(cfId: string): void {
    const cache = this.getUserCfDiscoveryCache()
    for (const normalized of normalizeCustomFieldIdList([cfId])) {
      cache.discoveredIds.delete(normalized)
      cache.rejectedIds.add(normalized)
    }
  }

  public isRejectedParticipationCustomField(cfId: string): boolean {
    return this.getUserCfDiscoveryCache().rejectedIds.has(cfId)
  }

  private getUserCfDiscoveryCache(): UserCustomFieldDiscoveryCache {
    const key = `${this.apiUrl}::${this.apiKey}`
    const existing = RedmineClient.userCfDiscoveryCache.get(key)
    const now = Date.now()

    if (existing !== undefined && now < existing.expiresAtMs) {
      return existing
    }

    const created: UserCustomFieldDiscoveryCache = {
      expiresAtMs: now + RedmineClient.USER_CF_DISCOVERY_TTL_MS,
      adminChecked: false,
      adminAvailable: false,
      nonAdminSampleProbed: false,
      nonAdminSampleTotalCount: 0,
      discoveredIds: new Set<string>(),
      rejectedIds: new Set<string>(),
    }
    RedmineClient.userCfDiscoveryCache.set(key, created)
    return created
  }

  public async waitForPageSpacing(minSpacingMs?: number): Promise<void> {
    const targetSpacingMs =
      minSpacingMs !== undefined && minSpacingMs > this.pageSpacingMs
        ? minSpacingMs
        : this.pageSpacingMs
    if (targetSpacingMs <= 0) return

    const state = this.getOriginRateLimitState()
    if (state.lastOriginRequestAtMs <= 0) return

    const elapsed = Date.now() - state.lastOriginRequestAtMs
    const remaining = targetSpacingMs - elapsed
    if (remaining <= 0) return

    await this.sleepFn(remaining)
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

  private getOriginRateLimitState(): OriginRateLimitState {
    const key = this.apiUrl
    const existing = RedmineClient.originRateLimits.get(key)
    if (existing !== undefined) return existing

    const created: OriginRateLimitState = {
      blockedUntilMs: 0,
      consecutiveForbiddenCount: 0,
      lastForbiddenAtMs: 0,
      lastOriginRequestAtMs: 0,
    }
    RedmineClient.originRateLimits.set(key, created)
    return created
  }

  private checkCooldown(): Either<AppError, void> {
    const state = this.getOriginRateLimitState()
    const now = Date.now()
    if (now >= state.blockedUntilMs) return Either.success(undefined)

    return Either.failure(this.buildCooldownError(state.blockedUntilMs - now))
  }

  private async enqueueOriginRequest<T>(
    operation: () => Promise<Either<AppError, T>>,
    minSpacingMs?: number,
  ): Promise<Either<AppError, T>> {
    const queueKey = this.apiUrl
    let previous = RedmineClient.originQueues.get(queueKey)
    if (previous === undefined) {
      previous = Promise.resolve()
    }
    let release!: () => void
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    RedmineClient.originQueues.set(queueKey, next)

    await previous
    try {
      const cooldown = this.checkCooldown()
      if (cooldown.isFailure()) return cooldown.forwardFailure()

      await this.waitForPageSpacing(minSpacingMs)
      const state = this.getOriginRateLimitState()
      state.lastOriginRequestAtMs = Date.now()
      const res = await operation()
      state.lastOriginRequestAtMs = Date.now()
      return res
    } finally {
      release()
    }
  }

  private async executeRequest<T>(
    operation: () => Promise<Either<AppError, T>>,
    options?: { ignoreForbiddenCooldown?: boolean; minSpacingMs?: number },
  ): Promise<Either<AppError, T>> {
    const cooldown = this.checkCooldown()
    if (cooldown.isFailure()) return cooldown.forwardFailure()

    const state = this.getOriginRateLimitState()
    const result = await this.enqueueOriginRequest(
      operation,
      options?.minSpacingMs,
    )

    if (result.isSuccess()) {
      state.consecutiveForbiddenCount = 0
      state.lastForbiddenAtMs = 0
      state.blockedUntilMs = 0
      return result
    }

    const status = result.failure.statusCode

    if (status === 429) {
      state.blockedUntilMs = Date.now() + this.parseRetryAfterMs(result.failure)
      return result
    }

    if (result.failure.messageKey === TIME_ENTRY_PERMISSION_DENIED)
      return result

    if (status === 403 && !options?.ignoreForbiddenCooldown) {
      console.warn('[RedmineClient] request forbidden (403):', {
        apiUrl: this.apiUrl,
        messageKey: result.failure.messageKey,
      })
      const now = Date.now()
      const hasRetryAfter =
        Array.isArray(result.failure.details?.retryAfter) &&
        result.failure.details.retryAfter.length > 0

      if (hasRetryAfter) {
        const cooldownMs = this.parseRetryAfterMs(result.failure)
        state.blockedUntilMs = now + cooldownMs
        return Either.failure(this.buildCooldownError(cooldownMs))
      }

      const withinWindow =
        now - state.lastForbiddenAtMs <= RedmineClient.CONSECUTIVE_403_WINDOW_MS
      state.consecutiveForbiddenCount = withinWindow
        ? state.consecutiveForbiddenCount + 1
        : 1
      state.lastForbiddenAtMs = now

      if (state.consecutiveForbiddenCount >= 2) {
        state.blockedUntilMs = now + RedmineClient.DEFAULT_COOLDOWN_MS
        return Either.failure(
          this.buildCooldownError(RedmineClient.DEFAULT_COOLDOWN_MS),
        )
      }
    }

    return result
  }

  // Redmine refuses API calls for lack of permission with an empty 403. Proxies answer with a page.
  private async executeTimeEntryRequest<T>(
    operation: () => Promise<Either<AppError, T>>,
  ): Promise<Either<AppError, T>> {
    return this.executeRequest(async () => {
      const result = await operation()
      if (result.isSuccess()) return result
      if (result.failure.messageKey !== EMPTY_ERROR_RESPONSE) return result

      const status = result.failure.statusCode
      const details = result.failure.details
      if (status === 403 && !details?.retryAfter)
        return Either.failure(
          AppError.Http(status, TIME_ENTRY_PERMISSION_DENIED),
        )

      return Either.failure(
        AppError.Http(
          status,
          `Request failed with status code ${status}`,
          details,
        ),
      )
    })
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

    const cached = this.cachedUsers.get(id)
    if (cached !== undefined && Date.now() < cached.expiresAt) {
      return Either.success(cached.value)
    }

    const result = await this.inFlightUsers.run(`/users/${id}.json`, () =>
      this.executeRequest(() =>
        this.httpClient.get<RedmineUserResponse>(`/users/${id}.json`, {
          responseValidator: isRedmineUserResponse,
        }),
      ),
    )

    if (result.isSuccess()) {
      this.cachedUsers.set(id, {
        expiresAt: Date.now() + RedmineClient.USER_CACHE_TTL_MS,
        value: result.success,
      })
    }

    return result
  }

  public async listIssues(
    params: Record<string, string>,
    options?: { ignoreForbiddenCooldown?: boolean; minSpacingMs?: number },
  ): Promise<Either<AppError, RedmineIssuesResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()
    const flightKey = options?.ignoreForbiddenCooldown
      ? `${InFlightRequests.keyFor('/issues.json', params)}::no403`
      : InFlightRequests.keyFor('/issues.json', params)

    return this.inFlightIssues.run(flightKey, () =>
      this.executeRequest(
        () =>
          this.httpClient.get<RedmineIssuesResponse>('/issues.json', {
            responseValidator: isRedmineIssuesResponse,
            params,
          }),
        options,
      ),
    )
  }

  public async getIssueById(
    id: string,
    params?: Record<string, string>,
  ): Promise<Either<AppError, RedmineIssueResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()
    return this.executeRequest(() =>
      this.httpClient.get<RedmineIssueResponse>(`/issues/${id}.json`, {
        responseValidator: isRedmineIssueResponse,
        params,
      }),
    )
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
    const result = await this.executeTimeEntryRequest(() =>
      this.httpClient.get<RedmineTimeEntriesResponse>('/time_entries.json', {
        responseValidator: isRedmineTimeEntriesResponse,
        readErrorMessage: readEmptyErrorResponse,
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
  }

  public async getTimeEntryById(
    id: string,
  ): Promise<Either<AppError, RedmineTimeEntryResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()
    return this.executeTimeEntryRequest(() =>
      this.httpClient.get<RedmineTimeEntryResponse>(
        `/time_entries/${id}.json`,
        {
          responseValidator: isRedmineTimeEntryResponse,
          readErrorMessage: readEmptyErrorResponse,
        },
      ),
    )
  }

  public async createTimeEntry(
    payload: RedmineCreateTimeEntryPayload,
  ): Promise<Either<AppError, RedmineTimeEntryResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()
    return this.executeTimeEntryRequest(() =>
      this.httpClient.post<RedmineTimeEntryResponse>(
        '/time_entries.json',
        payload,
        {
          responseValidator: isRedmineTimeEntryResponse,
          readErrorMessage: readEmptyErrorResponse,
        },
      ),
    )
  }

  public async updateTimeEntry(
    id: string,
    payload: RedmineUpdateTimeEntryPayload,
  ): Promise<Either<AppError, void>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()
    const result = await this.executeTimeEntryRequest(() =>
      this.httpClient.put<string>(`/time_entries/${id}.json`, payload, {
        responseType: 'text',
        responseValidator: isTextResponse,
        readErrorMessage: readEmptyErrorResponse,
      }),
    )
    if (result.isFailure()) return result.forwardFailure()
    return Either.success()
  }

  public async deleteTimeEntry(id: string): Promise<Either<AppError, void>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()
    const result = await this.executeTimeEntryRequest(() =>
      this.httpClient.delete<string>(`/time_entries/${id}.json`, {
        responseType: 'text',
        responseValidator: isTextResponse,
        readErrorMessage: readEmptyErrorResponse,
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
        this.executeRequest(() =>
          this.httpClient.get<RedmineActivitiesResponse>(
            '/enumerations/time_entry_activities.json',
            { responseValidator: isRedmineActivitiesResponse },
          ),
        ),
    )
  }

  public async getIssueStatuses(): Promise<
    Either<AppError, RedmineStatusesResponse>
  > {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()
    return this.inFlightStatuses.run('/issue_statuses.json', () =>
      this.executeRequest(() =>
        this.httpClient.get<RedmineStatusesResponse>('/issue_statuses.json', {
          responseValidator: isRedmineStatusesResponse,
        }),
      ),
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
        this.executeRequest(() =>
          this.httpClient.get<RedminePrioritiesResponse>(
            '/enumerations/issue_priorities.json',
            { responseValidator: isRedminePrioritiesResponse },
          ),
        ),
    )
  }

  public async getTrackers(): Promise<
    Either<AppError, RedmineTrackersResponse>
  > {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()
    return this.inFlightTrackers.run('/trackers.json', () =>
      this.executeRequest(() =>
        this.httpClient.get<RedmineTrackersResponse>('/trackers.json', {
          responseValidator: isRedmineTrackersResponse,
        }),
      ),
    )
  }

  public async listProjects(
    params?: Record<string, string>,
  ): Promise<Either<AppError, RedmineProjectsResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()

    return this.executeRequest(() =>
      this.httpClient.get<RedmineProjectsResponse>('/projects.json', {
        params,
        responseValidator: isRedmineProjectsResponse,
      }),
    )
  }

  public async listUsers(
    params?: Record<string, string>,
  ): Promise<Either<AppError, RedmineUsersResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()

    return this.executeRequest(() =>
      this.httpClient.get<RedmineUsersResponse>('/users.json', {
        params,
        responseValidator: isRedmineUsersResponse,
      }),
    )
  }

  public async listVersions(
    projectId: string,
  ): Promise<Either<AppError, RedmineVersionsResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()

    return this.executeRequest(() =>
      this.httpClient.get<RedmineVersionsResponse>(
        `/projects/${projectId}/versions.json`,
        {
          responseValidator: isRedmineVersionsResponse,
        },
      ),
    )
  }

  public async listMemberships(
    projectId: string,
    params?: Record<string, string>,
  ): Promise<Either<AppError, RedmineMembershipsResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()

    return this.executeRequest(() =>
      this.httpClient.get<RedmineMembershipsResponse>(
        `/projects/${projectId}/memberships.json`,
        {
          params,
          responseValidator: isRedmineMembershipsResponse,
        },
      ),
    )
  }

  public async listIssueRelations(
    issueId: string,
  ): Promise<Either<AppError, RedmineIssueRelationsResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()

    return this.executeRequest(() =>
      this.httpClient.get<RedmineIssueRelationsResponse>(
        `/issues/${issueId}/relations.json`,
        {
          responseValidator: isRedmineIssueRelationsResponse,
        },
      ),
    )
  }

  public async listIssueCategories(
    projectId: string,
  ): Promise<Either<AppError, RedmineIssueCategoriesResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()

    return this.executeRequest(() =>
      this.httpClient.get<RedmineIssueCategoriesResponse>(
        `/projects/${projectId}/issue_categories.json`,
        {
          responseValidator: isRedmineIssueCategoriesResponse,
        },
      ),
    )
  }

  public async listGroups(): Promise<Either<AppError, RedmineGroupsResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()

    return this.executeRequest(() =>
      this.httpClient.get<RedmineGroupsResponse>('/groups.json', {
        responseValidator: isRedmineGroupsResponse,
      }),
    )
  }

  public async listQueries(
    params?: Record<string, string>,
  ): Promise<Either<AppError, RedmineQueriesResponse>> {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()

    return this.executeRequest(() =>
      this.httpClient.get<RedmineQueriesResponse>('/queries.json', {
        params,
        responseValidator: isRedmineQueriesResponse,
      }),
    )
  }

  public async getCustomFields(): Promise<
    Either<AppError, RedmineCustomFieldsResponse>
  > {
    const validation = this.validateConfig()
    if (validation.isFailure()) return validation.forwardFailure()

    return this.inFlightCustomFields.run('/custom_fields.json', () =>
      this.executeRequest(
        () =>
          this.httpClient.get<RedmineCustomFieldsResponse>(
            '/custom_fields.json',
            {
              responseValidator: isRedmineCustomFieldsResponse,
            },
          ),
        { ignoreForbiddenCooldown: true },
      ),
    )
  }
}
