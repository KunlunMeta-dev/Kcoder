/** Parsing progress polling bounds (design §3.6), shared with Mobile. */
export {
  STATUS_POLL_FAST_MS,
  STATUS_POLL_SLOW_MS,
  STATUS_POLL_FAST_WINDOW_MS,
  STATUS_POLL_MAX_MS,
  STATUS_POLL_MAX_IDS,
  isTerminalDocumentStatus,
  statusPollDelay,
  statusPollIds,
  mergeDocumentStatuses,
} from '../../../../shared/knowledgeHubLogic'
