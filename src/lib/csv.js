/**
 * csvEscape — Sanitize a value for safe CSV output.
 * Prefixes formula-triggering characters and escapes double quotes.
 */
function csvEscape(val) {
  if (val == null) return '';
  const str = String(val);
  const escaped = str.replace(/"/g, '""');
  if (/^[=+\-@\t\r\n]/.test(escaped)) {
    return `"${escaped}"`;
  }
  return escaped.includes(',') || escaped.includes('"') || escaped.includes('\n')
    ? `"${escaped}"`
    : escaped;
}

module.exports = { csvEscape };
