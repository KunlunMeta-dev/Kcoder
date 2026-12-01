import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react'
import {
  GroupAttachmentError,
  type GroupAttachmentFailure,
  type GroupAttachmentUploader,
} from './groupAttachments'

export interface GroupAttachmentItem {
  key: number
  name: string
  status: 'uploading' | 'ready' | 'failed'
  sent: number
  total: number
  path?: string
  failure?: GroupAttachmentFailure
}

function hasFiles(transfer: DataTransfer | null) {
  return !!transfer && Array.from(transfer.types ?? []).includes('Files')
}

/**
 * Files the user adds to one composer before sending. Each upload has its own
 * cancellation; removing a file or leaving the room cancels what is still running.
 * `capacity` is how many more attachments the room accepts.
 */
export function useGroupAttachments(
  uploader: GroupAttachmentUploader | null,
  roomId: string,
  capacity: number,
  enabled = true
) {
  const [items, setItems] = useState<GroupAttachmentItem[]>([])
  const [dragging, setDragging] = useState(false)
  const next = useRef(0)
  const running = useRef(new Map<number, AbortController>())
  const latest = useRef(items)
  useEffect(() => {
    latest.current = items
  }, [items])

  useEffect(() => {
    const uploads = running.current
    return () => {
      for (const controller of uploads.values()) controller.abort()
      uploads.clear()
    }
  }, [roomId])

  const update = useCallback(
    (key: number, change: Partial<GroupAttachmentItem>) =>
      setItems(rows => rows.map(row => (row.key === key ? { ...row, ...change } : row))),
    []
  )

  const add = useCallback(
    (files: readonly File[]) => {
      if (!uploader || !enabled) return
      let used = latest.current.filter(item => item.status !== 'failed').length
      const names = new Set(
        latest.current.filter(item => item.status !== 'failed').map(item => item.name)
      )
      const added: GroupAttachmentItem[] = []
      for (const file of files) {
        if (names.has(file.name)) continue
        names.add(file.name)
        const key = next.current++
        if (used >= capacity) {
          added.push({
            key,
            name: file.name,
            status: 'failed',
            sent: 0,
            total: file.size,
            failure: 'limit',
          })
          continue
        }
        used++
        added.push({ key, name: file.name, status: 'uploading', sent: 0, total: file.size })
        const controller = new AbortController()
        running.current.set(key, controller)
        void uploader(file, roomId, {
          signal: controller.signal,
          onProgress: (sent, total) => update(key, { sent, total }),
        }).then(
          path => {
            if (running.current.get(key) !== controller) return
            running.current.delete(key)
            update(key, { status: 'ready', path, sent: file.size })
          },
          error => {
            if (running.current.get(key) !== controller) return
            running.current.delete(key)
            update(key, {
              status: 'failed',
              failure: error instanceof GroupAttachmentError ? error.reason : 'failed',
            })
          }
        )
      }
      if (added.length) {
        latest.current = [...latest.current, ...added]
        setItems(rows => [...rows, ...added])
      }
    },
    [uploader, roomId, capacity, enabled, update]
  )

  const remove = useCallback((key: number) => {
    running.current.get(key)?.abort()
    running.current.delete(key)
    setItems(rows => rows.filter(row => row.key !== key))
  }, [])

  const clear = useCallback(() => {
    for (const controller of running.current.values()) controller.abort()
    running.current.clear()
    setItems([])
  }, [])

  const dropTarget = {
    onDragOver: (event: DragEvent<HTMLElement>) => {
      if (!hasFiles(event.dataTransfer)) return
      event.preventDefault()
      setDragging(enabled && !!uploader)
    },
    onDragLeave: (event: DragEvent<HTMLElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false)
    },
    onDrop: (event: DragEvent<HTMLElement>) => {
      if (!hasFiles(event.dataTransfer)) return
      event.preventDefault()
      setDragging(false)
      add(Array.from(event.dataTransfer.files))
    },
  }

  return {
    available: !!uploader,
    items,
    dragging,
    paths: items.flatMap(item => (item.status === 'ready' && item.path ? [item.path] : [])),
    uploading: items.some(item => item.status === 'uploading'),
    add,
    remove,
    clear,
    dropTarget,
  }
}

export type GroupAttachments = ReturnType<typeof useGroupAttachments>
