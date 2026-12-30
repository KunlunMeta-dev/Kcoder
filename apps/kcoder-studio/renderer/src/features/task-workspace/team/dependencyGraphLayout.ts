import { dependencyStages, draftStages } from './dependencyStages'

export type GraphTask = { nodeId: string; title: string; dependsOn: string[] }
export type GraphCard = {
  node: GraphTask
  number: number
  column: number
  x: number
  y: number
  parents: number[]
}

const height = 58
const row = height + 20
const gutter = 56
const padding = 10

// Ranks only position the cards. Edges always come from individual dependsOn
// entries, including explicit edges that skip an intermediate column.
export function dependencyGraphLayout(
  nodes: GraphTask[],
  containerWidth: number,
  order?: string[]
) {
  const numbers = new Map(nodes.map((node, i) => [node.nodeId, i + 1]))
  if (
    !nodes.length ||
    numbers.size !== nodes.length ||
    nodes.some(node => new Set(node.dependsOn).size !== node.dependsOn.length)
  )
    return
  const layers = order ? dependencyStages(nodes, order) : draftStages(nodes)
  if (!layers) return
  const columns = layers.length
  const available = (containerWidth - padding * 2 - gutter * (columns - 1)) / columns
  const width = Math.max(118, Math.min(194, Math.floor(available)))
  const tallest = Math.max(...layers.map(ids => ids.length))
  const cards = new Map<string, GraphCard>()
  for (const [column, ids] of layers.entries()) {
    const items = ids
      .map(id => {
        const number = numbers.get(id)!
        const node = nodes[number - 1]
        const parents = node.dependsOn.map(key => cards.get(key)!)
        const center = parents.length
          ? parents.reduce((total, parent) => total + parent.y, 0) / parents.length
          : 0
        return {
          node,
          number,
          column,
          x: padding + column * (width + gutter),
          y: center,
          parents: parents.map(parent => parent.number).sort((a, b) => a - b),
        }
      })
      .sort((a, b) => a.y - b.y || a.number - b.number)
    // Keep roots in input order and place a child opposite its actual inputs.
    let next = padding
    for (const [i, item] of items.entries()) {
      const desired = column === 0 ? padding + i * row : item.y
      item.y = Math.round(
        Math.min(padding + (tallest - items.length + i) * row, Math.max(next, desired))
      )
      cards.set(item.node.nodeId, item)
      next = item.y + row
    }
  }
  const bottom = padding + (tallest - 1) * row + height
  const tracks: number[] = []
  const edges = [...cards.values()].flatMap(target =>
    target.parents.map((from, index) => {
      const origin = cards.get(nodes[from - 1].nodeId)!
      const x1 = origin.x + width,
        x2 = target.x - 3
      const y1 = origin.y + height / 2
      const y2 =
        target.y +
        height / 2 +
        (index - (target.parents.length - 1) / 2) * Math.min(12, 36 / target.parents.length)
      const gap = (x2 - x1) / 2
      let path = `M ${x1} ${y1} C ${x1 + gap} ${y1} ${x2 - gap} ${y2} ${x2} ${y2}`
      if (target.column > origin.column + 1) {
        // Route long edges through the gutters, clear of all intermediate nodes.
        let track = tracks.findIndex(end => end < origin.column)
        if (track < 0) track = tracks.length
        tracks[track] = target.column
        const y = bottom + 14 + track * 9
        const left = x1 + 12 + (track % 5) * 6,
          right = x2 - 12 - (track % 5) * 6
        path = `M ${x1} ${y1} H ${left} V ${y} H ${right} V ${y2} H ${x2}`
      }
      return { from, to: target.number, path }
    })
  )
  return {
    cards: nodes.map(n => cards.get(n.nodeId)!),
    edges,
    nodeWidth: width,
    nodeHeight: height,
    width: columns * width + (columns - 1) * gutter + padding * 2,
    height: bottom + padding + (tracks.length ? 14 + tracks.length * 9 : 0),
  }
}
