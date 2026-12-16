/** The trusted service behind "Authorization: Bearer <key>", or null.
 * SERVICE_KEYS in the environment is "portal:<key>,other:<key>". */
export function serviceOf(authorization: string | null) {
  const key = authorization?.replace(/^Bearer\s+/i, "")
  if (!key) return null
  for (const pair of (process.env.SERVICE_KEYS ?? "").split(",")) {
    const [name, secret] = pair.trim().split(":")
    if (name && secret && secret === key) return name
  }
  return null
}
