const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const isUuid = (value: string): boolean => UUID.test(value);
/** PostgreSQL reads a UUID in either case and writes it in lower case. */
export const canonicalUuid = (value: string): string => value.toLowerCase();
/** Two UUIDs match in any case; any other identifiers match only exactly. */
export const sameId = (a: string, b: string): boolean =>
  isUuid(a) && isUuid(b) ? canonicalUuid(a) === canonicalUuid(b) : a === b;
export const canonicalId = (id: string): string => (isUuid(id) ? canonicalUuid(id) : id);
