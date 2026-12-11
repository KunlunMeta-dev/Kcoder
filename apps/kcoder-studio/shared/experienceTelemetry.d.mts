export interface ExperienceEvent {
  id: string; installationId: string; sessionId: string; taskId?: string; turnId?: string; attemptId?: string;
  name: string; sequence: number; occurredAt: string; appVersion: string; platform: string;
  buildCommit?: string; properties: Record<string, string | number | boolean>;
}
export interface ExperienceBatch { schemaVersion: 1; id: string; events: ExperienceEvent[] }
export const MAX_EXPERIENCE_BATCH_BYTES: number
export const EXPERIENCE_EVENT_NAMES: Set<string>
export function normalizeExperienceProperties(input?: unknown): Record<string, string | number | boolean>
export function normalizeExperienceBatch(input: unknown): ExperienceBatch
export function classifyTrainingTask(record: {messages: Array<{role: string; content: string}>}): {category: string; demand: boolean; feature: string; analysisVersion: string; confidence: number}
