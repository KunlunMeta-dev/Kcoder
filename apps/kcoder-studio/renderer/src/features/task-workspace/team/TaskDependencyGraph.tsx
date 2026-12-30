import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import { DependencyStagesIcon } from './TeamIcons'
import { dependencyGraphLayout, type GraphTask } from './dependencyGraphLayout'
import { draftStages } from './dependencyStages'

export function TaskDependencyGraph({
  nodes,
  order,
  priorOnly = false,
  onChange,
}: {
  nodes: GraphTask[]
  order?: string[]
  priorOnly?: boolean
  onChange?: (id: string, parents: string[]) => void
}) {
  const { t, i18n } = useTranslation('taskWorkspace')
  const marker = 'dependency-' + useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const body = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(640)
  const [selected, setSelected] = useState<string>()
  const [hovered, setHovered] = useState<string>()
  const [notice, setNotice] = useState('')
  const layout = useMemo(() => dependencyGraphLayout(nodes, width, order), [nodes, order, width])
  const hasGraph = Boolean(layout)
  useLayoutEffect(() => {
    const element = body.current
    if (!element) return
    const measure = () => {
      if (element.clientWidth) setWidth(element.clientWidth)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [hasGraph])
  if (!layout)
    return (
      <p role="alert" className="text-sm text-destructive">
        {t('team.cycle')}
      </p>
    )
  const picked = layout.cards.find(c => c.node.nodeId === selected)
  const focused = picked ?? layout.cards.find(c => c.node.nodeId === hovered)
  const choose = (target: (typeof layout.cards)[number]) => {
    if (!onChange) return
    setNotice('')
    if (!picked || picked === target) {
      setSelected(picked ? undefined : target.node.nodeId)
      return
    }
    if (priorOnly && picked.number >= target.number) {
      setNotice(t('team.diagram.earlier'))
      return
    }
    const id = picked.node.nodeId
    const before = target.node.dependsOn
    const removing = before.includes(id)
    const parents = removing ? before.filter(key => key !== id) : [...before, id]
    const next = nodes.map(n => (n === target.node ? { ...n, dependsOn: parents } : n))
    if (!removing && !draftStages(next)) {
      setNotice(t('team.diagram.cycle'))
      return
    }
    if (!removing && layout.edges.length >= 128) {
      setNotice(t('team.checkFields'))
      return
    }
    setSelected(undefined)
    onChange(target.node.nodeId, parents)
  }
  const hint = picked
    ? t('team.diagram.pickTarget', { from: picked.number })
    : onChange
      ? t('team.diagram.edit')
      : t('team.diagram.direction')
  return (
    <section
      className="min-w-0 w-full space-y-2"
      data-testid="team-plan-stages"
      aria-label={t('team.diagram.title')}
      onKeyDown={e => {
        if (e.key === 'Escape' && picked) {
          e.stopPropagation()
          e.preventDefault()
          setSelected(undefined)
          setNotice('')
        }
      }}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h3 className="inline-flex items-center gap-2 text-sm font-medium">
          <DependencyStagesIcon aria-hidden className="size-4 text-text-secondary" />
          {t('team.diagram.title')}
        </h3>
        <span className="text-xs text-text-secondary" aria-live="polite">
          {hint}
        </span>
        {picked && (
          <button
            type="button"
            className="text-xs text-focus hover:underline"
            onClick={() => {
              setNotice('')
              setSelected(undefined)
            }}
          >
            {t('team.cancel')}
          </button>
        )}
      </div>
      {notice && (
        <p role="status" className="text-xs text-destructive">
          {notice}
        </p>
      )}
      <div
        ref={body}
        className="max-h-80 overflow-auto rounded-xl border border-border bg-muted/40"
        onMouseLeave={() => setHovered(undefined)}
      >
        <div className="relative mx-auto" style={{ width: layout.width, height: layout.height }}>
          <svg
            className="pointer-events-none absolute inset-0 text-focus"
            width={layout.width}
            height={layout.height}
            aria-hidden
          >
            <defs>
              <marker
                id={marker}
                markerWidth="8"
                markerHeight="8"
                refX="7"
                refY="4"
                orient="auto"
                markerUnits="userSpaceOnUse"
              >
                <path fill="currentColor" d="M0 0 L8 4 L0 8 Z" />
              </marker>
            </defs>
            {layout.edges.map(edge => (
              <path
                key={edge.from + '-' + edge.to}
                data-edge={edge.from + '-' + edge.to}
                d={edge.path}
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinejoin="round"
                opacity={
                  focused && edge.from !== focused.number && edge.to !== focused.number ? 0.22 : 1
                }
                markerEnd={'url(#' + marker + ')'}
              />
            ))}
          </svg>
          {layout.cards.map(card => {
            const { node, number, parents } = card
            const name = node.title.trim() || t('team.nodeNumber', { index: number })
            const condition =
              parents.length === 0
                ? t('team.noDependencies')
                : t(parents.length === 1 ? 'team.diagram.only' : 'team.diagram.all', {
                    ids: parents.join(i18n.language.startsWith('zh') ? '、' : ', '),
                  })
            const active = card === picked
            const related =
              focused &&
              (focused === card ||
                focused.parents.includes(number) ||
                parents.includes(focused.number))
            const Tag = onChange ? 'button' : 'div'
            return (
              <Tag
                key={node.nodeId}
                {...(onChange && {
                  type: 'button' as const,
                  'aria-pressed': active,
                  onClick: () => choose(card),
                  onFocus: () => setHovered(node.nodeId),
                  onBlur: () => setHovered(undefined),
                  'aria-label': t('team.diagram.task', { index: number, name, condition }),
                })}
                title={name + ' · ' + condition}
                data-node={number}
                onMouseEnter={() => setHovered(node.nodeId)}
                className={cn(
                  'absolute flex min-w-0 items-center gap-2 rounded-xl border bg-background px-2 text-left shadow-sm',
                  related ? 'border-focus' : 'border-border',
                  onChange && 'hover:border-focus focus-visible:outline-focus',
                  active && 'ring-2 ring-focus/25'
                )}
                style={{
                  left: card.x,
                  top: card.y,
                  width: layout.nodeWidth,
                  height: layout.nodeHeight,
                }}
              >
                <span
                  className={cn(
                    'flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-medium tabular-nums',
                    active ? 'bg-focus text-white' : 'bg-muted text-text-primary'
                  )}
                >
                  {number}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-text-primary">
                    {name}
                  </span>
                  <span
                    className={cn(
                      'block truncate text-xs',
                      parents.length ? 'text-focus' : 'text-text-secondary'
                    )}
                  >
                    {condition}
                  </span>
                </span>
              </Tag>
            )
          })}
        </div>
      </div>
    </section>
  )
}
