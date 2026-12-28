/** A time in the user's own zone and notation; undefined for a missing or unreadable one. */
export function formatLocalTime(value: number | string | undefined): string | undefined {
  if (!value) return undefined
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
}

/** What users call the place their vault is synced with. */
export const remoteName = (settings: { storageProvider: "github" | "s3" }): string => settings.storageProvider === "s3" ? "storage" : "GitHub"
