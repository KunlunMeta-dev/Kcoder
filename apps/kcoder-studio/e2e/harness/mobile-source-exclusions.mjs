/** Classify source entries that cannot enter an owned Mobile snapshot. */
export function excludedMobileSourceCategory(name, isDirectory) {
  if (isDirectory && ['node_modules', '.expo', '.git', 'dist', 'target'].includes(name)) return 'generated-or-dependency-directory';
  if (name === '.env' || /^\.env\.(?!example(?:\.|$))/i.test(name)) return 'environment-file';
  if (['.npmrc', 'credentials.json', 'account_credentials.json'].includes(name)
      || /(?:^|[._-])(?:secret|secrets|credential|credentials)(?:[._-]|$)/i.test(name)) return 'credential-file';
  if (/\.(?:pem|key|p12|pfx|keystore)$/i.test(name)) return 'cryptographic-key-material';
  return null;
}
