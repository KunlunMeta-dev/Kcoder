const JOB_RESULTS = new Set([
  'migration/history/create', 'migration/history/read', 'migration/history/run',
  'migration/history/cancel', 'migration/history/resume', 'migration/history/reinterpret/create',
]);

/** A shared Native connection may opt in even when one attached client uses the old schema. */
export function projectMigrationHistoryJob(message, method, client) {
  if (message.error || !message.result) return message;
  const project = value => {
    if (!value || typeof value !== 'object') return value;
    const fields = { ...value };
    if (client.migrationHistoryWorkerStateV1 !== true) delete fields.workerState;
    if (client.migrationHistorySourceTitleV1 !== true) delete fields.sourceTitle;
    return fields;
  };
  if (JOB_RESULTS.has(method)) return { ...message, result: project(message.result) };
  if (method === 'migration/history/jobs' && Array.isArray(message.result.jobs)) {
    return { ...message, result: { ...message.result, jobs: message.result.jobs.map(project) } };
  }
  return message;
}
