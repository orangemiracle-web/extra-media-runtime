// The map is served by the Runtime origin's deployment configuration. A TS server
// can select a configured resource, but cannot supply a URL to fetch or display.
export function approvedServerImages(value: unknown): ReadonlyMap<string, string> {
  const images = new Map<string, string>();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return images;
  for (const [source, display] of Object.entries(value)) {
    if (isHttpsUrl(source) && isHttpsUrl(display)) images.set(source, display);
  }
  return images;
}

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && url.href === value;
  } catch { return false; }
}

export function serverImagesFor(banner: string | null | undefined, approved: ReadonlyMap<string, string>) {
  return {
    bannerUrl: banner ? approved.get(banner) ?? null : null,
    // Gateway 0.3.3 sends a TS file icon, but has no Host Button GFX field.
    hostButtonIconUrl: null,
  };
}
