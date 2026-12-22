// Which hosts a run may reach: the package registries, and never a place the finished change can be read.
export const REGISTRY_HOSTS = ['registry.npmjs.org', 'registry.yarnpkg.com', 'pypi.org', 'files.pythonhosted.org'];

const CODE_HOSTS = ['github.com', 'gitlab.com', 'bitbucket.org', 'codeberg.org', 'sourceforge.net', 'sr.ht', 'githubusercontent.com',
  // places that serve files straight out of repositories
  'github.io', 'gitlab.io', 'cdn.jsdelivr.net', 'raw.githack.com', 'web.archive.org'];

/** Lower case, with a trailing dot taken off. */
export function normalizeHost(host) {
  return String(host).trim().toLowerCase().replace(/\.+$/, '');
}

/** True for a code hosting site and any subdomain of one. */
export function isCodeHost(host) {
  const h = normalizeHost(host);
  return CODE_HOSTS.some((c) => h === c || h.endsWith(`.${c}`));
}

/** True for a plain host name: no scheme, path, port or wildcard. */
export function isPlainHostName(value) {
  return typeof value === 'string' && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i.test(value);
}
