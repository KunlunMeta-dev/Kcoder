import { isTeamNode } from "./generated/contractGuards.team-work.mjs";

// Only the edges are model-editable. Responses must preserve the original node
// order, bindings and labels. Validate the full proposed topological order.
export function validTeamSuggestion(original, reply) {
  if (
    !Array.isArray(original) ||
    original.length < 2 ||
    original.length > 32 ||
    !Array.isArray(reply?.nodes) ||
    !Array.isArray(reply.order) ||
    Object.keys(reply).length !== 2 ||
    reply.order.length !== original.length ||
    reply.nodes.length !== original.length
  )
    return false;
  const position = new Map(reply.order.map((id, index) => [id, index]));
  if (position.size !== original.length) return false;
  const seen = new Set();
  let edges = 0;
  return reply.nodes.every((node, index) => {
    const previous = original[index];
    if (
      !isTeamNode(previous) ||
      !isTeamNode(node) ||
      !position.has(node.nodeId) ||
      seen.has(node.nodeId) ||
      Object.keys(node).some(
        (k) =>
          ![
            "nodeId",
            "sourceThreadId",
            "workId",
            "scopeRef",
            "title",
            "dependsOn",
            "expert",
            "priority",
          ].includes(k),
      ) ||
      ["id", "version", "definitionSha256"].some(
        (k) => (node.expert?.[k] ?? null) !== (previous.expert?.[k] ?? null),
      ) ||
      [
        "nodeId",
        "sourceThreadId",
        "workId",
        "scopeRef",
        "title",
        "priority",
      ].some((k) => (node[k] ?? null) !== (previous[k] ?? null))
    )
      return false;
    seen.add(node.nodeId);
    edges += node.dependsOn.length;
    return (
      edges <= 128 &&
      new Set(node.dependsOn).size === node.dependsOn.length &&
      node.dependsOn.every(
        (key) =>
          position.has(key) && position.get(key) < position.get(node.nodeId),
      )
    );
  });
}
