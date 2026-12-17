/** CSV quoting plus spreadsheet formula neutralization for untrusted text cells. */
export function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  const formulaLikeText = typeof value === "string" && /^[\u0000-\u0020]*[=+@-]/.test(text);
  const safe = formulaLikeText ? "'" + text : text;
  return /[",\r\n]/.test(safe) ? '"' + safe.replace(/"/g, '""') + '"' : safe;
}
