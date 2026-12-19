export function parseStudioUpdateRepository(value) {
  if (typeof value !== 'string') return null;
  const match = /^([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\/([a-z0-9_.-]{1,100})$/i.exec(value);
  if (!match || match[0] !== value || ['.', '..'].includes(match[2])) return null;
  return { owner: match[1], repo: match[2] };
}

export function studioUpdateBuildMetadata(repository, release) {
  if (!release || repository === undefined) return {};
  if (!parseStudioUpdateRepository(repository)) {
    throw new Error('KCODER_STUDIO_UPDATE_REPOSITORY must name a GitHub repository as owner/repo.');
  }
  return { studioUpdateRepository: repository };
}

export function packagedStudioUpdateRepository(metadata, platform = process.platform, arch = process.arch) {
  if (platform !== 'win32' || arch !== 'x64') return null;
  return parseStudioUpdateRepository(metadata?.studioUpdateRepository);
}
