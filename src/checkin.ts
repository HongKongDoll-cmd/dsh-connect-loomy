/**
 * Persistent per-account daily check-in state store with cross-day reset.
 *
 * Stores only non-sensitive metadata (account ID, cycle date, check-in status,
 * daily quota/consumed snapshot, and last error/message) in
 * `$DSH_HOME/loomy-vault/checkin-state.json` (mode 0600).
 * No session tokens or phone numbers are ever written here.
 *
 * @module dsh-connect-loomy/checkin
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { LoomyAccountCheckInState, LoomyDailyCheckInActivityStatus } from './status-paths.ts'

interface CheckInStateFile {
  version: 1
  accounts: Record<string, LoomyAccountCheckInState>
}

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/

/**
 * Validate a `YYYY-MM-DD` calendar date string.
 */
export function isValidCycleDate(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const text = value.trim()
  if (!DATE_KEY_RE.test(text)) return false
  const ts = Date.parse(`${text}T00:00:00Z`)
  if (!Number.isFinite(ts)) return false
  return new Date(ts).toISOString().slice(0, 10) === text
}

/**
 * Format a timestamp as `YYYY-MM-DD` in `Asia/Shanghai` (UTC+8),
 * matching iFlyTek Loomy's business day timezone.
 */
export function shanghaiDateKey(nowMs: number = Date.now()): string {
  const shanghaiMs = nowMs + 8 * 60 * 60 * 1000
  return new Date(shanghaiMs).toISOString().slice(0, 10)
}

export interface RecordCheckInSuccessInput {
  cycleDate?: string
  checkedInAt?: number
  alreadyCheckedIn: boolean
  activityStatus?: LoomyDailyCheckInActivityStatus
  activityAmount?: number
  resetsAt?: string
  rewardPoints?: number
  dailyQuota?: number
  dailyConsumed?: number
  lastMessage: string
}

function isValidActivityStatus(value: unknown): value is LoomyDailyCheckInActivityStatus {
  return value === 'available' || value === 'claimed' || value === 'inactive'
}

export class LoomyCheckInStore {
  private readonly stateFilePath: string
  private cache: CheckInStateFile | undefined

  constructor(options: { stateFilePath: string }) {
    this.stateFilePath = options.stateFilePath
  }

  private read(): CheckInStateFile {
    if (this.cache !== undefined) return this.cache
    try {
      if (existsSync(this.stateFilePath)) {
        const raw = JSON.parse(readFileSync(this.stateFilePath, 'utf8')) as Partial<CheckInStateFile>
        const accounts: Record<string, LoomyAccountCheckInState> = {}
        if (raw.accounts !== null && typeof raw.accounts === 'object' && !Array.isArray(raw.accounts)) {
          for (const [id, entry] of Object.entries(raw.accounts)) {
            if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
              const row = entry as Partial<LoomyAccountCheckInState>
              if (isValidCycleDate(row.cycleDate)) {
                accounts[id] = {
                  cycleDate: row.cycleDate,
                  checkedInToday: row.checkedInToday === true,
                  ...(typeof row.checkedInAt === 'number' && Number.isFinite(row.checkedInAt) ? { checkedInAt: row.checkedInAt } : {}),
                  ...(typeof row.alreadyCheckedIn === 'boolean' ? { alreadyCheckedIn: row.alreadyCheckedIn } : {}),
                  ...(isValidActivityStatus(row.activityStatus) ? { activityStatus: row.activityStatus } : {}),
                  ...(typeof row.activityAmount === 'number' && Number.isFinite(row.activityAmount) ? { activityAmount: row.activityAmount } : {}),
                  ...(typeof row.resetsAt === 'string' && row.resetsAt !== '' ? { resetsAt: row.resetsAt } : {}),
                  ...(typeof row.verificationRequired === 'boolean' ? { verificationRequired: row.verificationRequired } : {}),
                  ...(typeof row.rewardPoints === 'number' && Number.isFinite(row.rewardPoints) ? { rewardPoints: row.rewardPoints } : {}),
                  ...(typeof row.lastMessage === 'string' && row.lastMessage !== '' ? { lastMessage: row.lastMessage } : {}),
                  ...(typeof row.lastError === 'string' && row.lastError !== '' ? { lastError: row.lastError } : {}),
                  ...(typeof row.dailyQuota === 'number' && Number.isFinite(row.dailyQuota) ? { dailyQuota: row.dailyQuota } : {}),
                  ...(typeof row.dailyConsumed === 'number' && Number.isFinite(row.dailyConsumed) ? { dailyConsumed: row.dailyConsumed } : {}),
                }
              }
            }
          }
        }
        this.cache = { version: 1, accounts }
        return this.cache
      }
    } catch {
      // Ignore corrupt check-in state file and start fresh
    }
    this.cache = { version: 1, accounts: {} }
    return this.cache
  }

  private write(state: CheckInStateFile): void {
    this.cache = state
    try {
      const dir = path.dirname(this.stateFilePath)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      writeFileSync(this.stateFilePath, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 })
    } catch {
      // Non-fatal: in-memory state stays updated even if disk is read-only
    }
  }

  /**
   * Resolve the effective check-in state for an account on `effectiveDate`.
   * Automatically resets `checkedInToday` and stale daily quota/error fields
   * when crossing into a new business day.
   */
  get(
    accountId: string,
    nowMs: number = Date.now(),
    serverCycleDate?: string,
  ): LoomyAccountCheckInState {
    const today = isValidCycleDate(serverCycleDate) ? serverCycleDate.trim() : shanghaiDateKey(nowMs)
    const state = this.read()
    const stored = state.accounts[accountId]
    if (!stored || stored.cycleDate !== today) {
      return {
        cycleDate: today,
        checkedInToday: false,
      }
    }
    if (stored.resetsAt !== undefined) {
      const resetMs = Date.parse(stored.resetsAt)
      if (Number.isFinite(resetMs) && nowMs >= resetMs) {
        return {
          cycleDate: today,
          checkedInToday: false,
        }
      }
    }
    return { ...stored }
  }

  isCheckedInToday(
    accountId: string,
    nowMs: number = Date.now(),
    serverCycleDate?: string,
  ): boolean {
    return this.get(accountId, nowMs, serverCycleDate).checkedInToday
  }

  recordSuccess(
    accountId: string,
    input: RecordCheckInSuccessInput,
    nowMs: number = Date.now(),
  ): LoomyAccountCheckInState {
    const state = this.read()
    const cycleDate = isValidCycleDate(input.cycleDate) ? input.cycleDate.trim() : shanghaiDateKey(nowMs)
    const next: LoomyAccountCheckInState = {
      cycleDate,
      checkedInToday: input.activityStatus ? input.activityStatus === 'claimed' : true,
      checkedInAt: input.checkedInAt ?? nowMs,
      alreadyCheckedIn: input.alreadyCheckedIn,
      lastMessage: input.lastMessage,
      ...(input.activityStatus !== undefined ? { activityStatus: input.activityStatus } : {}),
      ...(input.activityAmount !== undefined && Number.isFinite(input.activityAmount)
        ? { activityAmount: input.activityAmount }
        : {}),
      ...(input.resetsAt !== undefined && input.resetsAt !== '' ? { resetsAt: input.resetsAt } : {}),
      ...(input.rewardPoints !== undefined && Number.isFinite(input.rewardPoints)
        ? { rewardPoints: input.rewardPoints }
        : {}),
      ...(input.dailyQuota !== undefined && Number.isFinite(input.dailyQuota)
        ? { dailyQuota: input.dailyQuota }
        : {}),
      ...(input.dailyConsumed !== undefined && Number.isFinite(input.dailyConsumed)
        ? { dailyConsumed: input.dailyConsumed }
        : {}),
    }
    state.accounts[accountId] = next
    this.write(state)
    return { ...next }
  }

  recordFailure(
    accountId: string,
    errorMessage: string,
    nowMs: number = Date.now(),
    serverCycleDate?: string,
    options?: { verificationRequired?: boolean },
  ): LoomyAccountCheckInState {
    const state = this.read()
    const today = isValidCycleDate(serverCycleDate) ? serverCycleDate.trim() : shanghaiDateKey(nowMs)
    const prev = state.accounts[accountId]
    const sameDay = prev !== undefined && prev.cycleDate === today
    const next: LoomyAccountCheckInState = {
      ...(sameDay ? prev : {}),
      cycleDate: today,
      checkedInToday: sameDay ? prev.checkedInToday : false,
      lastError: errorMessage.slice(0, 300),
      ...(options?.verificationRequired === true ? { verificationRequired: true } : {}),
    }
    state.accounts[accountId] = next
    this.write(state)
    return { ...next }
  }

  remove(accountId: string): void {
    const state = this.read()
    if (!(accountId in state.accounts)) return
    delete state.accounts[accountId]
    this.write(state)
  }
}
