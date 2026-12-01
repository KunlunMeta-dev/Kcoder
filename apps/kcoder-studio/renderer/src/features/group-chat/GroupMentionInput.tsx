import { AvatarMentions, mentionName, type Members, type MentionChannel } from './groupMentions'
import { useTranslation } from '@/hooks/useTranslation'
import { PROJECT_COMPOSER_INPUT_CLASS, PROJECT_COMPOSER_INPUT_MAX_HEIGHT, useAutoResizeTextarea } from '@/components/chat/composer/useAutoResizeTextarea'
import {
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
  type TextareaHTMLAttributes,
} from 'react'
import { createPortal } from 'react-dom'

export function GroupMentionInput({
  members,
  inputRef,
  channel = 'meeting',
  onRedirect,
  onValue,
  ...props
}: TextareaHTMLAttributes<HTMLTextAreaElement> & {
  channel?: MentionChannel
  onRedirect?: (active: boolean) => void
  members: Members
  inputRef: RefObject<HTMLTextAreaElement | null>
  onValue: (text: string) => void
}) {
  const { t } = useTranslation('groupChat')
  useAutoResizeTextarea(String(props.value ?? ''), PROJECT_COMPOSER_INPUT_MAX_HEIGHT, inputRef)
  const composing = useRef(false)
  const composers = useContext(AvatarMentions)
  const [at, setAt] = useState<{ start: number; end: number; query: string } | null>(null)
  useLayoutEffect(() => {
    if (!composers || props.disabled) return
    const insert = (name: string, memberId?: string, redirect?: boolean) => {
      const el = inputRef.current
      const target = members.find(m => m.status.state === 'online' &&
        (memberId ? m.profile.memberId === memberId : m.profile.displayName === name))
      if (!el || !target) return
      onRedirect?.(Boolean(redirect))
      const prefix = el.value.slice(0, el.selectionStart) + '@' + mentionName(target.profile, members) + ' '
      onValue(prefix + el.value.slice(el.selectionEnd))
      setAt(null)
      requestAnimationFrame(() => { el.focus(); el.setSelectionRange(prefix.length, prefix.length) })
    }
    composers.set(channel, insert)
    return () => { if (composers.get(channel) === insert) composers.delete(channel) }
  }, [composers, channel, inputRef, members, onValue, onRedirect, props.disabled])
  const id = useId()
  const [index, setIndex] = useState(0)
  const [anchor, setAnchor] = useState({ left: 0, bottom: 0 })
  const names = members.filter(
    m =>
      m.status.state === 'online' &&
      m.profile.displayName.toLocaleLowerCase().includes(at?.query.toLocaleLowerCase() ?? '')
  )
  const choices = names.map(m => ({ id: m.profile.memberId, name: mentionName(m.profile, members) }))
  const all = t('casual.everyone')
  if (members.some(m => m.status.state === 'online') && all.toLowerCase().includes(at?.query.toLowerCase() ?? ''))
    choices.push({ id: '@everyone', name: all })
  const open = !!at && choices.length > 0 && !props.disabled
  function track(el: HTMLTextAreaElement) {
    const end = el.selectionStart
    const match = el.value
      .slice(0, end)
      .match(/(?:^|[^\p{Script=Latin}0-9_@])@([^@\s，,。！？!?]*)$/u)
    setAt(
      match && el.selectionEnd === end
        ? { start: end - match[1].length - 1, end, query: match[1] }
        : null
    )
    setIndex(0)
  }
  function pick(i: number) {
    const el = inputRef.current
    if (!el || !at || !choices[i]) return
    const prefix = el.value.slice(0, at.start) + '@' + choices[i].name + ' '
    onValue(prefix + el.value.slice(at.end))
    setAt(null)
    requestAnimationFrame(() => {
      if (document.activeElement === el) el.setSelectionRange(prefix.length, prefix.length)
    })
  }
  useLayoutEffect(() => {
    if (!open) return
    const position = () => {
      const rect = inputRef.current?.getBoundingClientRect()
      if (rect)
        setAnchor({
          left: Math.max(4, Math.min(rect.left, window.innerWidth - 200)),
          bottom: Math.max(4, window.innerHeight - rect.top + 3),
        })
    }
    position()
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    return () => {
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
    }
  }, [open, inputRef])
  return (
    <>
      <textarea
        {...props}
        ref={inputRef}
        rows={2}
        className={PROJECT_COMPOSER_INPUT_CLASS}
        aria-autocomplete="list"
        aria-controls={open ? id : undefined}
        aria-activedescendant={open ? id + '-' + index : undefined}
        onChange={e => {
          onValue(e.currentTarget.value)
          track(e.currentTarget)
        }}
        onSelect={e => track(e.currentTarget)}
        onClick={e => track(e.currentTarget)}
        onBlur={() => setAt(null)}
        onCompositionStart={e => { composing.current = true; props.onCompositionStart?.(e) }}
        onCompositionEnd={e => { composing.current = false; props.onCompositionEnd?.(e) }}
        onKeyDown={e => {
          if (composing.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
          if (e.key === 'Enter' && e.repeat) { e.preventDefault(); return }
          if (open) {
            if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              setAt(null)
              return
            }
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault()
              setIndex(i => (i + (e.key === 'ArrowUp' ? -1 : 1) + choices.length) % choices.length)
              return
            }
            if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
              e.preventDefault()
              pick(index)
              return
            }
          }
          props.onKeyDown?.(e)
          if (e.defaultPrevented || e.key !== 'Enter' || e.shiftKey || e.altKey) return
          e.preventDefault()
          const form = e.currentTarget.form
          const send = form?.querySelector<HTMLButtonElement>('button[type="submit"]')
          if (send && !send.disabled) form?.requestSubmit(send)
        }}
      />
      {open &&
        createPortal(
          <div
            id={id}
            role="listbox"
            style={anchor}
            className="fixed z-[150] grid max-h-52 min-w-40 max-w-64 overflow-y-auto rounded-xl border border-border bg-background p-1 shadow-lg"
          >
            {choices.map((choice, i) => (
              <button
                key={choice.id}
                id={id + '-' + i}
                role="option"
                aria-selected={index === i}
                tabIndex={-1}
                type="button"
                className={
                  'truncate rounded-lg px-3 py-2 text-left ' + (i === index ? 'bg-muted' : '')
                }
                onMouseDown={e => e.preventDefault()}
                onClick={() => pick(i)}
              >
                @{choice.name}
              </button>
            ))}
          </div>,
          document.body
        )}
    </>
  )
}
