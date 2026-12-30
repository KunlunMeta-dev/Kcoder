export function parseStudioUpdateRepository(value) {
  if (typeof value !== 'string') return null;
  const match = /^([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\/([a-z0-9_.-]{1,100})$/i.exec(value);
  if (!match || match[0] !== value || ['.', '..'].includes(match[2])) return null;
  return { owner: match[1], repo: match[2] };
}

function certificatePin(value) {
  return typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/i.test(value);
}

export function studioUpdateBuildMetadata(repository, release, { signed = release, signerSha256 } = {}) {
  if (signerSha256 !== undefined && (!signed || !certificatePin(signerSha256) || !repository)) {
    throw new Error('Pinned Studio updates need a signed build, a repository and a SHA-256 certificate fingerprint.');
  }
  if (!signed || (!release && !signerSha256) || repository === undefined) return {};
  if (!parseStudioUpdateRepository(repository)) {
    throw new Error('KCODER_STUDIO_UPDATE_REPOSITORY must name a GitHub repository as owner/repo.');
  }
  return { studioUpdateRepository: repository,
    ...(signerSha256 ? { studioUpdateSignerSha256: signerSha256.toLowerCase() } : {}) };
}

export function packagedStudioUpdateRepository(metadata, platform = process.platform, arch = process.arch) {
  if (platform !== 'win32' || arch !== 'x64') return null;
  const source = parseStudioUpdateRepository(metadata?.studioUpdateRepository);
  const signerSha256 = metadata?.studioUpdateSignerSha256;
  if (signerSha256 === undefined) return source;
  return source && certificatePin(signerSha256) ? { ...source, signerSha256: signerSha256.toLowerCase() } : null;
}
