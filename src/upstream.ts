/**
 * Loomy upstream HTTP client: model directory, points balance/ledger, and identity.
 *
 * Auth contract (verified against production):
 *   - `GET /api/v1/models` -> header `token: <session>`
 *   - `GET /api/v1/points/records` -> header `token: <session>`
 *   - `GET /api/v1/user/identity` -> header `token: <session>`
 *   - `POST /api/v1/chat/completions` -> header `Authorization: Bearer <session>`
 *
 * Note: Loomy endpoints may return HTTP 200 with `{ code: "100002", desc: "..." }`
 * on expired/missing auth. This client treats any non-"000000" `code` as an error.
 *
 * @module dsh-connect-loomy/upstream
 */

import { LOOMY_DEFAULT_BASE_URL, LOOMY_DEFAULT_WORKSPACE_BASE_URL } from './status-paths.ts'
import type {
  LoomyDailyCheckInActivityStatus,
  LoomyDailyCheckInSnapshot,
  LoomyPointsRecord,
  LoomyWebCredits,
} from './status-paths.ts'
import { normalizeLoomyCatalog } from './catalog.ts'
import type { LoomyModelInfo } from './catalog.ts'

export class LoomyApiError extends Error {
  readonly code: string
  readonly isAuthError: boolean

  constructor(message: string, code: string, isAuthError = false) {
    super(message)
    this.name = 'LoomyApiError'
    this.code = code
    this.isAuthError = isAuthError
  }
}

export function normalizeBaseUrl(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '')
  if (trimmed === '') return LOOMY_DEFAULT_BASE_URL
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return LOOMY_DEFAULT_BASE_URL
    }
    return parsed.toString().replace(/\/+$/, '')
  } catch {
    return LOOMY_DEFAULT_BASE_URL
  }
}

export function apiOriginOf(baseUrl: string): string {
  const normalized = normalizeBaseUrl(baseUrl)
  return normalized.endsWith('/api/v1')
    ? normalized.slice(0, -'/api/v1'.length)
    : normalized
}

function parseEnvelopeError(payload: unknown): { code: string; desc: string } | undefined {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return undefined
  const record = payload as Record<string, unknown>
  const code = typeof record.code === 'string' ? record.code.trim() : ''
  if (code === '' || code === '000000') return undefined
  const desc = typeof record.desc === 'string' && record.desc.trim() !== ''
    ? record.desc.trim()
    : typeof record.message === 'string' && record.message.trim() !== ''
      ? record.message.trim()
      : `Loomy error ${code}`
  return { code, desc }
}

async function requestJson(
  method: 'GET' | 'POST',
  url: string,
  token: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const timeout = AbortSignal.timeout(12_000)
  const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'loomy-version': '0.9.39',
    token,
  }
  let encodedBody: string | undefined
  if (method === 'POST') {
    headers['Content-Type'] = 'application/json'
    encodedBody = JSON.stringify(body ?? {})
  }
  const res = await fetch(url, {
    method,
    headers,
    ...(encodedBody !== undefined ? { body: encodedBody } : {}),
    signal: combinedSignal,
  })
  const text = await res.text()
  let parsed: unknown = null
  if (text !== '') {
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new LoomyApiError(`Invalid JSON from Loomy (HTTP ${res.status})`, `HTTP_${res.status}`)
    }
  }
  if (!res.ok) {
    const errEnv = parseEnvelopeError(parsed)
    throw new LoomyApiError(
      errEnv?.desc ?? `HTTP ${res.status} ${res.statusText}`,
      errEnv?.code ?? `HTTP_${res.status}`,
      res.status === 401 || res.status === 403 || errEnv?.code === '100002',
    )
  }
  const errEnv = parseEnvelopeError(parsed)
  if (errEnv !== undefined) {
    throw new LoomyApiError(errEnv.desc, errEnv.code, errEnv.code === '100002')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new LoomyApiError('Unexpected response shape from Loomy', 'BAD_RESPONSE')
  }
  return parsed as Record<string, unknown>
}

async function fetchJson(
  url: string,
  token: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  return requestJson('GET', url, token, undefined, signal)
}

const LOOMY_DESKTOP_CLIENT_HEADER = 'loomy-desktop/2.0.0'

export interface LoomyWorkspacePointsSummary {
  permanent: number
  daily: number
  available: number
  dailyCheckIn?: LoomyDailyCheckInSnapshot
}

export interface LoomyFirstLoginCheckInData {
  source?: 'workspace' | 'legacy'
  alreadyProcessed: boolean
  activityStatus?: LoomyDailyCheckInActivityStatus
  activityAmount?: number
  resetsAt?: string
  currentBalance?: number
  permanentBalance?: number
  dailyBalance?: number
  dailyQuota?: number
  dailyConsumed?: number
  dailyCycleDate?: string
  registerReward: number
  inviteeReward: number
  inviterReward: number
  explicitRewardPoints: number
  desc: string
}

function normalizeWorkspaceBaseUrl(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '')
  if (trimmed === '') return LOOMY_DEFAULT_WORKSPACE_BASE_URL
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return LOOMY_DEFAULT_WORKSPACE_BASE_URL
    }
    return parsed.origin
  } catch {
    return LOOMY_DEFAULT_WORKSPACE_BASE_URL
  }
}

function parseDailyCheckInSnapshot(value: unknown): LoomyDailyCheckInSnapshot | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>
  const status = row.status
  if (status !== 'available' && status !== 'claimed' && status !== 'inactive') return undefined
  const amount = Number(row.amount)
  if (!Number.isFinite(amount) || amount < 0) return undefined
  const businessDate = typeof row.businessDate === 'string' ? row.businessDate.trim() : ''
  if (!/^\d{4}-\d{2}-\d{2}$/.test(businessDate)) return undefined
  const resetsAt = typeof row.resetsAt === 'string' ? row.resetsAt.trim() : ''
  if (resetsAt === '' || !Number.isFinite(Date.parse(resetsAt))) return undefined
  return { status, amount, businessDate, resetsAt }
}

async function requestWorkspaceJson(
  method: 'GET' | 'POST',
  workspaceBaseUrl: string,
  routePath: string,
  token: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const origin = normalizeWorkspaceBaseUrl(workspaceBaseUrl)
  const timeout = AbortSignal.timeout(12_000)
  const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Loomy-Client': LOOMY_DESKTOP_CLIENT_HEADER,
    token,
  }
  let encodedBody: string | undefined
  if (method === 'POST') {
    headers['Content-Type'] = 'application/json'
    headers.Origin = origin
    encodedBody = JSON.stringify(body ?? {})
  }
  const res = await fetch(`${origin}/api/workspace/${routePath}`, {
    method,
    headers,
    ...(encodedBody !== undefined ? { body: encodedBody } : {}),
    redirect: 'error',
    signal: combinedSignal,
  })
  const text = await res.text()
  let parsed: unknown = null
  if (text !== '') {
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new LoomyApiError(`Invalid JSON from Loomy Workspace (HTTP ${res.status})`, `HTTP_${res.status}`)
    }
  }
  const rec = (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed))
    ? parsed as Record<string, unknown>
    : undefined
  if (!res.ok || rec?.success !== true) {
    const code = typeof rec?.code === 'string' && rec.code.trim() !== ''
      ? rec.code.trim()
      : `HTTP_${res.status}`
    const rawMsg = typeof rec?.error === 'string' && rec.error.trim() !== ''
      ? rec.error.trim()
      : typeof rec?.desc === 'string' && rec.desc.trim() !== ''
        ? rec.desc.trim()
        : `HTTP ${res.status}`
    const msg = code === 'FREE_REWARD_VERIFICATION_REQUIRED'
      ? '领取奖励需要完成安全验证，请在 Loomy 客户端中领取'
      : code === 'FREE_REWARD_REJECTED'
        ? '当前账号暂不满足领取条件'
        : rawMsg
    throw new LoomyApiError(msg, code, res.status === 401 || res.status === 403 || code === '100002')
  }
  const data = rec.data
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return {}
  }
  return data as Record<string, unknown>
}

export class LoomyUpstreamClient {
  async fetchModels(
    baseUrl: string,
    token: string,
    signal?: AbortSignal,
  ): Promise<LoomyModelInfo[]> {
    const normalized = normalizeBaseUrl(baseUrl)
    const data = await fetchJson(`${normalized}/models`, token, signal)
    const list = Array.isArray(data.data)
      ? data.data
      : Array.isArray(data)
        ? data
        : []
    const models = normalizeLoomyCatalog(list)
    if (models.length === 0) {
      throw new LoomyApiError('Loomy /models returned an empty model list', 'EMPTY_CATALOG')
    }
    return models
  }

  /**
   * Fetch authoritative live balance & daily check-in activity from Loomy 2.0 Workspace API:
   * `GET https://loomy.xunfei.cn/api/workspace/auth/points-summary`
   */
  async fetchWorkspacePointsSummary(
    workspaceBaseUrl: string,
    token: string,
    signal?: AbortSignal,
  ): Promise<LoomyWorkspacePointsSummary> {
    const data = await requestWorkspaceJson('GET', workspaceBaseUrl, 'auth/points-summary', token, undefined, signal)
    const rawPerm = Number(data.permanent ?? 0)
    const rawDaily = Number(data.daily ?? 0)
    const permanent = Number.isFinite(rawPerm) && rawPerm >= 0 ? rawPerm : 0
    const daily = Number.isFinite(rawDaily) && rawDaily >= 0 ? rawDaily : 0
    const dailyCheckIn = parseDailyCheckInSnapshot(data.dailyCheckIn)
    return {
      permanent,
      daily,
      available: permanent + daily,
      ...(dailyCheckIn !== undefined ? { dailyCheckIn } : {}),
    }
  }

  /**
   * Claim today's official daily check-in reward via Loomy 2.0 Workspace API:
   * `POST https://loomy.xunfei.cn/api/workspace/points/daily-check-in`
   *
   * Note: If the server returns `FREE_REWARD_VERIFICATION_REQUIRED`, this method
   * throws `LoomyApiError` cleanly and never attempts to solve or bypass CAPTCHA.
   */
  async claimWorkspaceDailyCheckIn(
    workspaceBaseUrl: string,
    token: string,
    businessDate: string,
    signal?: AbortSignal,
  ): Promise<LoomyDailyCheckInSnapshot> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(businessDate.trim())) {
      throw new LoomyApiError('签到日期无效，请刷新积分', '100001')
    }
    const data = await requestWorkspaceJson(
      'POST',
      workspaceBaseUrl,
      'points/daily-check-in',
      token,
      { businessDate: businessDate.trim() },
      signal,
    )
    const snapshot = parseDailyCheckInSnapshot(data.dailyCheckIn)
    if (!snapshot) {
      throw new LoomyApiError('签到结果暂未确认，请刷新积分', 'BAD_RESPONSE')
    }
    return snapshot
  }

  async fetchCredits(
    baseUrl: string,
    token: string,
    signal?: AbortSignal,
    workspaceBaseUrl: string = LOOMY_DEFAULT_WORKSPACE_BASE_URL,
  ): Promise<{ credits: LoomyWebCredits; isInternal?: boolean }> {
    const origin = apiOriginOf(baseUrl)

    // Query authoritative Loomy 2.0 Workspace points-summary and legacy v1 ledger in parallel.
    const [wsSettled, recordsSettled] = await Promise.allSettled([
      this.fetchWorkspacePointsSummary(workspaceBaseUrl, token, signal),
      fetchJson(
        `${origin}/api/v1/points/records?pageNo=1&pageSize=10&recordType=all`,
        token,
        signal,
      ),
    ])

    let wsSummary: LoomyWorkspacePointsSummary | undefined
    if (wsSettled.status === 'fulfilled') {
      wsSummary = wsSettled.value
    } else if (wsSettled.reason instanceof LoomyApiError && wsSettled.reason.isAuthError) {
      throw wsSettled.reason
    }

    if (recordsSettled.status === 'rejected' && wsSummary === undefined) {
      throw recordsSettled.reason
    }

    const recordsEnvelope = recordsSettled.status === 'fulfilled' ? recordsSettled.value : {}
    const payload = (recordsEnvelope.data ?? {}) as Record<string, unknown>
    const rawBalance = Number(payload.balance ?? 0)
    const rawDaily = Number(payload.dailyBalance ?? 0)
    const legacyBalance = Number.isFinite(rawBalance) ? rawBalance : 0
    const legacyDaily = Number.isFinite(rawDaily) ? rawDaily : 0
    const rawAvailable = payload.availableBalance === undefined || payload.availableBalance === null
      ? legacyBalance + legacyDaily
      : Number(payload.availableBalance)
    const legacyAvailable = Number.isFinite(rawAvailable) ? rawAvailable : legacyBalance + legacyDaily

    // Prefer authoritative Workspace values over stale legacy v1 balances (e.g. 2000 vs stale 5000).
    const balance = wsSummary ? wsSummary.permanent : legacyBalance
    const dailyBalance = wsSummary ? wsSummary.daily : legacyDaily
    const availableBalance = wsSummary ? wsSummary.available : legacyAvailable
    const dailyCheckIn = wsSummary?.dailyCheckIn

    const rawDailyQuota = Number(payload.dailyQuota)
    const rawDailyConsumed = Number(payload.dailyConsumed)
    const dailyQuota = dailyCheckIn
      ? dailyCheckIn.amount
      : Number.isFinite(rawDailyQuota)
        ? rawDailyQuota
        : undefined
    const dailyConsumed = dailyCheckIn
      ? (dailyCheckIn.status === 'claimed' && dailyBalance <= dailyCheckIn.amount
        ? Math.max(0, dailyCheckIn.amount - dailyBalance)
        : 0)
      : Number.isFinite(rawDailyConsumed)
        ? rawDailyConsumed
        : undefined
    const dailyCycleDate = dailyCheckIn?.businessDate
      ?? (typeof payload.dailyCycleDate === 'string' && payload.dailyCycleDate.trim() !== ''
        ? payload.dailyCycleDate.trim()
        : undefined)
    const totalRecords = Number(payload.total ?? 0)
    const rawList = Array.isArray(payload.list) ? payload.list : []

    const recentRecords: LoomyPointsRecord[] = []
    for (const item of rawList) {
      if (item === null || typeof item !== 'object') continue
      const row = item as Record<string, unknown>
      const balBefore = row.balanceBefore !== undefined && row.balanceBefore !== null ? Number(row.balanceBefore) : Number.NaN
      const balAfter = row.balanceAfter !== undefined && row.balanceAfter !== null ? Number(row.balanceAfter) : Number.NaN
      const rowCycle = typeof row.dailyCycleDate === 'string' && row.dailyCycleDate.trim() !== ''
        ? row.dailyCycleDate.trim()
        : undefined
      recentRecords.push({
        ledgerId: String(row.ledgerId ?? ''),
        ...(typeof row.modelName === 'string' && row.modelName !== '' ? { modelName: row.modelName } : {}),
        direction: String(row.direction ?? 'debit'),
        description: String(row.description ?? ''),
        createdAt: Number(row.createdAt ?? 0),
        pointsActual: Number(row.pointsActual ?? 0),
        ...(typeof row.consumeSource === 'string' && row.consumeSource !== '' ? { consumeSource: row.consumeSource } : {}),
        ...(Number.isFinite(balBefore) ? { balanceBefore: balBefore } : {}),
        ...(Number.isFinite(balAfter) ? { balanceAfter: balAfter } : {}),
        ...(rowCycle !== undefined ? { dailyCycleDate: rowCycle } : {}),
      })
    }

    let isInternal: boolean | undefined
    let teamBalance: number | undefined
    let teamName: string | undefined

    try {
      const idEnv = await fetchJson(`${origin}/api/v1/user/identity`, token, signal)
      const idData = (idEnv.data ?? {}) as Record<string, unknown>
      if (typeof idData.isInternal === 'boolean') {
        isInternal = idData.isInternal
      }
      const currentTeamId = typeof idData.currentTeamId === 'string' ? idData.currentTeamId.trim() : ''
      if (currentTeamId !== '') {
        const teams = Array.isArray(idData.teams) ? idData.teams : []
        const activeTeam = teams.find(t =>
          t !== null && typeof t === 'object' && String((t as Record<string, unknown>).teamId ?? '') === currentTeamId,
        ) as Record<string, unknown> | undefined
        if (typeof activeTeam?.teamName === 'string') {
          teamName = activeTeam.teamName
        }
        try {
          const teamEnv = await fetchJson(`${origin}/api/v1/team-points/balance`, token, signal)
          const teamData = (teamEnv.data ?? {}) as Record<string, unknown>
          const tb = Number(teamData.currentBalance ?? teamData.balance)
          if (Number.isFinite(tb)) teamBalance = tb
        } catch {
          // Optional team balance
        }
      }
    } catch {
      // Optional identity lookup
    }

    return {
      credits: {
        balance,
        dailyBalance,
        availableBalance,
        ...(dailyQuota !== undefined ? { dailyQuota } : {}),
        ...(dailyConsumed !== undefined ? { dailyConsumed } : {}),
        ...(dailyCycleDate !== undefined ? { dailyCycleDate } : {}),
        ...(dailyCheckIn !== undefined ? { dailyCheckIn } : {}),
        source: wsSummary ? 'workspace' : 'legacy',
        syncedAt: Date.now(),
        totalRecords: Number.isFinite(totalRecords) ? totalRecords : 0,
        recentRecords,
        ...(teamBalance !== undefined ? { teamBalance } : {}),
        ...(teamName !== undefined ? { teamName } : {}),
      },
      ...(isInternal !== undefined ? { isInternal } : {}),
    }
  }

  async redeemCode(
    baseUrl: string,
    token: string,
    code: string,
    signal?: AbortSignal,
  ): Promise<{ message: string; points?: number }> {
    const normalized = code.trim()
    if (normalized === '') {
      throw new LoomyApiError('请输入积分兑换码', '100001')
    }
    const origin = apiOriginOf(baseUrl)
    const env = await requestJson(
      'POST',
      `${origin}/api/v1/points/redemption-codes/redeem`,
      token,
      { code: normalized },
      signal,
    )
    const data = (env.data ?? {}) as Record<string, unknown>
    const pts = Number(data.points ?? data.rewardPoints ?? data.addedPoints)
    const msg = typeof env.desc === 'string' && env.desc.trim() !== '' ? env.desc.trim() : '兑换成功'
    return {
      message: Number.isFinite(pts) && pts > 0 ? `${msg} (+${pts})` : msg,
      ...(Number.isFinite(pts) ? { points: pts } : {}),
    }
  }

  /**
   * Perform daily check-in against Loomy 2.0's official Workspace API
   * (`GET /api/workspace/auth/points-summary` + `POST /api/workspace/points/daily-check-in`),
   * falling back to legacy `POST /api/v1/points/first-login` only if Workspace returns no activity snapshot.
   */
  async checkIn(
    baseUrl: string,
    token: string,
    signal?: AbortSignal,
    workspaceBaseUrl: string = LOOMY_DEFAULT_WORKSPACE_BASE_URL,
  ): Promise<LoomyFirstLoginCheckInData> {
    let wsSummary: LoomyWorkspacePointsSummary | undefined
    try {
      wsSummary = await this.fetchWorkspacePointsSummary(workspaceBaseUrl, token, signal)
    } catch (error: unknown) {
      if (error instanceof LoomyApiError && error.isAuthError) {
        throw error
      }
      // Fall through to legacy first-login when Workspace endpoint is unavailable
    }

    if (wsSummary?.dailyCheckIn !== undefined) {
      const dc = wsSummary.dailyCheckIn
      if (dc.status === 'claimed') {
        const consumed = wsSummary.daily <= dc.amount ? Math.max(0, dc.amount - wsSummary.daily) : 0
        return {
          source: 'workspace',
          alreadyProcessed: true,
          activityStatus: 'claimed',
          activityAmount: dc.amount,
          resetsAt: dc.resetsAt,
          currentBalance: wsSummary.available,
          permanentBalance: wsSummary.permanent,
          dailyBalance: wsSummary.daily,
          dailyQuota: dc.amount,
          dailyConsumed: consumed,
          dailyCycleDate: dc.businessDate,
          registerReward: 0,
          inviteeReward: 0,
          inviterReward: 0,
          explicitRewardPoints: 0,
          desc: '今日已签到',
        }
      }
      if (dc.status === 'inactive') {
        return {
          source: 'workspace',
          alreadyProcessed: true,
          activityStatus: 'inactive',
          activityAmount: dc.amount,
          resetsAt: dc.resetsAt,
          currentBalance: wsSummary.available,
          permanentBalance: wsSummary.permanent,
          dailyBalance: wsSummary.daily,
          dailyQuota: dc.amount,
          dailyConsumed: 0,
          dailyCycleDate: dc.businessDate,
          registerReward: 0,
          inviteeReward: 0,
          inviterReward: 0,
          explicitRewardPoints: 0,
          desc: '当前暂无可领取的每日签到活动',
        }
      }

      // status === 'available': claim official daily check-in reward now!
      const claimed = await this.claimWorkspaceDailyCheckIn(workspaceBaseUrl, token, dc.businessDate, signal)
      if (claimed.status !== 'claimed' || claimed.businessDate !== dc.businessDate) {
        throw new LoomyApiError('签到结果暂未确认，请刷新积分', 'BAD_RESPONSE')
      }

      let after = wsSummary
      try {
        after = await this.fetchWorkspacePointsSummary(workspaceBaseUrl, token, signal)
      } catch {
        after = {
          permanent: wsSummary.permanent,
          daily: Math.max(wsSummary.daily, claimed.amount),
          available: wsSummary.permanent + Math.max(wsSummary.daily, claimed.amount),
          dailyCheckIn: claimed,
        }
      }
      const consumed = after.daily <= claimed.amount ? Math.max(0, claimed.amount - after.daily) : 0
      return {
        source: 'workspace',
        alreadyProcessed: false,
        activityStatus: 'claimed',
        activityAmount: claimed.amount,
        resetsAt: claimed.resetsAt,
        currentBalance: after.available,
        permanentBalance: after.permanent,
        dailyBalance: after.daily,
        dailyQuota: claimed.amount,
        dailyConsumed: consumed,
        dailyCycleDate: claimed.businessDate,
        registerReward: 0,
        inviteeReward: 0,
        inviterReward: 0,
        explicitRewardPoints: claimed.amount,
        desc: '签到成功',
      }
    }

    const origin = apiOriginOf(baseUrl)
    const env = await requestJson('POST', `${origin}/api/v1/points/first-login`, token, {}, signal)
    const data = (env.data ?? {}) as Record<string, unknown>

    const numOpt = (v: unknown): number | undefined => {
      if (v === undefined || v === null || v === '') return undefined
      const n = Number(v)
      return Number.isFinite(n) ? n : undefined
    }

    const currentBalance = numOpt(data.currentBalance)
    const permanentBalance = numOpt(data.permanentBalance)
    const dailyBalance = numOpt(data.dailyBalance)
    const dailyQuota = numOpt(data.dailyQuota)
    const dailyConsumed = numOpt(data.dailyConsumed)
    const dailyCycleDate = typeof data.dailyCycleDate === 'string' && data.dailyCycleDate.trim() !== ''
      ? data.dailyCycleDate.trim()
      : undefined
    const registerReward = numOpt(data.registerReward) ?? 0
    const inviteeReward = numOpt(data.inviteeReward) ?? 0
    const inviterReward = numOpt(data.inviterReward) ?? 0
    const rewardPoints = numOpt(data.rewardPoints ?? data.points) ?? 0
    const explicitRewardPoints = registerReward + inviteeReward + inviterReward + rewardPoints
    const alreadyProcessed = data.alreadyProcessed === true
    const desc = typeof env.desc === 'string' && env.desc.trim() !== '' ? env.desc.trim() : '成功'

    return {
      source: 'legacy',
      alreadyProcessed,
      ...(currentBalance !== undefined ? { currentBalance } : {}),
      ...(permanentBalance !== undefined ? { permanentBalance } : {}),
      ...(dailyBalance !== undefined ? { dailyBalance } : {}),
      ...(dailyQuota !== undefined ? { dailyQuota } : {}),
      ...(dailyConsumed !== undefined ? { dailyConsumed } : {}),
      ...(dailyCycleDate !== undefined ? { dailyCycleDate } : {}),
      registerReward,
      inviteeReward,
      inviterReward,
      explicitRewardPoints,
      desc,
    }
  }

  async claimDailyRewards(
    baseUrl: string,
    token: string,
    signal?: AbortSignal,
  ): Promise<{ summary: string }> {
    const origin = apiOriginOf(baseUrl)
    const notes: string[] = []

    // 1. Trigger daily first-login check safely (idempotent server-side)
    try {
      const fl = await this.checkIn(baseUrl, token, signal)
      if (fl.explicitRewardPoints > 0) {
        notes.push(`每日登录 +${fl.explicitRewardPoints}`)
      } else if (!fl.alreadyProcessed && fl.dailyQuota !== undefined && fl.dailyQuota > 0) {
        notes.push(`每日额度已刷新 (${fl.dailyQuota})`)
      }
    } catch {
      // Optional; ignore if already granted today
    }

    // 2. Inspect pet-work snapshot (matches live schema: config.version, config.tiers, status.rewardedTierIds)
    const petEnv = await fetchJson(`${origin}/api/v1/pet-work`, token, signal)
    const petData = (petEnv.data ?? {}) as Record<string, unknown>
    const configObj = (petData.config ?? {}) as Record<string, unknown>
    const statusObj = (petData.status ?? {}) as Record<string, unknown>
    const businessDate = typeof petData.businessDate === 'string' ? petData.businessDate.trim() : ''
    const configVersion = typeof configObj.version === 'string'
      ? configObj.version.trim()
      : typeof petData.configVersion === 'string'
        ? petData.configVersion.trim()
        : ''
    const tiers = Array.isArray(configObj.tiers)
      ? configObj.tiers
      : Array.isArray(petData.tiers)
        ? petData.tiers
        : []
    const rewardedIds = new Set(
      Array.isArray(statusObj.rewardedTierIds)
        ? statusObj.rewardedTierIds.map(v => String(v))
        : [],
    )

    let highestUnclaimedTierId = ''
    for (const t of tiers) {
      if (t === null || typeof t !== 'object') continue
      const row = t as Record<string, unknown>
      const id = typeof row.tierId === 'string' ? row.tierId.trim() : typeof row.id === 'string' ? row.id.trim() : ''
      const reached = row.reached === true || row.eligible === true || row.status === 'REACHED'
      const granted = row.granted === true || row.claimed === true || row.status === 'GRANTED' || rewardedIds.has(id)
      if (id !== '' && reached && !granted) {
        highestUnclaimedTierId = id
      }
    }

    if (businessDate !== '' && configVersion !== '' && highestUnclaimedTierId !== '') {
      const rewardEnv = await requestJson(
        'POST',
        `${origin}/api/v1/pet-work/rewards`,
        token,
        { businessDate, configVersion, reachedTierId: highestUnclaimedTierId },
        signal,
      )
      const rData = (rewardEnv.data ?? {}) as Record<string, unknown>
      const rPts = Number(rData.grantedPoints ?? rData.rewardPoints ?? rData.points ?? 0)
      notes.push(Number.isFinite(rPts) && rPts > 0 ? `打工奖励 +${rPts}` : `已领取档位 ${highestUnclaimedTierId}`)
    } else if (notes.length === 0) {
      notes.push('今日已检查，暂无待领奖励')
    }

    return { summary: notes.join('；') }
  }
}
