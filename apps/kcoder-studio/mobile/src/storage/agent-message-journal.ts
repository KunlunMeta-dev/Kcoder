import { AgentMessageJournal } from '../../../shared/agentMessageJournal';
import { metadataStorage, type MetadataAuthority } from './metadata-authority';
import { withLocalMetadata } from './context-lock';
import { isProfileStateRemovalPending } from './profile-state-removal';
export const agentMessageJournalPrefix = (profileId: string) => `kcoder-studio:mobile-agent-messages:v1:${encodeURIComponent(profileId)}:`;
/** Short metadata transactions contain no network waits or target authorization verdicts. */
export function mobileAgentMessageJournal(profileId: string, scope: string, current: () => boolean) {
  let authority: MetadataAuthority | undefined;
  const check = () => { if (!current() || isProfileStateRemovalPending(profileId)) throw new Error('agent_messages_owner_changed'); };
  const prefix = agentMessageJournalPrefix(profileId);
  return new AgentMessageJournal({
    getItem: key => metadataStorage(authority, check).getItem(prefix + key),
    setItem: (key, value) => metadataStorage(authority, check).setItem(prefix + key, value),
  }, scope, work => withLocalMetadata('gateway-profile-index', async owned => {
    check(); authority = owned;
    try { return await work(); } finally { authority = undefined; }
  }));
}
