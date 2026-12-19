import { render } from '@testing-library/react'
import { expect, it } from 'vitest'
import '@/i18n'
import { GroupHostQuestion } from './GroupHostQuestion'

it('keeps the options of a quoted host question visible with the question', () => {
  const { container } = render(<GroupHostQuestion decision={false} text={[
    '主持人提问', '> 这个周末你想选哪一个？', '> **A. 读书会**', '> **B. 徒步**', '', '完整背景资料',
  ].join('\n')} />)
  const visible = Array.from(container.children).filter(node => node.tagName !== 'DETAILS')
    .map(node => node.textContent).join(' ')
  expect(visible).toContain('这个周末你想选哪一个？')
  expect(visible).toContain('读书会')
  expect(visible).toContain('徒步')
  expect(visible).not.toContain('完整背景资料')
})

it('shows a follow-up question with all choices in one quoted line', () => {
  const { container } = render(<GroupHostQuestion decision={false}
    text={'> 读书会你想读什么？**A.** 非虚构　**B.** 小说　**C.** 你来推荐一个'} />)
  expect(container.querySelector('details')).toBeNull()
  expect(container).toHaveTextContent('你来推荐一个')
})

it.each(['需要你决定的具体问题', '待你裁定'])('shows a labelled decision headed %s with inline choices', label => {
  const { container } = render(<GroupHostQuestion decision={false}
    text={`**${label}（仅此一项）**：定稿后**何时执行**。A) 现在执行；B) 等你确认。\n\n其他背景资料`} />)
  const [question] = container.children
  expect(question).toHaveTextContent('何时执行')
  expect(question).toHaveTextContent('等你确认')
  expect(question).not.toHaveTextContent('其他背景资料')
})
