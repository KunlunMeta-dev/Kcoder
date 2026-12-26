import { defaultKeymap, history, historyKeymap, indentWithTab, undo } from '@codemirror/commands'
import { bracketMatching, syntaxHighlighting } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import {
  highlightSelectionMatches,
  searchKeymap,
  getSearchQuery,
  searchPanelOpen,
  openSearchPanel,
} from '@codemirror/search'
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from '@codemirror/view'
import { useTranslation } from '@/hooks/useTranslation'
import { useEffect, useRef, useState } from 'react'
import {
  languageForPath,
  workspaceFileLineSeparator,
  WORKSPACE_EDITOR_HIGHLIGHT_STYLE,
  WORKSPACE_EDITOR_THEME,
} from './workspaceTextFileEditorConfig'

interface WorkspaceTextFileEditorProps {
  path: string
  value: string
  onChange: (value: string) => void
  onSave: () => void
  closeSearch?: () => void
}

export function WorkspaceTextFileEditor({
  path,
  value,
  onChange,
  onSave,
  closeSearch,
}: WorkspaceTextFileEditorProps) {
  const { t } = useTranslation('common')
  const readOnly = Boolean(closeSearch)
  const editor = useRef<EditorView | null>(null)
  const [matches, setMatches] = useState({ index: 0, total: 0 })
  const [changed, setChanged] = useState(0)
  const hostRef = useRef<HTMLDivElement>(null)
  const initialValueRef = useRef(value)
  const onChangeRef = useRef(onChange)
  const onSaveRef = useRef(onSave)

  useEffect(() => {
    onChangeRef.current = onChange
    onSaveRef.current = onSave
  }, [onChange, onSave])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const saveKeymap = {
      key: 'Mod-s',
      preventDefault: true,
      run: () => {
        onSaveRef.current()
        return true
      },
    }
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: initialValueRef.current,
        extensions: [
          EditorState.lineSeparator.of(workspaceFileLineSeparator(initialValueRef.current)),
          EditorState.readOnly.of(readOnly),
          EditorView.editable.of(!readOnly),
          lineNumbers(),
          highlightActiveLineGutter(),
          history(),
          drawSelection(),
          highlightActiveLine(),
          highlightSelectionMatches(),
          bracketMatching(),
          syntaxHighlighting(WORKSPACE_EDITOR_HIGHLIGHT_STYLE),
          languageForPath(path),
          keymap.of([
            saveKeymap,
            indentWithTab,
            ...defaultKeymap,
            ...historyKeymap,
            ...searchKeymap,
          ]),
          EditorView.lineWrapping,
          EditorView.updateListener.of(update => {
            if (update.docChanged) onChangeRef.current(update.state.sliceDoc())
            const query = getSearchQuery(update.state)
            if (!searchPanelOpen(update.state) || !query.valid) {
              if (searchPanelOpen(update.startState)) {
                setMatches({ index: 0, total: 0 })
                setChanged(0)
              }
              return
            }
            if (
              !update.docChanged &&
              !update.selectionSet &&
              query.eq(getSearchQuery(update.startState))
            )
              return
            const pos = update.state.selection.main.from
            const cursor = query.getCursor(update.state)
            let total = 0,
              index = 0
            for (let item = cursor.next(); !item.done; item = cursor.next()) {
              total++
              if (item.value.from <= pos) index = total
            }
            setMatches({ index, total })
            if (
              update.docChanged &&
              update.transactions.some(tr => tr.isUserEvent('input.replace'))
            ) {
              let count = 0
              update.changes.iterChanges(() => {
                count++
              }, true)
              setChanged(count)
            } else if (!query.eq(getSearchQuery(update.startState))) setChanged(0)
          }),
          EditorView.theme(WORKSPACE_EDITOR_THEME),
        ],
      }),
    })
    editor.current = view
    if (readOnly) openSearchPanel(view)
    else view.focus()
    return () => {
      editor.current = null
      view.destroy()
    }
  }, [path, readOnly])

  return (
    <>
      {(readOnly || matches.total > 0 || changed > 0) && (
        <div
          className="flex items-center gap-3 px-3 py-1 text-xs text-text-secondary"
          role="status"
        >
          {readOnly && <span>{t('workbench.findInPreview')}</span>}
          {t('workbench.findPosition', matches)}
          {changed > 0 && (
            <>
              {t('workbench.replacedCount', { count: changed })}
              <button
                type="button"
                onClick={() => {
                  if (editor.current) undo(editor.current)
                  setChanged(0)
                }}
              >
                {t('workbench.undoEdits')}
              </button>
            </>
          )}
          {closeSearch && (
            <button type="button" className="ml-auto" onClick={closeSearch}>
              {t('workbench.close')}
            </button>
          )}
        </div>
      )}
      <div ref={hostRef} data-testid="workspace-file-editor" className="min-h-0 flex-1" />
    </>
  )
}
