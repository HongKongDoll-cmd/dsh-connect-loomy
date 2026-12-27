import { useCallback, useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import { createPortal } from 'react-dom'
import {
  LOOMY_ACCOUNTS_ACTION_PATH,
  LOOMY_CHECK_IN_PATH,
  LOOMY_DEFAULT_POLL_INTERVAL_MS,
  LOOMY_USAGE_PATH,
  type LoomyCheckInResponse,
  type LoomyWebAccount,
  type LoomyWebUsage,
} from '../status-paths.ts'
import type { LoomySettingsKey } from './locales.ts'
import { useAnchoredPosition, useDismissOnOutsidePointer } from './popover.ts'
import { resolveRequestUrl } from './request-url.ts'
import { LOOMY_CLIENT_CSS } from './styles.ts'

if (typeof document !== 'undefined') {
  const cssId = 'dsh-connect-loomy/client.css'
  if (!document.querySelector(`style[data-plugin-css="${cssId}"]`)) {
    const styleTag = document.createElement('style')
    styleTag.dataset.plugin = 'dsh-connect-loomy'
    styleTag.dataset.pluginCss = cssId
    styleTag.textContent = LOOMY_CLIENT_CSS
    document.head.appendChild(styleTag)
  }
}

export interface ComposerCreditsProps {
  t: (key: LoomySettingsKey, params?: Record<string, unknown>) => string
  onOpenSettings?: () => boolean
}

function accountLabel(acc: LoomyWebAccount): string {
  if (acc.nickname && acc.maskedPhone) return `${acc.nickname} (${acc.maskedPhone})`
  if (acc.nickname) return acc.nickname
  if (acc.maskedPhone) return acc.maskedPhone
  if (acc.userid) return `ID ${acc.userid}`
  return acc.id
}

export function ComposerCredits(props: ComposerCreditsProps): JSX.Element | null {
  const { t, onOpenSettings } = props
  const [usage, setUsage] = useState<LoomyWebUsage | undefined>(undefined)
  const [open, setOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [checkingIn, setCheckingIn] = useState(false)
  const [checkInNote, setCheckInNote] = useState<string | undefined>(undefined)

  const rootRef = useRef<HTMLDivElement | null>(null)
  const anchorRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)

  const fetchUsage = useCallback(async () => {
    setRefreshing(true)
    try {
      const res = await fetch(resolveRequestUrl(LOOMY_USAGE_PATH), {
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
      if (!res.ok) return
      const data = (await res.json()) as LoomyWebUsage
      setUsage(data)
    } catch {
      // Keep previous snapshot
    } finally {
      setRefreshing(false)
    }
  }, [])

  const selectAccount = async (accountId: string): Promise<void> => {
    setRefreshing(true)
    try {
      const res = await fetch(resolveRequestUrl(LOOMY_ACCOUNTS_ACTION_PATH), {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ action: 'select', accountId }),
      })
      if (!res.ok) return
      const data = (await res.json()) as LoomyWebUsage
      setUsage(data)
    } catch {
      // Ignore transient error
    } finally {
      setRefreshing(false)
    }
  }

  const checkInActive = async (accountId: string): Promise<void> => {
    if (checkingIn) return
    setCheckingIn(true)
    setCheckInNote(undefined)
    try {
      const res = await fetch(resolveRequestUrl(LOOMY_CHECK_IN_PATH), {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ accountId }),
      })
      const data = (await res.json()) as LoomyCheckInResponse & { error?: string }
      if (!res.ok) {
        setCheckInNote(data.error ?? `HTTP ${res.status}`)
        return
      }
      if (data.usage) setUsage(data.usage)
      setCheckInNote(data.results[0]?.message)
    } catch (error: unknown) {
      setCheckInNote(error instanceof Error ? error.message : String(error))
    } finally {
      setCheckingIn(false)
    }
  }

  useEffect(() => {
    void fetchUsage()
  }, [fetchUsage])

  useEffect(() => {
    const interval = usage?.pollIntervalMs ?? LOOMY_DEFAULT_POLL_INTERVAL_MS
    const timer = setInterval(() => {
      void fetchUsage()
    }, interval)
    return () => { clearInterval(timer) }
  }, [usage?.pollIntervalMs, fetchUsage])

  useDismissOnOutsidePointer(rootRef, open, setOpen, panelRef)
  const pos = useAnchoredPosition({
    open,
    anchorRef,
    panelRef,
    side: 'top',
    align: 'end',
    gap: 8,
    margin: 12,
  })

  if (usage !== undefined && !usage.showCreditsInMainUi) {
    return null
  }

  const enabledCount = usage?.accounts.filter(a => a.enabled).length ?? 0
  const prefix = enabledCount > 1 ? `${t('pill.prefix')} (${enabledCount}账号)` : t('pill.prefix')
  const label = usage?.status === 'signed-in' && usage.credits !== undefined
    ? `${prefix} · ${usage.credits.availableBalance.toLocaleString()}`
    : t('pill.noBalance')
  const pillTitle = usage?.status === 'signed-in' && usage.credits !== undefined
    ? `${t('credits.available')} ${usage.credits.availableBalance.toLocaleString()}（${t('credits.source.daily')} ${usage.credits.dailyBalance.toLocaleString()} / ${t('credits.source.permanent')} ${usage.credits.balance.toLocaleString()}）`
    : undefined

  const popover = open && typeof document !== 'undefined'
    ? createPortal(
      <div
        ref={panelRef}
        className="dsm-loomy-popover"
        style={pos ?? { visibility: 'hidden', top: 0, left: 0 }}
      >
        <div className="dsm-loomy-header">
          <strong>{t('credits.title')}</strong>
          <div className="dsm-loomy-actions">
            {usage?.account?.enabled && (
              <button
                type="button"
                className="dsm-loomy-btn"
                disabled={
                  checkingIn
                  || usage.account.checkIn?.checkedInToday === true
                  || usage.account.checkIn?.activityStatus === 'claimed'
                  || usage.account.checkIn?.activityStatus === 'inactive'
                }
                onClick={() => { if (usage.account) void checkInActive(usage.account.id) }}
              >
                {checkingIn
                  ? t('checkin.btn.running')
                  : usage.account.checkIn?.checkedInToday || usage.account.checkIn?.activityStatus === 'claimed'
                    ? t('checkin.btn.done')
                    : usage.account.checkIn?.activityStatus === 'inactive'
                      ? t('checkin.btn.inactive')
                      : usage.account.checkIn?.activityStatus === 'available' && usage.account.checkIn.activityAmount !== undefined && usage.account.checkIn.activityAmount > 0
                        ? `${t('checkin.btn.one')} +${usage.account.checkIn.activityAmount.toLocaleString()}`
                        : t('checkin.btn.one')}
              </button>
            )}
            <button
              type="button"
              className="dsm-loomy-btn"
              disabled={refreshing}
              onClick={() => { void fetchUsage() }}
            >
              {t('action.refresh')}
            </button>
            {onOpenSettings && (
              <button
                type="button"
                className="dsm-loomy-btn"
                onClick={() => {
                  setOpen(false)
                  onOpenSettings()
                }}
              >
                {t('action.openSettings')}
              </button>
            )}
          </div>
        </div>

        {usage?.status === 'signed-in' && usage.credits ? (
          <>
            <div className="dsm-loomy-row" style={{ justifyContent: 'space-between' }}>
              <span className="dsm-loomy-muted">{t('credits.available')}</span>
              <strong>{usage.credits.availableBalance.toLocaleString()}</strong>
            </div>
            <div className="dsm-loomy-row" style={{ justifyContent: 'space-between' }}>
              <span className="dsm-loomy-muted">{t('credits.daily')}</span>
              <span>
                {usage.credits.dailyBalance.toLocaleString()}
                {usage.credits.dailyQuota !== undefined && (
                  <span className="dsm-loomy-muted"> / {usage.credits.dailyQuota.toLocaleString()}</span>
                )}
              </span>
            </div>
            <div className="dsm-loomy-row" style={{ justifyContent: 'space-between' }}>
              <span className="dsm-loomy-muted">{t('credits.permanent')}</span>
              <span>{usage.credits.balance.toLocaleString()}</span>
            </div>
            {checkInNote && <div className="dsm-loomy-muted">{checkInNote}</div>}
          </>
        ) : (
          <div className="dsm-loomy-muted">
            {usage?.error ?? t('status.signedOut')}
          </div>
        )}

        {usage && usage.accounts.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <div className="dsm-loomy-muted">
              {t('accounts.title')} ({usage.accounts.length}) · {t('pill.accountsSwitch')}
            </div>
            {usage.accounts.map(acc => (
              <button
                key={acc.id}
                type="button"
                disabled={refreshing || !acc.enabled}
                className={`dsm-loomy-acct-row ${acc.active ? 'dsm-loomy-acct-row-active' : ''}`}
                onClick={() => { void selectAccount(acc.id) }}
              >
                <span>
                  {accountLabel(acc)}
                  {acc.health !== 'ok' && (
                    <span className="dsm-loomy-muted"> · {t(`accounts.health.${acc.health}` as LoomySettingsKey)}</span>
                  )}
                </span>
                <span style={{ fontVariantNumeric: 'tabular-nums', fontWeight: 500, textAlign: 'right' }}>
                  {acc.credits ? (
                    <>
                      <span>{acc.credits.availableBalance.toLocaleString()}</span>
                      <span className="dsm-loomy-muted" style={{ marginLeft: 4, fontSize: 11, fontWeight: 400 }}>
                        ({t('credits.source.daily')} {acc.credits.dailyBalance.toLocaleString()})
                      </span>
                    </>
                  ) : '—'}
                </span>
              </button>
            ))}
          </div>
        )}

        {usage?.credits && usage.credits.recentRecords.length > 0 && (
          <div className="dsm-loomy-ledger">
            {usage.credits.recentRecords.slice(0, 4).map(rec => (
              <div key={rec.ledgerId || `${rec.createdAt}-${rec.modelName}`} className="dsm-loomy-ledger-item">
                <span className="dsm-loomy-row" style={{ gap: 4 }}>
                  {rec.direction === 'debit' && (rec.consumeSource === 'daily' || rec.consumeSource === 'permanent' || rec.consumeSource === 'team') && (
                    <span className={`dsm-loomy-badge ${rec.consumeSource === 'daily' ? 'dsm-loomy-badge-ok' : rec.consumeSource === 'team' ? 'dsm-loomy-badge-info' : 'dsm-loomy-badge-warn'}`}>
                      {t(`credits.source.${rec.consumeSource}` as LoomySettingsKey)}
                    </span>
                  )}
                  <span>{rec.modelName ?? rec.description}</span>
                </span>
                <span>{rec.direction === 'credit' ? `+${rec.pointsActual}` : `-${rec.pointsActual}`}</span>
              </div>
            ))}
          </div>
        )}
      </div>,
      document.body,
    )
    : null

  return (
    <div ref={rootRef} className="dsm-loomy-composer-wrap">
      <button
        ref={anchorRef}
        type="button"
        className="dsm-loomy-pill"
        title={pillTitle}
        onClick={() => setOpen(v => !v)}
      >
        {label}
      </button>
      {popover}
    </div>
  )
}
