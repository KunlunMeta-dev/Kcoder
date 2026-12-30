import { render } from '@testing-library/react'
import { expect, it } from 'vitest'
import { GroupMemberAvatar } from './GroupMemberBadge'

it.each([
  ['  architect  ', 'A'],
  ['中文专家', '中'],
  ['e\u0301lodie', 'É'],
  ['👩‍💻 Expert', '👩‍💻'],
  ['  ', '?'],
])('renders the local monogram for %s', (name, initial) => {
  const { container } = render(<GroupMemberAvatar name={name} color={2} />)
  const avatar = container.querySelector('.group-member-avatar')
  expect(avatar).toHaveTextContent(initial)
  expect(avatar).toHaveAttribute('data-member-color', '2')
  expect(avatar).toHaveAttribute('aria-hidden', 'true')
  expect(container.querySelector('img')).toBeNull()
})
