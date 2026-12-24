import {
  languageDisplayName,
  type Locale,
  SUPPORTED_LOCALES,
} from "../../../../src/domain/locales.ts";

/** "German (Deutsch)" for a supported locale, plain "English" when both names match. */
export function localeOptionLabel(code: Locale): string {
  const english = languageDisplayName(code, "en");
  const native = languageDisplayName(code, code);
  return native.toLowerCase() === english.toLowerCase() ? english : `${english} (${native})`;
}

export const LOCALE_OPTIONS: readonly { readonly code: Locale; readonly label: string }[] =
  SUPPORTED_LOCALES.map((code) => ({ code, label: localeOptionLabel(code) }));
