import { useState } from 'react'

/** Keep the active form tree mounted across breakpoint changes. CSS remains
 * responsive and the shell adopts the current breakpoint when the page closes. */
export function useSettingsLayout(preferMobile: boolean, keepPageTree: boolean): boolean {
  const [mobile, setMobile] = useState(preferMobile)
  if (!keepPageTree && mobile !== preferMobile) setMobile(preferMobile)
  return mobile
}
