const VERSION_RE = /^(?:\d+\.\d+(?:\.\d+)?(?:-(?:(?:pre|rc)\d+|snapshot-\d+))?|\d{2}w\d{2}[a-z])$/i

export function isMinecraftVersion(value) {
  return VERSION_RE.test(String(value ?? '').trim())
}
