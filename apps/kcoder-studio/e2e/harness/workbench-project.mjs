// In a narrow editor the project selector collapses to its icon. Read the
// visible control and its accessible name in the same layout snapshot.
export async function composerProjectLabel(page) {
  return page.locator('[data-testid="project-work-button"]:visible').first().evaluate(button =>
    button.innerText.trim() || button.getAttribute('aria-label')?.trim() || '');
}
