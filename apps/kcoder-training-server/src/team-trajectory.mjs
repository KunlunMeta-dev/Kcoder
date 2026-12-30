import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  normalizeTrainingRecord,
  redactTrainingText,
} from '../../kcoder-studio/shared/conversationTraining.mjs';

export const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// The ordinary collector also accepts partial observations for analytics. A
// reviewed training sample must contain the complete linked exchange instead.
function completeTrajectory(messages) {
  if (messages[0]?.role !== 'user') return false;
  const seen = new Set();
  const pending = new Map();
  let answered = false;
  for (const { role, content, toolName, toolCallId, toolArguments } of messages) {
    const hasToolFields = toolName !== undefined || toolCallId !== undefined || toolArguments !== undefined;
    if (role === 'user') {
      if (hasToolFields || !content.trim()) return false;
      answered = false;
    } else if (role === 'assistant' && !hasToolFields) {
      if (content.trim()) answered = true;
    } else {
      if (
        !toolName ||
        !toolCallId?.trim() ||
        redactTrainingText(toolName) !== toolName ||
        redactTrainingText(toolCallId) !== toolCallId
      )
        return false;
      if (role === 'assistant') {
        if (seen.has(toolCallId)) return false;
        try {
          JSON.parse(toolArguments);
        } catch {
          return false;
        }
        seen.add(toolCallId);
        pending.set(toolCallId, toolName);
      } else {
        if (toolArguments !== undefined || pending.get(toolCallId) !== toolName) return false;
        pending.delete(toolCallId);
      }
      answered = false;
    }
  }
  return answered && !pending.size;
}

// Reconstruct the canonical field order after a PostgreSQL JSONB round trip.
// Never silently redact or repair a payload that differs from the one reviewed.
export function reviewedTrajectory(value) {
  let record;
  try {
    record = normalizeTrainingRecord(value);
  } catch (error) {
    if (error.message === 'INVALID_TRAINING_RECORD') return null;
    throw error;
  }
  if (
    record.status !== 'completed' ||
    record.context?.complete === false ||
    !isDeepStrictEqual(record, value) ||
    !completeTrajectory(record.messages)
  )
    return null;
  return record;
}
