import { useMemo, useState } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import { summarizeUsage, type UsageStats } from '@/kcoder/usageHistory'
import { Button } from '@/components/ui/button'
import { SettingsSelect } from './SettingsSelect'

interface Reminder {
  period: 'day' | 'month'
  currency: 'CNY' | 'USD'
  tokens: string
  amount: string
  rate: string
}
const initial: Reminder = { period: 'day', currency: 'CNY', tokens: '', amount: '', rate: '' }
const decimal = (value: string) => /^\d{1,10}(\.\d{1,6})?$/.test(value) && Number(value) > 0
const positiveInteger = (value: string) =>
  /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0
function valid(value: Reminder) {
  return (
    (value.period === 'day' || value.period === 'month') &&
    (value.currency === 'CNY' || value.currency === 'USD') &&
    [value.tokens, value.rate, value.amount].every(item => typeof item === 'string') &&
    Boolean(value.tokens || value.amount) &&
    (!value.tokens || positiveInteger(value.tokens)) &&
    ((!value.amount && !value.rate) || (decimal(value.amount) && decimal(value.rate)))
  )
}

function readReminder(key: string): Reminder | null {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? 'null')
    return value && valid(value) ? value : null
  } catch {
    return null
  }
}

// Compare exact millionths of the chosen currency. The user supplies one blended
// rate per million tokens. No rate is inferred from provider IDs or billing data.
function units(value: string) {
  const [whole, fraction = ''] = value.split('.')
  return BigInt(whole + fraction.padEnd(6, '0'))
}

function evaluate(stats: UsageStats, reminder: Reminder) {
  const daily = summarizeUsage(stats).daily
  const start = new Date(stats.generatedAtMs)
  start.setUTCHours(0, 0, 0, 0)
  if (reminder.period === 'month') start.setUTCDate(1)
  const first = start.toISOString().slice(0, 10)
  const rows = daily.filter(day => day.label >= first)
  const tokens = rows.reduce((sum, day) => sum + day.totalTokens, 0)
  const missing = rows.reduce((sum, day) => sum + day.unreportedRequests, 0)
  const partial =
    !stats.history || stats.history.trackedSinceMs > start.getTime() || daily[0].label > first
  const known = rows.some(day => day.requests > day.unreportedRequests) || (!missing && !partial)
  const spend = reminder.rate && known ? units(reminder.rate) * BigInt(tokens) : undefined
  return {
    tokens,
    missing,
    known,
    partial,
    spend: spend === undefined ? undefined : Number(spend) / 1e12,
    tokenWarning: known && Boolean(reminder.tokens) && tokens >= Number(reminder.tokens),
    amountWarning: spend !== undefined && spend >= units(reminder.amount) * 1000000n,
  }
}

export function UsageBudgetReminder({
  storageKey,
  stats,
}: {
  storageKey: string
  stats: UsageStats
}) {
  const { t, i18n } = useTranslation('common')
  const [saved, setSaved] = useState(() => readReminder(storageKey))
  const [draft, setDraft] = useState(saved ?? initial)
  const [failed, setFailed] = useState(false)
  const summary = useMemo(() => saved && evaluate(stats, saved), [saved, stats])
  const label = (key: string) => t(`usageHistory.budget_${key}`)
  const locale = i18n.resolvedLanguage
  const save = (value: Reminder | null) => {
    try {
      if (value) localStorage.setItem(storageKey, JSON.stringify(value))
      else localStorage.removeItem(storageKey)
      setSaved(value)
      if (!value) setDraft(initial)
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }
  const numeric = (key: 'tokens' | 'amount' | 'rate') => (
    <label className="grid gap-1">
      {label(key)}
      <input
        data-testid={`budget-${key}`}
        value={draft[key]}
        inputMode={key === 'tokens' ? 'numeric' : 'decimal'}
        onChange={event => setDraft({ ...draft, [key]: event.target.value.trim() })}
        className="h-9 min-w-0 rounded-lg border border-border bg-background px-2 text-text-primary max-md:min-h-11"
      />
    </label>
  )
  return (
    <section className="mb-4 space-y-2 rounded-xl border border-border p-3 text-sm">
      {saved && summary && (
        <div data-testid="budget-summary" role="status" className="space-y-1">
          <p>
            {label(saved.period)} ·{' '}
            {summary.known
              ? t('usageHistory.budget_recorded', { tokens: summary.tokens.toLocaleString(locale) })
              : label('unknown')}
            {summary.spend !== undefined &&
              ` · ${t('usageHistory.budget_estimate', {
                currency: saved.currency,
                amount:
                  summary.spend > 0 && summary.spend < 0.000001
                    ? '<0.000001'
                    : summary.spend.toLocaleString(locale, { maximumFractionDigits: 6 }),
              })}`}
          </p>
          {summary.missing > 0 && (
            <p>{t('usageHistory.budget_missing', { count: summary.missing })}</p>
          )}
          {summary.partial && <p>{label('partial')}</p>}
          {(summary.tokenWarning || summary.amountWarning) && (
            <p className="font-medium text-warning" data-testid="budget-warning">
              {summary.tokenWarning && label('tokenWarning')}{' '}
              {summary.amountWarning && label('amountWarning')}
            </p>
          )}
        </div>
      )}
      <details>
        <summary className="cursor-pointer font-medium">{label('title')}</summary>
        <form
          className="mt-3 space-y-3"
          onSubmit={event => {
            event.preventDefault()
            if (valid(draft)) save(draft)
          }}
        >
          <p className="text-text-secondary">{label('help')}</p>
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            <label className="grid gap-1">
              {label('period')}
              <SettingsSelect
                data-testid="budget-period"
                value={draft.period}
                onChange={event =>
                  setDraft({ ...draft, period: event.target.value === 'day' ? 'day' : 'month' })
                }
              >
                <option value="day">{label('day')}</option>
                <option value="month">{label('month')}</option>
              </SettingsSelect>
            </label>
            {numeric('tokens')}
            <label className="grid gap-1">
              {label('currency')}
              <SettingsSelect
                value={draft.currency}
                onChange={event =>
                  setDraft({ ...draft, currency: event.target.value === 'USD' ? 'USD' : 'CNY' })
                }
              >
                <option value="CNY">CNY</option>
                <option value="USD">USD</option>
              </SettingsSelect>
            </label>
            {numeric('rate')}
            {numeric('amount')}
          </div>
          {!valid(draft) && <p className="text-text-secondary">{label('validate')}</p>}
          {failed && (
            <p role="alert" className="text-destructive">
              {label('failed')}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" data-testid="budget-save" disabled={!valid(draft)}>
              {label('save')}
            </Button>
            {saved && (
              <Button type="button" variant="outline" onClick={() => save(null)}>
                {label('clear')}
              </Button>
            )}
          </div>
        </form>
      </details>
    </section>
  )
}
