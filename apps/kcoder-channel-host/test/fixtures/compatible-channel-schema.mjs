// Frozen, historical schema additions shared by installer and Gateway fixtures.
export const COMPATIBLE_OBJECTS = `CREATE TABLE conversation_delivery_intents(
    owner TEXT NOT NULL, id TEXT NOT NULL, intent TEXT NOT NULL, hops TEXT NOT NULL,
    PRIMARY KEY(owner,id)
  );
CREATE INDEX conversation_delivery_reply ON conversation_delivery_intents(owner,coalesce(json_extract(intent,'$.original.reply.deliveryId'),
  json_extract(intent,'$.original.spacePost.routedReply.deliveryId')),id)
    WHERE json_extract(intent,'$.original.kind')='modelPublication';
CREATE INDEX inbox_route_feedback ON inbox(id)
    WHERE state='completed' AND json_extract(result,'$.feedbackPending')=1;`;
