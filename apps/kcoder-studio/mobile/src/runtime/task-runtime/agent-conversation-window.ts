import { agentMessageUtf8Bytes as utf8Bytes } from "../../../../shared/agentMessageMethods.mjs";
import type { AssistantTextChunkNode, ChatMessage } from "./types";

export const WINDOW_BYTES = 1024 * 1024;
export const WINDOW_MESSAGES = 1024;

/** Size immutable rows once, including the linked text-chunk history without a recursive JSON walk. */
export function conversationWindow() {
  const rowBytes = new WeakMap<ChatMessage, number>();
  const tailBytes = new WeakMap<AssistantTextChunkNode, number>();
  let measured = 0, growth = 0;

  function chunkBytes(tail: AssistantTextChunkNode) {
    const added: AssistantTextChunkNode[] = [];
    let node: AssistantTextChunkNode | undefined = tail;
    while (node && !tailBytes.has(node)) {
      added.push(node);
      node = node.previous;
    }
    let total = node ? tailBytes.get(node)! : 0;
    for (let i = added.length - 1; i >= 0; i--) {
      const current = added[i];
      const { previous, ...chunk } = current;
      total = utf8Bytes(JSON.stringify(chunk)) + (previous ? ',"previous":'.length + total : 0);
      tailBytes.set(current, total);
    }
    return total;
  }

  function messageBytes(message: ChatMessage) {
    const known = rowBytes.get(message);
    if (known !== undefined) return known;
    let tailTotal = 0;
    const orderedBlocks = message.orderedBlocks?.map(block => {
      if (block.kind !== "text" || !block.chunkTail) return block;
      tailTotal += ',"chunkTail":'.length + chunkBytes(block.chunkTail);
      return { ...block, chunkTail: undefined };
    });
    const bytes = utf8Bytes(JSON.stringify({ ...message, orderedBlocks })) + tailTotal;
    rowBytes.set(message, bytes);
    return bytes;
  }

  return {
    accepts(messages: ChatMessage[], frameBytes = 0, append = false) {
      if (messages.length > WINDOW_MESSAGES) return false;
      // A continuing text chunk grows the message body, ordered block and one chain node.
      // Thinking grows only the summary and ordered block. The allowance covers JSON
      // delimiters, numeric sequence/ordinal fields and Unicode boundary escapes.
      // Structural changes can copy earlier text and must always be measured exactly.
      growth += 4 * frameBytes + 256;
      if (append && measured + growth <= WINDOW_BYTES && growth < Math.max(65536, measured / 4)) return true;
      measured = 2 + Math.max(0, messages.length - 1);
      growth = 0;
      for (const message of messages) {
        measured += messageBytes(message);
        if (measured > WINDOW_BYTES) return false;
      }
      return true;
    },
  };
}

/** Only the ordinary in-order append paths in snapshotReducer can take the growth shortcut. */
export function continuesMeasuredBlock(before: ChatMessage[], after: ChatMessage[], method: string, eventType: unknown) {
  const first = before.at(-1), last = after.at(-1);
  if (!first || !last || first === last || first.id !== last.id || before.length !== after.length ||
      first.orderedBlocks?.length !== last.orderedBlocks?.length) return false;
  const oldBlock = first.orderedBlocks?.at(-1), block = last.orderedBlocks?.at(-1);
  if (!oldBlock || !block || oldBlock === block || oldBlock.id !== block.id) return false;
  if (method === "item/delta" && oldBlock.kind === "text" && block.kind === "text")
    return !!oldBlock.chunkTail && block.chunkTail?.previous === oldBlock.chunkTail;
  return method === "item/event" && eventType === "assistant_thinking_delta" &&
    oldBlock.kind === "thinking" && block.kind === "thinking";
}
