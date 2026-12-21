const PUBLIC_KEY = /^pk_[A-Za-z0-9_-]{8,64}$/;

/** Whether `value` can be a tenant public key, so a lookup is worth a database read. */
export function isPublicKeySyntax(value: string): boolean {
  return PUBLIC_KEY.test(value);
}

/** Whether `token` has the shape `rotate` mints: a prefix, then 24 random bytes in base64url. */
export function isFeedTokenSyntax(token: string, ...prefixes: readonly string[]): boolean {
  const prefix = prefixes.find((candidate) => token.startsWith(candidate));
  return (
    prefix !== undefined &&
    token.length === prefix.length + 32 &&
    FEED_RANDOM.test(token.slice(prefix.length))
  );
}

const FEED_RANDOM = /^[\w-]+$/;
