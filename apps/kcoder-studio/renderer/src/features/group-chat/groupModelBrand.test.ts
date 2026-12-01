import { describe, expect, it } from 'vitest'
import { GROUP_BRAND_AVATARS, groupModelBrand } from './groupModelBrand'

describe('group member model brand', () => {
  it.each([
    [{ provider: 'moonshot', model: 'kimi-k2' }, 'kimi'],
    [{ provider: 'zhipu', model: 'glm-4.6' }, 'glm'],
    [{ provider: 'custom', model: 'GLM-5' }, 'glm'],
    [{ provider: 'deepseek', model: 'deepseek-chat' }, 'deepseek'],
    [{ provider: 'dashscope', model: 'qwen3-max' }, 'qwen'],
    [{ provider: 'MiniMax', model: 'MiniMax-M2' }, 'minimax'],
    [{ provider: 'anthropic', model: 'claude-opus-5-5' }, 'claude'],
    [{ provider: 'openai', model: 'gpt-5' }, 'gpt'],
    [{ provider: 'google', model: 'gemini-3-pro' }, 'gemini'],
  ])('maps %o to %s with an official image', (model, brand) => {
    expect(groupModelBrand(model)).toBe(brand)
    expect(GROUP_BRAND_AVATARS[groupModelBrand(model)!]).toBeTruthy()
  })

  it('prefers the provider over the model and leaves unknown models without a brand', () => {
    expect(groupModelBrand({ provider: 'deepseek', model: 'qwen-distill' })).toBe('deepseek')
    expect(groupModelBrand({ provider: 'offline', model: 'fixture-model' })).toBeNull()
    expect(groupModelBrand(undefined)).toBeNull()
  })
})
