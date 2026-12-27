interface ThrottledContents {
  getBackgroundThrottling?(): boolean
  setBackgroundThrottling?(allowed: boolean): void
}

/**
 * Electron slows down a window that is minimised or covered: each awaited file call then takes several
 * times longer, and a sync that needs seconds can take more than a minute. This keeps the window at full
 * speed until the returned function restores the previous state.
 *
 * `electronWindow` is not part of Obsidian's documented API. Without it, as on mobile, nothing changes.
 */
export function pauseBackgroundThrottling(host: object = globalThis): () => void {
  try {
    const contents = (host as { electronWindow?: { webContents?: ThrottledContents } }).electronWindow?.webContents
    // Already off means that somebody else wants it off, so it must stay that way.
    if (!contents?.setBackgroundThrottling || contents.getBackgroundThrottling?.() !== true) return () => {}
    contents.setBackgroundThrottling(false)
    return () => { try { contents.setBackgroundThrottling!(true) } catch { /* The window is closing. */ } }
  } catch {
    return () => {}
  }
}
