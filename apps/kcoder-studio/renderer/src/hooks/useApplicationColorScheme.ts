import { useEffect, useState } from 'react'

export type ApplicationColorScheme = 'light' | 'dark'

function getApplicationColorScheme(): ApplicationColorScheme {
  const root = document.documentElement
  return root.dataset.theme === 'dark' || root.classList.contains('dark') ? 'dark' : 'light'
}

export function useApplicationColorScheme(): ApplicationColorScheme {
  const [colorScheme, setColorScheme] = useState<ApplicationColorScheme>(() =>
    getApplicationColorScheme()
  )

  useEffect(() => {
    const root = document.documentElement
    const updateColorScheme = () => setColorScheme(getApplicationColorScheme())
    updateColorScheme()
    const observer = new MutationObserver(updateColorScheme)
    observer.observe(root, { attributes: true, attributeFilter: ['class', 'data-theme'] })
    return () => observer.disconnect()
  }, [])

  return colorScheme
}
