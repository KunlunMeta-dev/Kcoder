/** An editor may outlive the collapsed disclosure that opened it. */
export function focusGroupControl(control: HTMLElement | null) {
  const disclosure = control?.closest('details:not([open])')
  const target = disclosure?.querySelector<HTMLElement>(':scope > summary') ?? control
  target?.focus({ preventScroll: true })
}
