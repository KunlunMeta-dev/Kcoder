import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef } from 'react'
import type { RefObject } from 'react'
import { closeHistory, history, isHistoryTransaction, redo, redoDepth, undo } from 'prosemirror-history'
import { keymap } from 'prosemirror-keymap'
import { Slice, type Node as ProseMirrorNode } from 'prosemirror-model'
import { AllSelection, EditorState, Plugin, TextSelection } from 'prosemirror-state'
import { EditorView } from 'prosemirror-view'
import { ComposerMentionNodeView } from './ComposerMentionNodeView'
import { composerPathLabels } from './composerPathLabels'
import {
  composerSchema,
  createComposerDocument,
  OBJECT_REPLACEMENT_CHARACTER,
  serializeComposerDocument,
  serializeComposerSlice,
} from './composerProseMirrorModel'

export interface ComposerEditorSnapshot {
  value: string
  selectionOffset: number
  selectionStart: number
  selectionEnd: number
}

export type ComposerEditorRef = RefObject<ComposerEditorHandle | null>

export interface ComposerEditorHandle {
  element: HTMLElement | null
  readonly revision: number
  focus: (selectionOffset?: number) => void
  getSnapshot: () => ComposerEditorSnapshot
  setValue: (value: string, selectionOffset?: number) => void
  appendQuickPhrase: (content: string, marker: object) => boolean
  isAtVerticalBoundary: (direction: 'up' | 'down') => boolean
}

interface ComposerProseMirrorEditorProps {
  value: string
  historyScope?: string
  onQuickPhraseChange?: (marker: object, undo: boolean) => void
  onChange: (value: string) => void
  onSnapshotChange: (snapshot: ComposerEditorSnapshot) => void
  onKeyDown: (event: KeyboardEvent, snapshot: ComposerEditorSnapshot) => boolean
  onBeforeInput: (event: InputEvent, snapshot: ComposerEditorSnapshot) => boolean
  onKeyUp: (event: KeyboardEvent) => void
  onCompositionStart: () => void
  onCompositionEnd: () => void
  onPaste: (event: ClipboardEvent) => boolean
  onDrop: (event: DragEvent) => boolean
  onOpenMentionFile?: (path: string) => void
  onClick: () => void
  onFocus: () => void
  disabled?: boolean
  placeholder: string
  testId: string
  rows: number
  textareaRef: RefObject<HTMLElement | null>
  className: string
}

const EXTERNAL_VALUE_META = 'composer-external-value'

function isVerticalArrow(event: KeyboardEvent) {
  return event.key === 'ArrowUp' || event.key === 'ArrowDown'
}

function syncComposerDomSelection(view: EditorView) {
  const selection = view.dom.ownerDocument.getSelection()
  if (!view.hasFocus() || !selection?.anchorNode || !selection.focusNode
    || !view.dom.contains(selection.anchorNode) || !view.dom.contains(selection.focusNode)) return
  const anchor = view.posAtDOM(selection.anchorNode, selection.anchorOffset)
  const head = view.posAtDOM(selection.focusNode, selection.focusOffset)
  const { state } = view
  if (anchor === state.selection.anchor && head === state.selection.head) return
  view.dispatch(state.tr.setSelection(TextSelection.between(state.doc.resolve(anchor), state.doc.resolve(head))))
}

export const ComposerProseMirrorEditor = forwardRef<
  ComposerEditorHandle,
  ComposerProseMirrorEditorProps
>(function ComposerProseMirrorEditor(props, forwardedRef) {
  const mountRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const textareaRefRef = useRef(props.textareaRef)
  const initialPropsRef = useRef(props)
  const callbacksRef = useRef(props)
  const internalValueRef = useRef(props.value)
  const historyScope = useRef(props.historyScope)
  const revision = useRef(0)
  callbacksRef.current = props

  useLayoutEffect(() => {
    textareaRefRef.current = props.textareaRef
    ;(props.textareaRef as { current: HTMLElement | null }).current = viewRef.current?.dom ?? null
  }, [props.textareaRef])

  useImperativeHandle(
    forwardedRef,
    () => ({
      get element() {
        return viewRef.current?.dom ?? null
      },
      get revision() {
        return revision.current
      },
      focus(selectionOffset) {
        const view = viewRef.current
        if (!view) return
        view.focus()
        if (selectionOffset !== undefined && view.editable) {
          const { doc, tr } = view.state
          const position = positionFromSerializedOffset(doc, selectionOffset)
          view.dispatch(tr.setSelection(TextSelection.create(doc, position)).scrollIntoView())
        }
      },
      getSnapshot() {
        return viewRef.current ? readComposerSnapshot(viewRef.current.state) : emptySnapshot()
      },
      setValue(value, selectionOffset = value.length) {
        const view = viewRef.current
        if (!view) return
        replaceComposerValue(view, value, selectionOffset)
      },
      appendQuickPhrase(content, marker) {
        const view = viewRef.current
        if (!view?.editable) return false
        const { state } = view
        // A file-only stash must not delete the selected text.
        if (!content) return true
        const { empty, from, to } = state.selection
        // AllSelection also spans the paragraph wrapper. Keep inline edits inside it.
        const end = state.doc.content.size - 1
        const insertAt = empty ? end : Math.max(1, from)
        const text = empty && state.doc.firstChild?.content.size ? '\n' + content : content
        const fragment = createComposerDocument(text).firstChild!.content
        const tr = closeHistory(state.tr).replaceWith(insertAt, empty ? end : Math.min(end, to), fragment)
        tr.setDocAttribute('quickPhrase', marker)
        view.dispatch(tr.setSelection(TextSelection.create(tr.doc, insertAt + fragment.size)))
        return view.state.doc.attrs.quickPhrase === marker
      },
      isAtVerticalBoundary(direction) {
        const view = viewRef.current
        return Boolean(view?.state.selection.empty && view.endOfTextblock(direction))
      },
    }),
    []
  )

  useEffect(() => {
    const mount = mountRef.current
    if (!mount) return
    const initialProps = initialPropsRef.current

    const view: EditorView = new EditorView(mount, {
      state: EditorState.create({
        doc: createComposerDocument(initialProps.value),
        plugins: [
          composerPathLabels,
          new Plugin({
            filterTransaction(transaction) {
              return !transaction.docChanged || !containsObjectReplacementCharacter(transaction.doc)
            },
          }),
          history(),
          keymap({
            'Mod-z': undo,
            'Mod-y': redo,
            'Shift-Mod-z': redo,
            'Shift-Enter': (state, dispatch) => {
              dispatch?.(state.tr.replaceSelectionWith(composerSchema.nodes.hard_break.create()))
              return true
            },
          }),
        ],
      }),
      attributes: editorAttributes(initialProps),
      clipboardTextSerializer(slice) {
        return serializeComposerSlice(slice)
      },
      editable: () => !callbacksRef.current.disabled,
      nodeViews: {
        composer_mention(node, view, getPos) {
          return new ComposerMentionNodeView(node, view, getPos, path =>
            callbacksRef.current.onOpenMentionFile?.(path)
          )
        },
      },
      dispatchTransaction(transaction) {
        const previous = view.state
        let nextState = previous.apply(transaction)
        const before = previous.doc.attrs.quickPhrase
        const after = nextState.doc.attrs.quickPhrase
        // Close the other end of the phrase group before the next keystroke.
        if (before !== after && !isHistoryTransaction(transaction)) {
          nextState = nextState.apply(closeHistory(nextState.tr))
        }
        if (previous.doc !== nextState.doc) revision.current += 1
        view.updateState(nextState)
        if (before !== after) {
          const undoing = isHistoryTransaction(transaction) && redoDepth(nextState) > redoDepth(previous)
          callbacksRef.current.onQuickPhraseChange?.(undoing ? before : after, undoing)
        }
        const snapshot = readComposerSnapshot(nextState)
        internalValueRef.current = snapshot.value
        if (transaction.docChanged && !transaction.getMeta(EXTERNAL_VALUE_META)) {
          callbacksRef.current.onChange(snapshot.value)
        }
        callbacksRef.current.onSnapshotChange(snapshot)
      },
      handleKeyDown(view, event) {
        if (!isVerticalArrow(event)) return false
        // A native caret shortcut can precede the browser's selectionchange event.
        syncComposerDomSelection(view)
        const handled = callbacksRef.current.onKeyDown(event, readComposerSnapshot(view.state))
        if (handled) event.stopImmediatePropagation()
        return handled
      },
      handleTextInput(_view, from, to, text): boolean {
        if (!text.includes(OBJECT_REPLACEMENT_CHARACTER)) return false
        const sanitizedText = text.replaceAll(OBJECT_REPLACEMENT_CHARACTER, '')
        if (sanitizedText) view.dispatch(view.state.tr.insertText(sanitizedText, from, to))
        return true
      },
      handlePaste(view, event) {
        const text =
          event.clipboardData?.getData('text/plain') || event.clipboardData?.getData('text')
        if (!text) return false
        const paragraph = createComposerDocument(text).firstChild
        if (!paragraph) return false
        const transaction = view.state.tr.replaceSelection(new Slice(paragraph.content, 0, 0))
        view.dispatch(
          transaction.setMeta('paste', true).setMeta('uiEvent', 'paste').scrollIntoView()
        )
        return true
      },
      handleDOMEvents: {
        paste(_view, event) {
          return callbacksRef.current.onPaste(event)
        },
        drop(_view, event) {
          return callbacksRef.current.onDrop(event)
        },
        keyup(view, event) {
          if ((event.key === 'Home' || event.key === 'End') && !event.isComposing && !view.composing) {
            syncComposerDomSelection(view)
          }
          callbacksRef.current.onKeyUp(event)
          return false
        },
        compositionstart() {
          callbacksRef.current.onCompositionStart()
          return false
        },
        compositionend() {
          callbacksRef.current.onCompositionEnd()
          return false
        },
        click() {
          callbacksRef.current.onClick()
          return false
        },
        focus() {
          callbacksRef.current.onFocus()
          return false
        },
      },
    })

    const handleKeyDownCapture = (event: KeyboardEvent) => {
      if (isVerticalArrow(event)) return
      // Home/End and selection changes can land before the next selectionchange.
      // Do not trap a horizontal arrow at a boundary the caret already left.
      if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !event.isComposing && !view.composing) {
        syncComposerDomSelection(view)
      }
      if (selectAllComposerContent(view, event)) {
        event.preventDefault()
        event.stopImmediatePropagation()
        return
      }
      const handledByComposer = callbacksRef.current.onKeyDown(
        event,
        readComposerSnapshot(view.state)
      )
      if (!handledByComposer && !moveCaretAcrossComposerMention(view, event)) return
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    const handleCopyCapture = (event: ClipboardEvent) => {
      if (!event.clipboardData || view.state.selection.empty) return
      const snapshot = readComposerSnapshot(view.state)
      event.clipboardData.setData(
        'text/plain',
        snapshot.value.slice(snapshot.selectionStart, snapshot.selectionEnd)
      )
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    const handleBeforeInputCapture = (event: InputEvent) => {
      const handledByComposer = callbacksRef.current.onBeforeInput(
        event,
        readComposerSnapshot(view.state)
      )
      const containsReplacementCharacter = event.data?.includes(OBJECT_REPLACEMENT_CHARACTER)
      if (!handledByComposer && !containsReplacementCharacter) return
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    view.dom.addEventListener('keydown', handleKeyDownCapture, true)
    view.dom.addEventListener('beforeinput', handleBeforeInputCapture, true)
    view.dom.addEventListener('copy', handleCopyCapture, true)

    viewRef.current = view
    ;(textareaRefRef.current as { current: HTMLElement | null }).current = view.dom
    defineComposerValueProperty(view)
    callbacksRef.current.onSnapshotChange(readComposerSnapshot(view.state))

    return () => {
      if (viewRef.current === view) viewRef.current = null
      if (textareaRefRef.current.current === view.dom) {
        ;(textareaRefRef.current as { current: HTMLElement | null }).current = null
      }
      view.dom.removeEventListener('keydown', handleKeyDownCapture, true)
      view.dom.removeEventListener('beforeinput', handleBeforeInputCapture, true)
      view.dom.removeEventListener('copy', handleCopyCapture, true)
      view.destroy()
    }
  }, [])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const currentProps = callbacksRef.current
    view.setProps({
      attributes: editorAttributes(currentProps),
      editable: () => !callbacksRef.current.disabled,
    })
  }, [props.className, props.disabled, props.placeholder, props.rows, props.testId])

  useLayoutEffect(() => {
    const view = viewRef.current
    if (!view || historyScope.current === props.historyScope) return
    // Preserve the DOM and its listeners while discarding both branches of the old owner's history.
    historyScope.current = props.historyScope
    revision.current += 1
    const doc = createComposerDocument(props.value)
    view.updateState(EditorState.create({ doc, plugins: view.state.plugins, selection: TextSelection.atEnd(doc) }))
    internalValueRef.current = props.value
    callbacksRef.current.onSnapshotChange(readComposerSnapshot(view.state))
  }, [props.historyScope, props.value])

  useEffect(() => {
    const view = viewRef.current
    if (!view || props.value === internalValueRef.current) return
    const selectionOffset = view.hasFocus() ? props.value.length : undefined
    replaceComposerValue(view, props.value, selectionOffset, true)
  }, [props.value])

  return (
    <div className="relative min-w-0 flex-1 w-full">
      <div ref={mountRef} />
      {!props.value && (
        <div
          className={`${props.className} pointer-events-none absolute inset-0 !text-text-muted/55`}
        >
          {props.placeholder}
        </div>
      )}
    </div>
  )
})

function editorAttributes(props: ComposerProseMirrorEditorProps): Record<string, string> {
  return {
    'data-testid': props.testId,
    role: 'textbox',
    'aria-multiline': 'true',
    'aria-disabled': String(Boolean(props.disabled)),
    'aria-readonly': String(Boolean(props.disabled)),
    spellcheck: 'true',
    rows: String(props.rows),
    placeholder: props.placeholder,
    class: `${props.className} relative z-30 whitespace-pre-wrap break-words`,
  }
}

function defineComposerValueProperty(view: EditorView): void {
  Object.defineProperty(view.dom, 'value', {
    configurable: true,
    get: () => serializeComposerDocument(view.state.doc),
    set: nextValue => {
      const value = String(nextValue ?? '')
      replaceComposerValue(view, value, value.length)
    },
  })
}

function readComposerSnapshot(state: EditorState): ComposerEditorSnapshot {
  const value = serializeComposerDocument(state.doc)
  const anchor = serializedOffsetFromPosition(state.doc, state.selection.anchor)
  const head = serializedOffsetFromPosition(state.doc, state.selection.head)
  return {
    value,
    selectionOffset: head,
    selectionStart: Math.min(anchor, head),
    selectionEnd: Math.max(anchor, head),
  }
}

function emptySnapshot(): ComposerEditorSnapshot {
  return { value: '', selectionOffset: 0, selectionStart: 0, selectionEnd: 0 }
}

function moveCaretAcrossComposerMention(view: EditorView, event: KeyboardEvent): boolean {
  if (
    (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') ||
    event.shiftKey ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    !view.state.selection.empty
  ) {
    return false
  }

  const { $head } = view.state.selection
  if (event.key === 'ArrowLeft' && $head.pos === $head.start()) {
    return setComposerSelection(view, event, $head.pos)
  }
  if (event.key === 'ArrowRight' && $head.pos === $head.end()) {
    return setComposerSelection(view, event, $head.pos)
  }
  if (
    event.key === 'ArrowLeft' &&
    $head.nodeBefore?.isText &&
    $head.nodeBefore.text?.endsWith(' ') &&
    view.state.doc.resolve($head.pos - 1).nodeBefore?.type === composerSchema.nodes.composer_mention
  ) {
    return setComposerSelection(view, event, $head.pos - 1)
  }

  const mentionBefore = $head.nodeBefore?.type === composerSchema.nodes.composer_mention
  const mentionAfter = $head.nodeAfter?.type === composerSchema.nodes.composer_mention

  if (event.key === 'ArrowLeft' && mentionAfter) {
    return setComposerSelection(view, event, Math.max($head.start(), $head.pos - 1))
  }
  if (event.key === 'ArrowRight' && mentionBefore) {
    return setComposerSelection(view, event, Math.min($head.end(), $head.pos + 1))
  }

  const adjacentNode = event.key === 'ArrowLeft' ? $head.nodeBefore : $head.nodeAfter
  if (adjacentNode?.type === composerSchema.nodes.composer_mention) {
    const nextPosition =
      event.key === 'ArrowLeft'
        ? $head.pos - adjacentNode.nodeSize
        : $head.pos + adjacentNode.nodeSize
    return setComposerSelection(view, event, nextPosition)
  }

  const domMention = findComposerMentionFromDOMSelection(view)
  if (!domMention) return false
  const position = view.posAtDOM(domMention, 0)
  return setComposerSelection(view, event, event.key === 'ArrowLeft' ? position : position + 1)
}

function findComposerMentionFromDOMSelection(view: EditorView): HTMLElement | null {
  const anchorNode = view.dom.ownerDocument.getSelection()?.anchorNode
  const anchorElement =
    anchorNode instanceof HTMLElement ? anchorNode : (anchorNode?.parentElement ?? null)
  const mention = anchorElement?.closest<HTMLElement>('[data-composer-skill-reference]') ?? null
  return mention && view.dom.contains(mention) ? mention : null
}

function setComposerSelection(view: EditorView, event: KeyboardEvent, position: number): boolean {
  event.preventDefault()
  event.stopPropagation()
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, position)))
  view.focus()
  return true
}

function selectAllComposerContent(view: EditorView, event: KeyboardEvent): boolean {
  if (
    event.key.toLowerCase() !== 'a' ||
    !event.metaKey ||
    event.shiftKey ||
    event.altKey ||
    event.ctrlKey
  ) {
    return false
  }
  view.dispatch(view.state.tr.setSelection(new AllSelection(view.state.doc)))
  view.focus()
  return true
}

function containsObjectReplacementCharacter(doc: ProseMirrorNode): boolean {
  let containsCharacter = false
  doc.descendants(node => {
    if (node.isText && node.text?.includes(OBJECT_REPLACEMENT_CHARACTER)) {
      containsCharacter = true
      return false
    }
    return !containsCharacter
  })
  return containsCharacter
}

function replaceComposerValue(
  view: EditorView,
  value: string,
  selectionOffset?: number,
  external = false
): void {
  if (serializeComposerDocument(view.state.doc) === value) {
    if (selectionOffset === undefined) return
    const selection = TextSelection.create(
      view.state.doc,
      positionFromSerializedOffset(view.state.doc, selectionOffset)
    )
    if (selection.eq(view.state.selection)) return
    let selectionTransaction = view.state.tr.setSelection(selection)
    if (external) selectionTransaction = selectionTransaction.setMeta(EXTERNAL_VALUE_META, true)
    view.dispatch(selectionTransaction)
    return
  }

  const nextDoc = createComposerDocument(value)
  let transaction = view.state.tr.replaceWith(0, view.state.doc.content.size, nextDoc.content)
  if (selectionOffset !== undefined) {
    transaction = transaction.setSelection(
      TextSelection.create(
        transaction.doc,
        positionFromSerializedOffset(transaction.doc, selectionOffset)
      )
    )
  }
  if (external) transaction = transaction.setMeta(EXTERNAL_VALUE_META, true)
  view.dispatch(transaction)
}

function serializedOffsetFromPosition(doc: ProseMirrorNode, position: number): number {
  let serializedOffset = 0
  const paragraph = doc.firstChild
  if (!paragraph) return 0

  paragraph.forEach((node, nodeOffset) => {
    const nodeStart = nodeOffset + 1
    if (nodeStart >= position) return
    if (node.isText) {
      serializedOffset += Math.min(node.text?.length ?? 0, position - nodeStart)
      return
    }
    if (node.type === composerSchema.nodes.composer_mention) {
      if (position >= nodeStart + node.nodeSize) {
        serializedOffset += String(node.attrs.reference ?? '').length
      }
      return
    }
    if (node.type === composerSchema.nodes.hard_break && position >= nodeStart + node.nodeSize) {
      serializedOffset += 1
    }
  })
  return serializedOffset
}

function positionFromSerializedOffset(doc: ProseMirrorNode, targetOffset: number): number {
  const paragraph = doc.firstChild
  if (!paragraph) return 1
  const normalizedTarget = Math.max(0, targetOffset)
  let serializedOffset = 0
  let position = doc.content.size - 1
  let resolved = false

  paragraph.forEach((node, nodeOffset) => {
    if (resolved) return
    const nodeStart = nodeOffset + 1
    if (node.isText) {
      const length = node.text?.length ?? 0
      if (normalizedTarget <= serializedOffset + length) {
        position = nodeStart + normalizedTarget - serializedOffset
        resolved = true
      } else {
        serializedOffset += length
      }
      return
    }

    const serializedLength =
      node.type === composerSchema.nodes.composer_mention
        ? String(node.attrs.reference ?? '').length
        : node.type === composerSchema.nodes.hard_break
          ? 1
          : 0
    if (normalizedTarget <= serializedOffset) {
      position = nodeStart
      resolved = true
    } else if (normalizedTarget <= serializedOffset + serializedLength) {
      position = nodeStart + node.nodeSize
      resolved = true
    } else {
      serializedOffset += serializedLength
    }
  })
  return position
}
