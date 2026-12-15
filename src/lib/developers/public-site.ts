/** 同一个构建会部署到生产与沙箱，公开地址必须在请求时按实例解析。 */
export function publicSiteOrigin(): string | null {
  if (process.env.DEPLOYMENT_ENV !== "production") return null;
  const value = process.env.PUBLIC_SITE_URL?.trim() || process.env.APP_BASE_URL;
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
  if (!url.hostname.includes(".") || /(?:^127[.]|^0[.]0[.]0[.]0$|[.](?:localhost|invalid|local)$)/i.test(url.hostname)) return null;
  return url.origin;
}
