export function normalizeId(value: string): string | null {
  const id = value.trim().toLowerCase();
  if (/^section-\d+$/.test(id)) return id;
  const match = /^([meq]?\d{2}[ab]?)_?(\d+[a-z]?)$/.exec(id);
  return match ? `${match[1]}_${match[2]}` : null;
}

export function readModelId(search: string, hash: string): string | null {
  const params = new URLSearchParams(search);
  if (params.has('id')) return params.get('id')!;
  if (!hash || hash === '#') return null;
  try {
    return decodeURIComponent(hash.slice(1));
  } catch {
    return '';
  }
}
