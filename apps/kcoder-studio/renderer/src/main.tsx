// KCoder modification: install the browser-to-app-server compatibility boundary before the
// otherwise upstream-identical renderer application graph evaluates.
// Initialize React Refresh before the application graph in bundled middleware mode.
import '@vitejs/plugin-react/preamble'
import './kcoder/installGatewayRuntime'
import './i18n'
import { Profiler, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import 'prosemirror-view/style/prosemirror.css'
import './styles/globals.css'
import './styles/disclosures.css'
import './styles/overlay-motion.css'
import App from './App.tsx'
import { installDebugPanelLogCapture } from './lib/debugPanel'
import { installDeveloperCommandMenu } from './lib/developerCommandMenu'
import { installExternalLinkHandler } from './lib/external-links'
import { redirectLegacyConnectorRoute } from './lib/navigation'
import { installPageZoomGuard } from './lib/pageZoomGuard'
import { installPerformanceDiagnostics, recordReactCommit } from './lib/performanceDiagnostics'
import { installStudioAutomationBridge } from './e2e/automation'
import { installDesktopExtensions } from '@extensions/desktop'

redirectLegacyConnectorRoute()
window.addEventListener('popstate', redirectLegacyConnectorRoute, true)
if (import.meta.hot) {
  import.meta.hot.dispose(() => window.removeEventListener('popstate', redirectLegacyConnectorRoute, true))
}

const isSystemDragPanel = false
if (!isSystemDragPanel) {
  installDebugPanelLogCapture()
  installStudioAutomationBridge()
  installDesktopExtensions()
  installExternalLinkHandler()
  installPageZoomGuard()
  installDeveloperCommandMenu()
  void import('./features/experience-improvement/install')
    .then(module => module.installConversationTraining()).catch(() => {})
}
const performanceDiagnostics = isSystemDragPanel ? null : installPerformanceDiagnostics()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {performanceDiagnostics ? (
      <Profiler id="studio-root" onRender={recordReactCommit}>
        <App />
      </Profiler>
    ) : (
      <App />
    )}
  </StrictMode>
)
