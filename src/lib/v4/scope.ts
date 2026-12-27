import { compileV4IgnorePathRegex, isV4IgnoredPath } from "./ignore";
import { normalizeV4VaultPath } from "./paths";

export interface V4ScopeSettings {
  configDir: string;
  pluginId: string;
  ignorePathRegex: string;
  /** These three have no effect: Obsidian does not list hidden files, so a missing one would look deleted. */
  syncObsidianConfig: boolean;
  syncBookmarks: boolean;
  syncPlugins: boolean;
}

/**
 * Spellings that some file system treats as the same name: another case, another Unicode form, or characters
 * that macOS ignores. Only for comparing with protected names, so being too broad here does no harm.
 */
function foldProtectedName(path: string): string {
  return path.replace(/\p{Default_Ignorable_Code_Point}/gu, "").normalize("NFC").toUpperCase().toLowerCase();
}

export function isPathInV4SyncScope(path: string, settings: V4ScopeSettings): boolean {
  return createV4ScopePredicate(settings)(path);
}

/** Files of the user's notes that no ignore rule excludes, whether or not their names can be synced. */
export function createV4WantedPredicate(settings: V4ScopeSettings): (path: string) => boolean {
  const rules = compileV4IgnorePathRegex(settings.ignorePathRegex);
  const configDir = foldProtectedName(normalizeV4VaultPath(settings.configDir));
  return (path: string) => {
    const folded = foldProtectedName(path);
    // Hidden files hold Obsidian's settings and plugin code, Git data and this plugin's own files.
    if (folded.split("/").some(segment => segment.startsWith("."))) return false;
    if (folded === configDir || folded.startsWith(`${configDir}/`)) return false;
    return !isV4IgnoredPath(path, rules);
  };
}

export function createV4ScopePredicate(settings: V4ScopeSettings): (path: string) => boolean {
  const wanted = createV4WantedPredicate(settings);
  return (path: string) => {
    let normalized: string;
    try { normalized = normalizeV4VaultPath(path); } catch { return false; }
    return wanted(normalized);
  };
}
