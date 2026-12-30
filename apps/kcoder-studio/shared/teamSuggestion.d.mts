import type { TeamNode } from './generated/contracts'
export function validTeamSuggestion(original:unknown,reply:unknown):reply is {nodes:TeamNode[];order:string[]}
