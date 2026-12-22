import { createElement, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ExternalFileOpenPreview } from '../../../renderer/src/host/ExternalFileOpenPreview'
import '../../../renderer/src/i18n'

const operations = { submitted: 0 }
Object.assign(window, { ownedRenderedFilePreview: operations })

function OwnedDesktopDraft() {
  const [draft, setDraft] = useState('')
  return createElement('form', { onSubmit(event: React.FormEvent) {
    event.preventDefault()
    operations.submitted += 1
  } }, createElement('textarea', {
    'data-testid': 'owned-composer-draft', value: draft,
    onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => setDraft(event.target.value),
  }), createElement('button', { type: 'submit' }, 'Send'))
}

const root = document.getElementById('fixture')
if (!root) throw new Error('Owned preview fixture root is missing')
createRoot(root).render(createElement('main', null,
  createElement(OwnedDesktopDraft), createElement(ExternalFileOpenPreview),
))
