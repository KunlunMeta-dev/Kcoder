import claudeAvatar from '@/assets/model-avatars/claude.png'
import deepseekAvatar from '@/assets/model-avatars/deepseek.png'
import geminiAvatar from '@/assets/model-avatars/gemini.jpg'
import glmAvatar from '@/assets/model-avatars/glm.png'
import gptAvatar from '@/assets/model-avatars/gpt.png'
import kimiAvatar from '@/assets/model-avatars/kimi.jpg'
import minimaxAvatar from '@/assets/model-avatars/minimax.jpg'
import qwenAvatar from '@/assets/model-avatars/qwen.png'
import type { GroupModelSelection } from '../../../../shared/generated/contracts'

/** A model family a member's avatar stands for; `null` keeps the name's initial. */
export type GroupModelBrand =
  'kimi' | 'glm' | 'deepseek' | 'qwen' | 'minimax' | 'claude' | 'gpt' | 'gemini'

// A provider name is matched before a model name, and the first brand that matches wins.
const BRANDS: readonly [GroupModelBrand, readonly string[]][] = [
  ['kimi', ['kimi', 'moonshot']],
  ['glm', ['glm', 'zhipu', 'chatglm']],
  ['deepseek', ['deepseek']],
  ['qwen', ['qwen', 'dashscope', 'tongyi', 'qwq']],
  ['minimax', ['minimax', 'abab']],
  ['claude', ['claude', 'anthropic']],
  ['gpt', ['gpt', 'openai', 'o1-', 'o3-', 'o4-']],
  ['gemini', ['gemini']],
]

export function groupModelBrand(model?: GroupModelSelection): GroupModelBrand | null {
  if (!model) return null
  for (const text of [model.provider, model.model]) {
    const lower = text.toLowerCase()
    const hit = BRANDS.find(([, keys]) => keys.some(key => lower.includes(key)))
    if (hit) return hit[0]
  }
  return null
}

/** The official avatar of each known brand; an unknown model keeps the name's initial. */
export const GROUP_BRAND_AVATARS: Record<GroupModelBrand, string> = {
  kimi: kimiAvatar,
  glm: glmAvatar,
  deepseek: deepseekAvatar,
  qwen: qwenAvatar,
  minimax: minimaxAvatar,
  claude: claudeAvatar,
  gpt: gptAvatar,
  gemini: geminiAvatar,
}
