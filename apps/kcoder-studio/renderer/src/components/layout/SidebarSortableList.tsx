import {
  closestCenter,
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from '@dnd-kit/core'
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { GripVertical } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { cn } from '@/lib/utils'

interface SidebarSortableListProps<T> {
  items: T[]
  getId: (item: T) => string
  getLabel: (item: T) => string
  canDrag?: (item: T) => boolean
  getHandleLabel?: (item: T) => string
  renderItem: (item: T, handle?: ReactNode) => ReactNode
  onMove: (item: T, beforeItem: T | null) => Promise<void>
  className?: string
  testId: string
}

interface SortableItemProps {
  id: string
  disabled: boolean
  handleLabel?: string
  render: (handle?: ReactNode) => ReactNode
}

function SortableItem({ id, disabled, handleLabel, render }: SortableItemProps) {
  const {
    attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging, isOver,
  } = useSortable({ id, disabled })
  const dragProps = disabled ? undefined : { ...attributes, ...listeners }
  const rowDragProps = handleLabel === undefined ? dragProps : undefined
  const setRowRef = useCallback((node: HTMLDivElement | null) => {
    setNodeRef(node)
    // Give the keyboard sensor an explicit activator for rows without a handle.
    if (handleLabel === undefined) setActivatorNodeRef(node)
  }, [handleLabel, setActivatorNodeRef, setNodeRef])
  const handle = handleLabel !== undefined && !disabled ? (
    <button
      type="button"
      ref={setActivatorNodeRef}
      {...dragProps}
      aria-label={handleLabel}
      className="flex size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded-md text-[rgb(var(--color-sidebar-text-muted))] opacity-0 group-hover/project:opacity-100 group-focus-within/project:opacity-100 active:cursor-grabbing [@media(pointer:coarse)]:opacity-100"
    >
      <GripVertical className="size-3.5" aria-hidden="true" />
    </button>
  ) : undefined

  return (
    <div
      ref={setRowRef}
      data-sidebar-sortable-id={id}
      data-dragging={isDragging ? 'true' : undefined}
      className={cn(
        'relative',
        rowDragProps && 'touch-none',
        isDragging && 'z-[75]',
        isDragging && handleLabel === undefined && 'opacity-35',
        isOver &&
          !isDragging &&
          'before:absolute before:inset-x-2 before:-top-px before:z-[76] before:h-0.5 before:rounded-full before:bg-primary'
      )}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      {...rowDragProps}
    >
      {render(handle)}
    </div>
  )
}

export function SidebarSortableList<T>({
  items,
  getId,
  getLabel,
  canDrag = () => true,
  getHandleLabel,
  renderItem,
  onMove,
  className,
  testId,
}: SidebarSortableListProps<T>) {
  const sourceIds = useMemo(() => items.map(getId), [getId, items])
  const sourceSignature = sourceIds.join('\0')
  const [optimisticOrder, setOptimisticOrder] = useState<{
    sourceSignature: string
    ids: string[]
  } | null>(null)
  const orderedIds =
    optimisticOrder?.sourceSignature === sourceSignature ? optimisticOrder.ids : sourceIds
  const [activeDrag, setActiveDrag] = useState<{ id: string; pointerDocument?: Document } | null>(null)
  const itemById = useMemo(
    () => new Map(items.map(item => [getId(item), item] as const)),
    [getId, items]
  )
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  )

  const handleDragStart = ({ active, activatorEvent }: DragStartEvent) => {
    const target = activatorEvent.target
    setActiveDrag({
      id: String(active.id),
      pointerDocument: activatorEvent.type === 'pointerdown' && target instanceof Node
        ? target.ownerDocument ?? undefined
        : undefined,
    })
  }
  useEffect(() => {
    const document = activeDrag?.pointerDocument
    const view = document?.defaultView
    if (!document || !view) return
    // The pointer can be released outside the application after it loses focus.
    const cancel = () => document.dispatchEvent(new Event('pointercancel'))
    view.addEventListener('blur', cancel)
    return () => view.removeEventListener('blur', cancel)
  }, [activeDrag])
  const handleDragEnd = async ({ active, over }: DragEndEvent) => {
    setActiveDrag(null)
    if (!over || active.id === over.id) return
    const oldIndex = orderedIds.indexOf(String(active.id))
    const newIndex = orderedIds.indexOf(String(over.id))
    if (oldIndex < 0 || newIndex < 0) return

    const previousIds = orderedIds
    const nextIds = arrayMove(previousIds, oldIndex, newIndex)
    const movedItem = itemById.get(String(active.id))
    const beforeItem = itemById.get(nextIds[newIndex + 1] ?? '') ?? null
    if (!movedItem) return

    setOptimisticOrder({ sourceSignature, ids: nextIds })
    try {
      await onMove(movedItem, beforeItem)
    } catch {
      setOptimisticOrder({ sourceSignature, ids: previousIds })
    }
  }

  const activeItem = activeDrag ? itemById.get(activeDrag.id) : undefined

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragStart={handleDragStart}
      onDragCancel={() => setActiveDrag(null)}
      onDragEnd={event => void handleDragEnd(event)}
    >
      <SortableContext items={orderedIds} strategy={verticalListSortingStrategy}>
        <div data-testid={testId} className={className}>
          {orderedIds.map(id => {
            const item = itemById.get(id)
            if (!item) return null
            return (
              <SortableItem
                key={id}
                id={id}
                disabled={!canDrag(item)}
                handleLabel={getHandleLabel?.(item)}
                render={handle => renderItem(item, handle)}
              />
            )
          })}
        </div>
      </SortableContext>
      {!getHandleLabel && (
        <DragOverlay dropAnimation={null}>
          {activeItem ? (
            <div className="max-w-[280px] truncate rounded-lg border border-border bg-background px-3 py-2 text-sm text-text-primary shadow-lg">
              {getLabel(activeItem)}
            </div>
          ) : null}
        </DragOverlay>
      )}
    </DndContext>
  )
}
