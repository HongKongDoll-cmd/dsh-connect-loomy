import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LoomyAccountPool } from '../src/account-pool.ts'
import { LoomyCredentialStore } from '../src/auth.ts'
import { isValidCycleDate, LoomyCheckInStore, shanghaiDateKey } from '../src/checkin.ts'
import {
  LOOMY_AUTH_TOKEN_PATH,
  LOOMY_CHECK_IN_PATH,
  LOOMY_USAGE_PATH,
  type LoomyCheckInResponse,
  type LoomyWebUsage,
} from '../src/status-paths.ts'
import { LoomyApiError, LoomyUpstreamClient } from '../src/upstream.ts'
import { registerLoomyStatusRoutes } from '../src/web-status.ts'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'loomy-checkin-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('checkin date helpers', () => {
  it('validates YYYY-MM-DD calendar dates strictly', () => {
    expect(isValidCycleDate('2026-12-27')).toBe(true)
    expect(isValidCycleDate('2026-02-29')).toBe(false)
    expect(isValidCycleDate('2026-13-01')).toBe(false)
    expect(isValidCycleDate('')).toBe(false)
    expect(isValidCycleDate(null)).toBe(false)
  })

  it('uses Asia/Shanghai (UTC+8) business date boundary', () => {
    // 2026-12-26T16:00:00Z is 2026-12-27 00:00:00 CST (+08:00)
    expect(shanghaiDateKey(Date.parse('2026-12-26T15:59:59Z'))).toBe('2026-12-26')
    expect(shanghaiDateKey(Date.parse('2026-12-26T16:00:00Z'))).toBe('2026-12-27')
  })
})

describe('LoomyCheckInStore', () => {
  it('persists check-in state across reload and auto-resets on cross-day rollover', () => {
    const dir = makeTempDir()
    const stateFile = path.join(dir, 'checkin-state.json')
    const store1 = new LoomyCheckInStore({ stateFilePath: stateFile })

    store1.recordSuccess('uid:a', {
      cycleDate: '2026-12-27',
      alreadyCheckedIn: false,
      rewardPoints: 2000,
      dailyQuota: 2000,
      dailyConsumed: 0,
      lastMessage: '签到成功 +2000',
    }, Date.parse('2026-12-27T01:00:00Z'))

    // Reload from disk in a fresh instance
    const store2 = new LoomyCheckInStore({ stateFilePath: stateFile })
    const sameDay = store2.get('uid:a', Date.parse('2026-12-27T10:00:00Z'))
    expect(sameDay.checkedInToday).toBe(true)
    expect(sameDay.dailyQuota).toBe(2000)
    expect(sameDay.rewardPoints).toBe(2000)

    // Failure on same day keeps checkedInToday intact
    store2.recordFailure('uid:a', 'network timeout', Date.parse('2026-12-27T11:00:00Z'))
    const afterFail = store2.get('uid:a', Date.parse('2026-12-27T11:05:00Z'))
    expect(afterFail.checkedInToday).toBe(true)
    expect(afterFail.lastError).toBe('network timeout')

    // Next day in Asia/Shanghai resets automatically
    const nextDay = store2.get('uid:a', Date.parse('2026-12-27T16:00:01Z'))
    expect(nextDay.cycleDate).toBe('2026-12-28')
    expect(nextDay.checkedInToday).toBe(false)
    expect(nextDay.dailyQuota).toBeUndefined()
    expect(nextDay.lastError).toBeUndefined()

    // Official resetsAt timestamp also triggers immediate reset
    store2.recordSuccess('uid:reset', {
      cycleDate: '2026-12-27',
      alreadyCheckedIn: true,
      activityStatus: 'claimed',
      activityAmount: 2000,
      resetsAt: '2026-12-27T16:00:00.000Z',
      lastMessage: '今日已签到',
    }, Date.parse('2026-12-27T08:00:00Z'))
    expect(store2.isCheckedInToday('uid:reset', Date.parse('2026-12-27T15:59:59Z'), '2026-12-27')).toBe(true)
    expect(store2.isCheckedInToday('uid:reset', Date.parse('2026-12-27T16:00:00Z'), '2026-12-27')).toBe(false)

    // Server cycleDate overrides local date when valid
    expect(store2.isCheckedInToday('uid:a', Date.parse('2026-12-28T00:00:00Z'), '2026-12-27')).toBe(true)

    store2.remove('uid:a')
    expect(store2.isCheckedInToday('uid:a', Date.parse('2026-12-27T10:00:00Z'))).toBe(false)
  })
})

describe('LoomyUpstreamClient credits & checkIn', () => {
  it('parses permanent, daily, available balance and ledger source fields', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/v1/points/records')) {
        return new Response(JSON.stringify({
          code: '000000',
          desc: '成功',
          data: {
            balance: 15995,
            dailyBalance: 2000,
            total: 2,
            list: [
              {
                ledgerId: 'pl_1',
                modelName: 'deepseek-v4.1-flash-1214',
                direction: 'debit',
                description: '模型调用扣分',
                createdAt: 1798356737,
                pointsActual: 5,
                consumeSource: 'permanent',
                balanceBefore: 16000,
                balanceAfter: 15995,
                dailyCycleDate: '',
              },
              {
                ledgerId: 'pl_2',
                modelName: 'spark-x2.6-low',
                direction: 'debit',
                description: '模型调用扣分',
                createdAt: 1797579324,
                pointsActual: 8,
                consumeSource: 'daily',
                balanceBefore: 20270,
                balanceAfter: 20262,
                dailyCycleDate: '2026-12-18',
              },
            ],
          },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({
        code: '000000',
        data: { isInternal: false, currentTeamId: '', teams: [] },
      }), { status: 200 })
    })

    const client = new LoomyUpstreamClient()
    const { credits } = await client.fetchCredits('https://loomyad.xunfei.cn/api/v1', 'tok-1')
    expect(credits.balance).toBe(15995)
    expect(credits.dailyBalance).toBe(2000)
    expect(credits.availableBalance).toBe(17995)
    expect(credits.recentRecords[0]).toMatchObject({
      consumeSource: 'permanent',
      balanceBefore: 16000,
      balanceAfter: 15995,
    })
    expect(credits.recentRecords[1]).toMatchObject({
      consumeSource: 'daily',
      dailyCycleDate: '2026-12-18',
    })
  })

  it('prefers live Workspace points-summary over stale legacy v1 dailyBalance', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/workspace/auth/points-summary')) {
        return new Response(JSON.stringify({
          success: true,
          data: {
            permanent: 7815,
            daily: 2000,
            dailyCheckIn: {
              status: 'claimed',
              amount: 2000,
              businessDate: '2026-12-27',
              resetsAt: '2026-12-27T16:00:00.000Z',
            },
          },
        }), { status: 200 })
      }
      if (url.includes('/api/v1/points/records')) {
        return new Response(JSON.stringify({
          code: '000000',
          desc: '成功',
          data: {
            balance: 7815,
            dailyBalance: 5000,
            availableBalance: 12815,
            total: 1,
            list: [],
          },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({
        code: '000000',
        data: { isInternal: false, currentTeamId: '', teams: [] },
      }), { status: 200 })
    })

    const client = new LoomyUpstreamClient()
    const { credits } = await client.fetchCredits('https://loomyad.xunfei.cn/api/v1', 'tok-ws')
    expect(credits.source).toBe('workspace')
    expect(credits.balance).toBe(7815)
    expect(credits.dailyBalance).toBe(2000)
    expect(credits.availableBalance).toBe(9815)
    expect(credits.dailyQuota).toBe(2000)
    expect(credits.dailyCheckIn).toEqual({
      status: 'claimed',
      amount: 2000,
      businessDate: '2026-12-27',
      resetsAt: '2026-12-27T16:00:00.000Z',
    })
  })

  it('claims available Workspace daily check-in, handles inactive, and surfaces captcha verification error', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    // 1. Summary -> available, POST -> claimed, re-read -> claimed with 2000 daily
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        data: {
          permanent: 5000,
          daily: 0,
          dailyCheckIn: { status: 'available', amount: 2000, businessDate: '2026-12-27', resetsAt: '2026-12-27T16:00:00.000Z' },
        },
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        data: {
          dailyCheckIn: { status: 'claimed', amount: 2000, businessDate: '2026-12-27', resetsAt: '2026-12-27T16:00:00.000Z' },
        },
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        data: {
          permanent: 5000,
          daily: 2000,
          dailyCheckIn: { status: 'claimed', amount: 2000, businessDate: '2026-12-27', resetsAt: '2026-12-27T16:00:00.000Z' },
        },
      }), { status: 200 }))

    const client = new LoomyUpstreamClient()
    const claimed = await client.checkIn('https://loomyad.xunfei.cn/api/v1', 'tok-ws')
    expect(claimed).toMatchObject({
      source: 'workspace',
      alreadyProcessed: false,
      activityStatus: 'claimed',
      explicitRewardPoints: 2000,
      dailyBalance: 2000,
      permanentBalance: 5000,
      currentBalance: 7000,
      dailyCycleDate: '2026-12-27',
    })

    // 2. Inactive event -> skips claim POST
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      success: true,
      data: {
        permanent: 5000,
        daily: 0,
        dailyCheckIn: { status: 'inactive', amount: 0, businessDate: '2026-12-27', resetsAt: '2026-12-27T16:00:00.000Z' },
      },
    }), { status: 200 }))
    const inactive = await client.checkIn('https://loomyad.xunfei.cn/api/v1', 'tok-ws')
    expect(inactive.activityStatus).toBe('inactive')
    expect(inactive.alreadyProcessed).toBe(true)

    // 3. Captcha / verification required -> throws explicit code without bypass
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        data: {
          permanent: 5000,
          daily: 0,
          dailyCheckIn: { status: 'available', amount: 2000, businessDate: '2026-12-27', resetsAt: '2026-12-27T16:00:00.000Z' },
        },
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: false,
        code: 'FREE_REWARD_VERIFICATION_REQUIRED',
        error: '需要安全验证',
      }), { status: 409 }))
    await expect(client.checkIn('https://loomyad.xunfei.cn/api/v1', 'tok-ws'))
      .rejects.toMatchObject({ code: 'FREE_REWARD_VERIFICATION_REQUIRED' })
  })

  it('parses first-login check-in payload and surfaces 100002 auth error', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, data: {} }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        code: '000000',
        desc: '成功',
        data: {
          alreadyProcessed: true,
          currentBalance: 17995,
          permanentBalance: 15995,
          dailyBalance: 2000,
          dailyQuota: 2000,
          dailyConsumed: 0,
          dailyCycleDate: '2026-12-27',
          registerReward: 0,
          inviteeReward: 0,
          inviterReward: 0,
        },
      }), { status: 200 }))

    const client = new LoomyUpstreamClient()
    const ok = await client.checkIn('https://loomyad.xunfei.cn/api/v1', 'tok-ok')
    expect(ok).toMatchObject({
      alreadyProcessed: true,
      currentBalance: 17995,
      permanentBalance: 15995,
      dailyBalance: 2000,
      dailyQuota: 2000,
      dailyConsumed: 0,
      dailyCycleDate: '2026-12-27',
      explicitRewardPoints: 0,
    })

    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, data: {} }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        code: '100002',
        desc: '登录已失效',
      }), { status: 200 }))
    await expect(client.checkIn('https://loomyad.xunfei.cn/api/v1', 'tok-bad'))
      .rejects.toMatchObject({ code: '100002', isAuthError: true })
  })
})

function invokeRoute(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  method: 'GET' | 'POST',
  url: string,
  body?: unknown,
): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    const raw = body !== undefined ? JSON.stringify(body) : ''
    const req = Readable.from(raw === '' ? [] : [Buffer.from(raw)]) as unknown as IncomingMessage
    req.method = method
    req.url = url
    req.headers = { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' }
    Object.defineProperty(req, 'socket', { value: { localAddress: '127.0.0.1' } })

    let status = 200
    const chunks: Buffer[] = []
    const res = {
      writeHead(code: number) { status = code; return this },
      end(data?: string | Buffer) {
        if (data) chunks.push(typeof data === 'string' ? Buffer.from(data) : data)
        try {
          resolve({ status, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
        } catch (err) {
          reject(err)
        }
      },
    } as unknown as ServerResponse

    void handler(req, res).catch(reject)
  })
}

describe('check-in HTTP route (single & batch)', () => {
  it('supports single check-in, auto-skips already checked-in, isolates failures, and aggregates summary', async () => {
    const dir = makeTempDir()
    const store = new LoomyCredentialStore({
      vaultFilePath: path.join(dir, 'accounts.json'),
      desktopDirs: [path.join(dir, 'empty')],
      env: {},
    })
    const checkInStore = new LoomyCheckInStore({
      stateFilePath: path.join(dir, 'checkin-state.json'),
    })
    const pool = new LoomyAccountPool()

    const acc1 = store.upsertAccount({ session: 'tok-1-aaaaaaaaaaaaaaaa', userid: '1', nickname: 'A1', source: 'wechat-qr' }, { select: true })
    const acc2 = store.upsertAccount({ session: 'tok-2-bbbbbbbbbbbbbbbb', userid: '2', nickname: 'A2', source: 'sms' })
    const acc3 = store.upsertAccount({ session: 'tok-3-cccccccccccccccc', userid: '3', nickname: 'A3', source: 'manual' })
    store.setAccountEnabled(acc3.id, false)
    const acc4 = store.upsertAccount({ session: 'tok-4-dddddddddddddddd', userid: '4', nickname: 'A4', source: 'manual' })

    const today = shanghaiDateKey()
    const balances: Record<string, { balance: number; dailyBalance: number }> = {
      [acc1.session]: { balance: 1000, dailyBalance: 2000 },
      [acc2.session]: { balance: 500, dailyBalance: 0 },
      [acc4.session]: { balance: 100, dailyBalance: 0 },
    }
    const checkInCalls: string[] = []

    const fakeClient = {
      fetchCredits: vi.fn(async (_baseUrl: string, token: string) => {
        if (token === acc4.session) {
          throw new LoomyApiError('登录已失效', '100002', true)
        }
        const b = balances[token] ?? { balance: 0, dailyBalance: 0 }
        return {
          credits: {
            balance: b.balance,
            dailyBalance: b.dailyBalance,
            availableBalance: b.balance + b.dailyBalance,
            totalRecords: 0,
            recentRecords: [],
          },
        }
      }),
      checkIn: vi.fn(async (_baseUrl: string, token: string) => {
        checkInCalls.push(token)
        if (token === acc1.session) {
          return {
            alreadyProcessed: true,
            currentBalance: 3000,
            permanentBalance: 1000,
            dailyBalance: 2000,
            dailyQuota: 2000,
            dailyConsumed: 0,
            dailyCycleDate: today,
            registerReward: 0,
            inviteeReward: 0,
            inviterReward: 0,
            explicitRewardPoints: 0,
            desc: '成功',
          }
        }
        if (token === acc2.session) {
          balances[acc2.session] = { balance: 500, dailyBalance: 5000 }
          return {
            alreadyProcessed: false,
            currentBalance: 5500,
            permanentBalance: 500,
            dailyBalance: 5000,
            dailyQuota: 5000,
            dailyConsumed: 0,
            dailyCycleDate: today,
            registerReward: 0,
            inviteeReward: 0,
            inviterReward: 0,
            explicitRewardPoints: 0,
            desc: '成功',
          }
        }
        throw new LoomyApiError('登录已失效', '100002', true)
      }),
    } as unknown as LoomyUpstreamClient

    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => Promise<void>>()
    const fakeCtx = {
      webServer: {
        register(spec: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) {
          routes.set(spec.path, spec.handler)
          return () => { routes.delete(spec.path) }
        },
      },
    }

    registerLoomyStatusRoutes(fakeCtx as never, {
      store,
      pool,
      client: fakeClient,
      checkInStore,
      checkInDelayMs: 0,
      enabled: () => true,
      baseUrl: () => 'https://loomyad.xunfei.cn/api/v1',
      rosterModels: () => [],
      enabledModelIds: () => [],
      imageModelIds: () => [],
      defaultThinkingEfforts: () => ({}),
      contextBudgets: () => ({}),
      showCreditsInMainUi: () => true,
      sidebarPanelEnabled: () => false,
      autoSwitchAccount: () => true,
      dropAllThinking: () => false,
      pollIntervalMs: () => 300_000,
      lastPointsConsumed: () => undefined,
      lastSwitchEvent: () => undefined,
      sdkInfo: () => ({ loopbackBaseUrl: 'http://127.0.0.1:1/v1', providerId: 'loomy', enabledModels: [] }),
      catalogMeta: () => ({}),
      refreshCatalog: async () => [],
      probeModel: async () => ({ modelId: 'x', ok: true, latencyMs: 1, at: 1 }),
      saveSettings: async () => {},
    })

    const checkInHandler = routes.get(LOOMY_CHECK_IN_PATH)!
    const usageHandler = routes.get(LOOMY_USAGE_PATH)!

    // 1. Single check-in for acc1 -> already checked in
    const single = await invokeRoute(checkInHandler, 'POST', LOOMY_CHECK_IN_PATH, { accountId: acc1.id })
    expect(single.status).toBe(200)
    const singleBody = single.json as LoomyCheckInResponse
    expect(singleBody.mode).toBe('single')
    expect(singleBody.alreadyCheckedIn).toBe(1)
    expect(singleBody.results[0]?.status).toBe('already')
    expect(singleBody.usage.accounts.find(a => a.id === acc1.id)?.credits?.dailyQuota).toBe(2000)

    // 2. Batch check-in -> skips acc1 (already) and acc3 (disabled), succeeds acc2 (+5000), fails acc4 (100002)
    checkInCalls.length = 0
    const batch = await invokeRoute(checkInHandler, 'POST', LOOMY_CHECK_IN_PATH, { all: true })
    expect(batch.status).toBe(200)
    const batchBody = batch.json as LoomyCheckInResponse
    expect(batchBody.mode).toBe('all')
    expect(batchBody.total).toBe(4)
    expect(batchBody.succeeded).toBe(1)
    expect(batchBody.alreadyCheckedIn).toBe(1)
    expect(batchBody.skippedDisabled).toBe(1)
    expect(batchBody.failed).toBe(1)
    expect(checkInCalls).toEqual([acc2.session, acc4.session])
    expect(batchBody.results.find(r => r.accountId === acc2.id)?.rewardPoints).toBe(5000)
    expect(batchBody.results.find(r => r.accountId === acc4.id)?.code).toBe('100002')

    // 3. Usage summary sums fixed + daily credits accurately
    const usageRes = await invokeRoute(usageHandler, 'GET', LOOMY_USAGE_PATH)
    const usageBody = usageRes.json as LoomyWebUsage
    expect(usageBody.creditsSummary).toEqual({
      totalAvailable: 8500,
      totalDaily: 7000,
      totalPermanent: 1500,
      checkedInCount: 2,
      enabledCount: 3,
      loadedCount: 2,
    })
  })
})

describe('auth/token HTTP route payload compatibility', () => {
  it('accepts { token } (and legacy { session }) and rejects empty payloads with 400', async () => {
    const dir = makeTempDir()
    const store = new LoomyCredentialStore({
      vaultFilePath: path.join(dir, 'accounts.json'),
      desktopDirs: [path.join(dir, 'empty')],
      env: {},
    })
    const pool = new LoomyAccountPool()
    const fakeClient = {
      fetchModels: vi.fn(async () => []),
      fetchCredits: vi.fn(async () => ({
        credits: { balance: 100, dailyBalance: 200, availableBalance: 300, totalRecords: 0, recentRecords: [] },
      })),
      checkIn: vi.fn(async () => ({
        alreadyProcessed: true,
        currentBalance: 300,
        permanentBalance: 100,
        dailyBalance: 200,
        dailyQuota: 200,
        dailyConsumed: 0,
        dailyCycleDate: shanghaiDateKey(),
        registerReward: 0,
        inviteeReward: 0,
        inviterReward: 0,
        explicitRewardPoints: 0,
        desc: '成功',
      })),
    } as unknown as LoomyUpstreamClient

    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => Promise<void>>()
    const fakeCtx = {
      webServer: {
        register(spec: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) {
          routes.set(spec.path, spec.handler)
          return () => { routes.delete(spec.path) }
        },
      },
    }

    registerLoomyStatusRoutes(fakeCtx as never, {
      store,
      pool,
      client: fakeClient,
      checkInDelayMs: 0,
      enabled: () => true,
      baseUrl: () => 'https://loomyad.xunfei.cn/api/v1',
      rosterModels: () => [],
      enabledModelIds: () => [],
      imageModelIds: () => [],
      defaultThinkingEfforts: () => ({}),
      contextBudgets: () => ({}),
      showCreditsInMainUi: () => true,
      sidebarPanelEnabled: () => false,
      autoSwitchAccount: () => true,
      dropAllThinking: () => false,
      pollIntervalMs: () => 300_000,
      lastPointsConsumed: () => undefined,
      lastSwitchEvent: () => undefined,
      sdkInfo: () => ({ loopbackBaseUrl: 'http://127.0.0.1:1/v1', providerId: 'loomy', enabledModels: [] }),
      catalogMeta: () => ({}),
      refreshCatalog: async () => [],
      probeModel: async () => ({ modelId: 'x', ok: true, latencyMs: 1, at: 1 }),
      saveSettings: async () => {},
    })

    const handler = routes.get(LOOMY_AUTH_TOKEN_PATH)!
    const emptyRes = await invokeRoute(handler, 'POST', LOOMY_AUTH_TOKEN_PATH, {})
    expect(emptyRes.status).toBe(400)

    const tokenRes = await invokeRoute(handler, 'POST', LOOMY_AUTH_TOKEN_PATH, { token: 'manual-token-11111111' })
    expect(tokenRes.status).toBe(200)
    expect(store.listAccounts({ rescanDesktop: false }).accounts.some(a => a.session === 'manual-token-11111111')).toBe(true)

    const legacyRes = await invokeRoute(handler, 'POST', LOOMY_AUTH_TOKEN_PATH, { session: 'manual-token-22222222' })
    expect(legacyRes.status).toBe(200)
    expect(store.listAccounts({ rescanDesktop: false }).accounts.some(a => a.session === 'manual-token-22222222')).toBe(true)
  })
})
