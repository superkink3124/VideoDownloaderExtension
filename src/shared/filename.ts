const MAX_STEM_LENGTH = 120;
const DEFAULT_FALLBACK = 'video';
const ILLEGAL_FILENAME_CHARS_RE = /[<>:"/\\|?*\x00-\x1f]/g;
const WHITESPACE_CONTROL_CHARS_RE = /[\t\n\r]/g;
const REPEATED_WHITESPACE_RE = /\s+/g;
const RESERVED_WINDOWS_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function normalizeExtension(extension: string): string {
  return extension
    .replace(ILLEGAL_FILENAME_CHARS_RE, '')
    .trim()
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .toLowerCase();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cleanStem(rawValue: string, cleanExt: string): string {
  let stem = rawValue
    .replace(WHITESPACE_CONTROL_CHARS_RE, ' ')
    .replace(ILLEGAL_FILENAME_CHARS_RE, '')
    .replace(REPEATED_WHITESPACE_RE, ' ')
    .trim()
    .replace(/[. ]+$/, '');

  if (cleanExt) {
    const extSuffixRe = new RegExp(`\\.${escapeRegExp(cleanExt)}$`, 'i');
    stem = stem.replace(extSuffixRe, '').trim().replace(/[. ]+$/, '');
  }

  stem = stem.slice(0, MAX_STEM_LENGTH).trim().replace(/[. ]+$/, '');

  if (!stem) {
    return '';
  }

  if (RESERVED_WINDOWS_NAME_RE.test(stem)) {
    stem = `_${stem}`;
  }

  return stem;
}

/**
 * Sanitizes a raw title into a Windows-safe filename with the given extension.
 */
export function sanitizeFilename(
  rawTitle: string,
  extension: string,
  fallback = DEFAULT_FALLBACK,
): string {
  const cleanExt = normalizeExtension(extension);
  let stem = cleanStem(rawTitle, cleanExt);

  if (!stem) {
    stem = cleanStem(fallback, cleanExt) || DEFAULT_FALLBACK;
  }

  return cleanExt ? `${stem}.${cleanExt}` : stem;
}
