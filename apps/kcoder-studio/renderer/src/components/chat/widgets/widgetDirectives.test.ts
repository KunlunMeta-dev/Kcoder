import { expect, test } from 'vitest'
import { splitWidgetDirectives } from './widgetDirectives'

test('widget references preserve narrative order and identify repeated references', () => {
  expect(
    splitWidgetDirectives(
      'Before\n::kcoder-widget{widget_id="w-1" revision=2}\nAfter\n::kcoder-widget{widget_id="w-1", revision=2}'
    )
  ).toEqual([
    { kind: 'markdown', content: 'Before' },
    { kind: 'widget', reference: { widgetId: 'w-1', revision: 2 }, duplicate: false },
    { kind: 'markdown', content: 'After' },
    { kind: 'widget', reference: { widgetId: 'w-1', revision: 2 }, duplicate: true },
  ])
})

test.each([
  ['comma separator', '::kcoder-widget{widget_id="w-1", revision=2}'],
  ['tight syntax', '::kcoder-widget{widget_id=w-1,revision=2}'],
  ['quoted JSON keys and reversed order', '::kcoder-widget { "revision": "2", "widgetId": "w-1", }'],
  ['Chinese punctuation and quotes', '::kcoder-widget{widget-id＝“w-1”，revision：‘2’}。'],
  ['single quotes and semicolon', "::kcoder-widget{widget_id = 'w-1'; revision = '2'}"],
  ['multi-line JSON', '::kcoder-widget\n{\n  "widget_id": "w-1",\n  "revision": 2\n}'],
])('accepts a widget reference using %s', (_format, directive) => {
  expect(splitWidgetDirectives(`Before\n${directive}\nAfter`)).toEqual([
    { kind: 'markdown', content: 'Before' },
    { kind: 'widget', reference: { widgetId: 'w-1', revision: 2 }, duplicate: false },
    { kind: 'markdown', content: 'After' },
  ])
})

test('code fences, partial directives and unsafe identities remain text', () => {
  const content =
    '````md\n::kcoder-widget{widget_id="w-1", revision=1}\n```\n````\n::kcoder-widget{widget_id="../../private", revision=1}\n::kcoder-widget{widget_id="w-2" revision='
  expect(splitWidgetDirectives(content)).toEqual([{ kind: 'markdown', content }])
})

test.each([
  '    ::kcoder-widget{widget_id="w-1", revision=1}',
  'Example: ::kcoder-widget{widget_id="w-1", revision=1}',
  '::kcoder-widget{widget_id="w-1", widgetId="w-2"}',
  '::kcoder-widget{widget_id="w-1", revision=0}',
  '::kcoder-widget{widget_id="w-1", revision=1, source="extra"}',
  '::kcoder-widget{widget_id="w-1", revision=1, revision=2}',
])('preserves literal or invalid references as text', content => {
  expect(splitWidgetDirectives(content)).toEqual([{ kind: 'markdown', content }])
})
