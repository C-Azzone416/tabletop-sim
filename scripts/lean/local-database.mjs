// The speed scripts create, migrate and drop things, so they only accept a
// disposable Postgres on this computer: a local host, a port that is written
// out and is not 5432, and no extra options that could change either.
export function requireLocalDatabase(address = '') {
  // URL ignores spaces and control characters that the database driver does not.
  const url = /^[\x21-\x7e]+$/.test(address) && URL.canParse(address) ? new URL(address) : null;
  const ok = url
    && ['postgres:', 'postgresql:'].includes(url.protocol)
    && ['localhost', '127.0.0.1'].includes(url.hostname)
    && url.port !== '' && url.port !== '5432'
    && url.search === '' && url.hash === '';
  // Never echo the address: it can hold a password.
  if (!ok) throw new Error('needs postgres://…@localhost:<port>/<name>, with a port other than 5432 and no options');
  return url;
}
