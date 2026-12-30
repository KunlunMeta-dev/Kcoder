import { useCallback, useEffect, useRef, useState } from 'react'
import { useRetainedPageVisible } from '@/components/layout/retainedPageState'
import {
  evolutionFailureKind,
  readEvolutionSettings,
  readEvolutionStatus,
  saveEvolutionSettings,
} from '@/kcoder/evolution/evolutionApi'
import type {
  EvolutionSettings,
  EvolutionSettingsReadResult,
  EvolutionStatusResult,
} from '@/kcoder/evolution/evolutionContract'
import { subscribeEvolutionChanged } from '@/kcoder/evolution/evolutionEvents'

export type EvolutionSettingsNotice =
  'load_failed' | 'conflict' | 'unconfirmed' | 'save_failed' | 'saved'

export interface EvolutionSettingsState {
  snapshot: EvolutionSettingsReadResult | null
  /** Value shown while a write is pending; falls back to the verified snapshot. */
  settings: EvolutionSettings | null
  status: EvolutionStatusResult | null
  statusFailed: boolean
  loading: boolean
  saving: boolean
  notice: EvolutionSettingsNotice | null
  /** A conflict or unknown write outcome blocks further writes until refresh. */
  blocked: boolean
  save(next: EvolutionSettings, dailyReviewEnabled?: boolean): Promise<boolean>
  refresh(): Promise<void>
  refreshStatus(): Promise<void>
}

/**
 * Revision-checked settings ownership for one target. Writes are serial,
 * carry the observed revision and are never retried or replayed automatically.
 */
export function useEvolutionSettings(
  serverId: string,
  isCurrent: () => boolean,
  workspace?: string
): EvolutionSettingsState {
  const [snapshot, setSnapshot] = useState<EvolutionSettingsReadResult | null>(null)
  const [pending, setPending] = useState<EvolutionSettings | null>(null)
  const [status, setStatus] = useState<EvolutionStatusResult | null>(null)
  const [statusFailed, setStatusFailed] = useState(false)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<EvolutionSettingsNotice | null>(null)
  const generation = useRef(0)
  const statusGeneration = useRef(0)
  const savingRef = useRef(false)
  const snapshotRef = useRef<EvolutionSettingsReadResult | null>(null)
  const active = useRef(true)
  const visible = useRetainedPageVisible()
  const current = useCallback(() => active.current && isCurrent(), [isCurrent])

  const refreshStatus = useCallback(async () => {
    const ticket = ++statusGeneration.current
    try {
      const next = await readEvolutionStatus(serverId, workspace)
      if (!current() || ticket !== statusGeneration.current) return
      setStatus(next)
      setStatusFailed(false)
    } catch {
      if (current() && ticket === statusGeneration.current) setStatusFailed(true)
    }
  }, [current, serverId, workspace])

  const refresh = useCallback(async () => {
    if (savingRef.current) return
    const ticket = ++generation.current
    setLoading(true)
    setNotice(null)
    void refreshStatus()
    try {
      const next = await readEvolutionSettings(serverId)
      if (!current() || ticket !== generation.current) return
      snapshotRef.current = next
      setSnapshot(next)
      setPending(null)
    } catch {
      if (current() && ticket === generation.current) setNotice('load_failed')
    } finally {
      if (current() && ticket === generation.current) setLoading(false)
    }
  }, [current, refreshStatus, serverId])

  useEffect(() => {
    active.current = true
    queueMicrotask(() => {
      if (active.current) void refresh()
    })
    return () => {
      active.current = false
      generation.current += 1
      statusGeneration.current += 1
    }
  }, [refresh])

  useEffect(
    () =>
      subscribeEvolutionChanged(event => {
        // Notifications are refetch hints; the settings snapshot keeps its own revision.
        if (visible && event.deviceId === serverId) void refreshStatus()
      }),
    [refreshStatus, serverId, visible]
  )

  // A pass with no proposal and new observations do not emit change events.
  // Only poll the open, visible settings page, one request at a time.
  const enabled = snapshot?.settings.enabled
  const running = status?.dailyReview?.running || status?.jobs?.some(job => job.state === 'running')
  const hidden = useRef(!visible)
  useEffect(() => {
    if (!visible) {
      hidden.current = true
      return
    }
    if (!enabled) return
    let active = true
    let timer: number | undefined
    const schedule = () => {
      if (active) timer = window.setTimeout(update, running ? 3000 : 15000)
    }
    const update = async () => {
      window.clearTimeout(timer)
      if (!active || document.hidden || !current()) return
      await refreshStatus()
      schedule()
    }
    if (hidden.current) void update()
    else schedule()
    hidden.current = false
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [current, enabled, refreshStatus, running, visible])

  useEffect(() => {
    if (notice !== 'saved') return
    const timer = window.setTimeout(() => setNotice(null), 3000)
    return () => window.clearTimeout(timer)
  }, [notice])

  const save = useCallback(
    async (next: EvolutionSettings, dailyReviewEnabled?: boolean) => {
      const base = snapshotRef.current
      if (!base || savingRef.current || notice === 'conflict' || notice === 'unconfirmed')
        return false
      savingRef.current = true
      const ticket = ++generation.current
      setSaving(true)
      setPending(next)
      setNotice(null)
      try {
        const saved = dailyReviewEnabled === undefined
          ? await saveEvolutionSettings(serverId, next, base.revision)
          : await saveEvolutionSettings(serverId, next, base.revision, dailyReviewEnabled)
        if (!current() || ticket !== generation.current) return false
        snapshotRef.current = saved
        setSnapshot(saved)
        setPending(null)
        setNotice('saved')
        void refreshStatus()
        return true
      } catch (error) {
        if (!current() || ticket !== generation.current) return false
        setPending(null)
        const kind = evolutionFailureKind(error, true)
        setNotice(
          kind === 'conflict' ? 'conflict' : kind === 'unconfirmed' ? 'unconfirmed' : 'save_failed'
        )
        return false
      } finally {
        savingRef.current = false
        if (current() && ticket === generation.current) setSaving(false)
      }
    },
    [current, notice, refreshStatus, serverId]
  )

  return {
    snapshot,
    settings: pending ?? snapshot?.settings ?? null,
    status,
    statusFailed,
    loading,
    saving,
    notice,
    blocked: notice === 'conflict' || notice === 'unconfirmed',
    save,
    refresh,
    refreshStatus,
  }
}
