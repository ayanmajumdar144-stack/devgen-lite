/**
 * Input Sanitizer for Android ADB shell text injection.
 * Prevents shell crashes, command injection, and Android InputShellCommand NullPointerExceptions.
 */

interface SanitizedInputResult {
  lines: string[];
  normalizedText: string;
  requiresClipboardPaste: boolean;
}

/**
 * Sanitizes a single line of text for safe injection via `adb shell input text '<escaped>'`.
 * Android input text treats `%s` as space. Wrapped inside POSIX single quotes `'...'`,
 * the only character requiring shell escaping is the single quote itself (`'\''`).
 * Other special characters (&, ", (, ), <, >, ;, $, etc.) are preserved verbatim by sh.
 */
export function escapeLineForAdb(line: string): string {
  return line
    .replace(/ /g, '%s')
    .replace(/'/g, "'\\''");
}

/**
 * Detects whether text contains characters outside basic ASCII (> 127) that cannot be safely
 * typed via stock `adb shell input text` and require clipboard injection.
 */
function hasNonAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 127) {
      return true;
    }
  }
  return false;
}

/**
 * Sanitizes and splits full input string into executable ADB commands.
 * Non-ASCII scripts (e.g. Indic, Bengali, CJK, Emoji) outside standard ASCII (0-127)
 * are routed to clipboard injection so that no characters are stripped or corrupted.
 * Pure ASCII strings (including special punctuation, '%', and tabs) stay on the direct typed path.
 */
export function prepareAdbTextInput(rawText: string): SanitizedInputResult {
  const needsClipboard = hasNonAscii(rawText);

  return {
    lines: rawText.split(/\r?\n/),
    normalizedText: rawText,
    requiresClipboardPaste: needsClipboard,
  };
}
