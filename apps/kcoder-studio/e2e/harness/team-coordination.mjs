// Controlled model responses. All skill and message operations go through
// the two real team turns and the test's isolated, loopback-only host.
import assert from 'node:assert/strict';

const proposal = 'I own snake.html. Can you own keyboard.txt and verify the arrow keys?';
const agreement = 'Agreed. I will write keyboard.txt and leave snake.html to you.';

function lines(content) {
  const text = typeof content === 'string' ? content :
    Array.isArray(content) ? content.map(p => p.text ?? '').join('\n') : '';
  return text.split('\n').flatMap(line => {
    try { return [JSON.parse(line.slice(line.indexOf('{'), line.lastIndexOf('}') + 1))]; }
    catch { return []; }
  });
}

export function coordinationSteps(state, { developer, messages, results, peer, tool, released }) {
  const find = key => results.find(m => m.tool_call_id === key);
  const output = key => lines(find(key)?.content).at(-1);
  const when = (steps, ready) => { steps[0].ready = ready; return steps; };
  const references = messages.flatMap(m => lines(m.content))
    .filter(row => row.kind === 'untrusted_peer_agent_reference');
  const received = references.find(row => row.text === (developer ? agreement : proposal));
  if (!find('load-coordination')) {
    return when(tool('load-coordination', 'skill', { skill: 'session-coordination' }),
      () => released() && (developer || !!state.sent || !!state.failure));
  }
  const guidance = JSON.stringify(messages);
  if (!guidance.includes('agree on one writer') || !guidance.includes('Reconcile before retrying')) {
    state.failure = 'skill did not load';
    return;
  }
  state.loaded = true;
  if (developer && !find('sibling')) {
    return tool('sibling', 'ListSessions', {query:peer});
  }
  if (developer && !find('propose')) {
    const target = output('sibling')?.targets?.find(t => t.threadId === peer);
    if (!target) { state.failure = 'peer not visible'; return; }
    return tool('propose','SendSessionMessage',{
      targetThreadId:peer, targetAddress:target.address, mode:'enqueue_only', text:proposal,
    });
  }
  const key = developer ? 'propose' : 'agree';
  if (find(key)) {
    const reply = output(key);
    const receipt = reply?.receipt ?? reply;
    if (!receipt?.messageId) {
      state.failure = receipt?.code ?? 'no message receipt';
      return;
    }
    if (developer) state.sent = receipt.messageId;
    else {
      assert.equal(receipt.replyToMessageId, state.sent);
      state.replied = receipt.messageId;
      return;
    }
  }
  if (received) {
    assert.equal(received.sourceThreadId, peer);
    if (developer) {
      assert.equal(received.replyToMessageId, state.sent);
      state.delivered = received.messageId;
      return;
    }
    assert.equal(received.messageId, state.sent);
    return tool('agree', 'SendSessionMessage', {
      targetThreadId:received.sourceThreadId, targetAddress:received.sourceAddress,
      replyToMessageId:received.messageId, mode:'enqueue_only', text:agreement,
    });
  }
  // Drive one more safe tool boundary without generating a second send.
  const count = results.filter(m => m.tool_call_id.startsWith('boundary-')).length;
  if (count >= 6) { state.failure = 'peer message did not arrive'; return; }
  const id = 'boundary-' + count;
  const steps = developer
    ? tool(id,'GetSessionMessageReceipt',{messageId:state.sent})
    : tool(id,'ListSessions',{query:peer});
  steps[0].delayMs = 300;
  return when(steps, () => !developer || !!state.replied || !!state.failure);
}
