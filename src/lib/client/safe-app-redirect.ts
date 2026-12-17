const DEFAULT_REDIRECT = "/app/dashboard";
const APP_ORIGIN = "https://internal.invalid";

/** Accept only a same-origin app route, preserving its search and hash. */
export function safeAppRedirect(value: string | null | undefined): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || /[\\\u0000-\u001f\u007f]/.test(value)) {
    return DEFAULT_REDIRECT;
  }

  const path = value.split(/[?#]/, 1)[0];
  if (/%2f|%5c/i.test(path)) return DEFAULT_REDIRECT;

  try {
    const url = new URL(value, APP_ORIGIN);
    if (url.origin !== APP_ORIGIN || !/^\/app(?:\/|$)/.test(url.pathname)) {
      return DEFAULT_REDIRECT;
    }
    const decodedPath = decodeURIComponent(url.pathname);
    // Reject nested encodings and path components that would change meaning after decoding.
    if (decodedPath.includes("%") || /[\\\u0000-\u001f\u007f]/.test(decodedPath)
      || decodedPath.split("/").some((part) => part === "." || part === "..")) {
      return DEFAULT_REDIRECT;
    }
    return url.pathname + url.search + url.hash;
  } catch {
    return DEFAULT_REDIRECT;
  }
}
