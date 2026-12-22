/** An explicit instruction to replace the room's current goal. Questions remain read-only. */
export function redirectsRoom(text: string) {
  const value = text.trim()
  return !/[？?]$/u.test(value) &&
    /^(?:搞错了[，,。\s]*(?:应该|改|换)|换个方向|改为|改成|换成|更正[：:]|correction:|change the topic to |switch to )/iu.test(value)
}
