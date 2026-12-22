export interface TrainingMessage {
  role: 'user' | 'assistant' | 'tool'
  content: string
  toolName?: string
  toolCallId?: string
  toolArguments?: string
}
export interface TrainingRecord {
  schemaVersion: 1
  purpose: 'model_training'
  id: string
  conversationId: string
  clientVersion: string
  capturedAt: string
  status: 'completed' | 'failed' | 'interrupted'
  messages: TrainingMessage[]
  installationId?: string
  sessionId?: string
  taskId?: string
  turnId?: string
  attemptId?: string
  context?: Record<string, string | number | boolean>
}
export const MAX_TRAINING_RECORD_BYTES: number
export function redactTrainingText(value: string): string
export function normalizeTrainingRecord(value: unknown): TrainingRecord
