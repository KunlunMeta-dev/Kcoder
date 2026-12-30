import { useState } from 'react'
import { GroupPhaseBar } from '../../src/features/group-chat/GroupPhaseBar'
import { KnowledgeHubTabs } from '../../src/features/knowledge-hub/KnowledgeHubTabs'
import { createRoot } from 'react-dom/client'
import { Button } from '../../src/components/ui/button'
import { ProjectExecution } from '../../src/features/task-workspace/team/ProjectExecution'
import { registerGatewayCommandTransport } from '../../src/kcoder/gatewayServiceBridge'
import i18n from '../../src/i18n'
import '../../src/styles/globals.css'

const locale = new URLSearchParams(location.search).get('locale') || 'zh-CN'
await i18n.changeLanguage(locale)
document.documentElement.lang = locale
const root = { deviceId: 'local', workspacePath: '/workspace', threadId: 'root', workId: 'team-project-demo' }
const nodes = Array.from({ length: 5 }, (_, i) => ({
  nodeId: 'task-' + i, title: 'Task ' + (i + 1), sourceThreadId: 'slot-' + i,
  workId: 'team-node-' + i, dependsOn: [],
}))
const graph = { ...root, graphId: 'demo', graphRevision: 1, title: 'Design', state: 'draft' as const, nodes, attempts: [] }
let state = 'ready'
let pending: (() => void) | undefined
Object.assign(window, { showMemberState: (next: string) => { state = next; pending?.() } })
registerGatewayCommandTransport(async (command, raw) => {
  if (command !== 'local_executor_request') throw Error(command)
  const { method } = raw as { method: string }
  if (method !== 'runtime.teamProjects') throw Error(method)
  if (state !== 'completed') await new Promise<void>(resolve => { pending = resolve })
  pending = undefined
  return {
    state, canStart: state === 'ready', scheduled: state === 'running',
    members: nodes.map(({ nodeId }, i) => ({
      nodeId, state: state === 'running' && i === 4 ? 'ready' : state,
      address: state === 'ready' || state === 'running' && i === 4 ? undefined : {
        ...root, threadId: 'abcd-1234-000' + i,
      },
    })),
  }
})

export function Panels() {
  const [tab, setTab] = useState('documents')
  const [active, setActive] = useState(false)
  return (
    <div className="p-4">
      <KnowledgeHubTabs label="Library" value={tab} idPrefix="library" onChange={setTab}
        options={[{ value: 'documents', label: 'Documents' }, { value: 'lookup', label: 'Search' }]} />
      <div data-testid="results" className="min-h-0 overflow-y-auto" style={{ height: 128 }}>
        <div data-testid="result-line">Search results</div>
        {tab === 'lookup' && <div style={{ height: 384 }} />}
      </div>
      <Button onClick={() => setActive(value => !value)}>Next phase</Button>
      <GroupPhaseBar phase={active ? 'listing_decisions' : 'proposing'} />
    </div>
  )
}

createRoot(document.getElementById('root')!).render(
  new URLSearchParams(location.search).has('panels') ? <Panels /> :
  <div className="h-dvh overflow-y-auto bg-background p-4 [scrollbar-gutter:stable]" data-testid="page-scroller">
    <Button variant="secondary" size="sm" data-testid="shared-control">Team projects</Button>
    <main className="my-4 min-w-0">
      <ProjectExecution graph={graph} root={root} active open={async () => {}} current={() => true} />
      <h2 data-testid="next-section">Overview</h2>
    </main>
  </div>
)
