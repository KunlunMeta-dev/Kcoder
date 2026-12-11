import { StrictMode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { fetchKCoderAccount } from '../../src/kcoder/mobilePairing'
import { registerGatewayCommandTransport } from '../../src/kcoder/gatewayServiceBridge'
import { installConversationTraining } from '../../src/features/experience-improvement/install'

// Controlled transport only; this fixture never signs in or uploads conversations.
const unregister = registerGatewayCommandTransport(command => {
  if (command === 'get_app_preferences') return { experienceImprovementEnabled: true }
  throw new Error(`Unexpected fixture command: ${command}`)
})
if (new URLSearchParams(location.search).has('experience')) {
  const meta = document.createElement('meta')
  meta.name = 'kcoder-experience-api'
  meta.content = 'v1'
  document.head.append(meta)
}

export function AccountReader({ label }: { label: string }) {
  const [status, setStatus] = useState('loading')
  useEffect(() => {
    const controller = new AbortController()
    void fetchKCoderAccount(controller.signal).then(value => {
      if (!controller.signal.aborted) setStatus(value.account?.username ?? 'guest')
    }).catch(error => {
      if (!controller.signal.aborted) setStatus(String(error))
    })
    return () => controller.abort()
  }, [])
  return <output data-testid={label}>{status}</output>
}

let stopTraining = () => {}
void installConversationTraining().then(stop => {
  stopTraining = stop
  document.body.dataset.experienceReady = 'true'
})
const root = createRoot(document.getElementById('root')!)
root.render(<StrictMode><AccountReader label="sidebar-account" /><AccountReader label="settings-account" /></StrictMode>)
window.addEventListener('pagehide', () => { root.unmount(); stopTraining(); unregister() }, { once: true })
