/** Meeting setup and isolated probes share unlimited defaults and explicit test limits. */
export function groupRoomFixtureDraft({ members = ['Architect', 'Reviewer'],
  charter = { topic: '', goal: '' }, language = 'en', budget = {} } = {}) {
  return {
    charter: { ...charter },
    members: [
      ...members.map(displayName => ({ displayName, provider: 'fixture', model: 'group-fixture', workMode: 'kcoder' })),
      { displayName: 'Recorder', provider: 'fixture', model: 'group-fixture', workMode: 'kcoder', role: 'recorder' },
    ],
    author: 0, language, budget: { ...budget },
  }
}
