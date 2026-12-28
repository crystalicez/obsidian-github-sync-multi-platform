import { TFile, TFolder, Vault, type FileManager, type TAbstractFile } from "obsidian";
import { V4FileUnavailableError } from "./v4/local-io";
import { v4PathKey } from "./v4/paths";

const TRANSIENT_VAULT_READ_ERROR_CODES = new Set(["EBUSY", "EPERM", "EAGAIN", "EMFILE"]);
const VAULT_READ_RETRY_DELAYS_MS = [25, 50, 100, 200, 400, 800];

function isTransientVaultReadError(error: unknown): boolean {
  const maybe = error as { code?: string; message?: string };
  return TRANSIENT_VAULT_READ_ERROR_CODES.has(maybe?.code ?? "") || /\b(EBUSY|EPERM|EAGAIN|EMFILE)\b/u.test(maybe?.message ?? "");
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => globalThis.setTimeout(resolve, ms));
}

async function retryTransientVaultRead<T>(read: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= VAULT_READ_RETRY_DELAYS_MS.length; attempt++) {
    try {
      return await read();
    } catch (error) {
      lastError = error;
      if (!isTransientVaultReadError(error) || attempt === VAULT_READ_RETRY_DELAYS_MS.length) throw error;
      const retryDelay = VAULT_READ_RETRY_DELAYS_MS[attempt];
      if (retryDelay === undefined) throw new RangeError("Vault read retry delay missing.");
      await sleep(retryDelay);
    }
  }
  throw lastError;
}

export async function readVaultFileBytes(vault: Vault, file: TFile): Promise<Uint8Array> {
  return new Uint8Array(await retryTransientVaultRead(() => vault.readBinary(file)));
}

function siblingWithSameName(vault: Vault, path: string): TAbstractFile | undefined {
  const parentPath = path.split("/").slice(0, -1).join("/");
  const parent = parentPath ? vault.getAbstractFileByPath(parentPath) : vault.getRoot?.();
  return parent instanceof TFolder ? parent.children?.find(child => v4PathKey(child.path) === v4PathKey(path)) : undefined;
}

const isEmptyFolder = (folder: TFolder): boolean =>
  folder.children.every(child => child instanceof TFolder && isEmptyFolder(child));

/** Lets a file take the name of a folder whose files are all gone. */
async function removeEmptyVaultFolder(vault: Vault, path: string): Promise<void> {
  const folder = vault.getAbstractFileByPath(path);
  if (!(folder instanceof TFolder)) return;
  if (!isEmptyFolder(folder)) throw new V4FileUnavailableError(path, "a folder with the same name still contains files");
  await vault.delete(folder, true);
}

async function ensureVaultFolder(vault: Vault, folderPath: string): Promise<void> {
  if (!folderPath) return;
  let current = "";
  for (const part of folderPath.split("/")) {
    current = current ? `${current}/${part}` : part;
    let existing = vault.getAbstractFileByPath(current);
    if (!existing) {
      // Most devices treat `notes` and `Notes` as one folder, so the existing one gets the new spelling.
      const other = siblingWithSameName(vault, current);
      if (other instanceof TFolder) {
        await vault.rename(other, current);
        existing = other;
      }
    }
    if (existing instanceof TFile) throw new Error(`Cannot create folder ${current}; a file exists at that path.`);
    if (!existing) await vault.createFolder(current);
  }
}

/** Returns the time of the written file, unless another program changed it at once. */
export async function writeVaultFileBytes(vault: Vault, path: string, bytes: Uint8Array): Promise<{ mtime: number } | undefined> {
  await ensureVaultFolder(vault, path.split("/").slice(0, -1).join("/"));
  await removeEmptyVaultFolder(vault, path);
  const existing = vault.getAbstractFileByPath(path);
  const buffer = ((bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength)
    ? bytes.buffer
    : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)) as ArrayBuffer;
  if (existing instanceof TFile) await vault.modifyBinary(existing, buffer);
  else await vault.createBinary(path, buffer);
  const written = vault.getAbstractFileByPath(path);
  if (!(written instanceof TFile) || !written.stat) return undefined;
  // The time is taken before the content is read, so a later edit always has another one.
  const { mtime } = written.stat;
  const stored = await readVaultFileBytes(vault, written).catch(() => undefined);
  return stored?.byteLength === bytes.byteLength && stored.every((byte, index) => byte === bytes[index]) ? { mtime } : undefined;
}

export async function trashVaultFileIfExists(vault: Vault, fileManager: FileManager, path: string): Promise<void> {
  const existing = vault.getAbstractFileByPath(path);
  if (existing instanceof TFile) await fileManager.trashFile(existing);
}

/** Also changes only the case or Unicode form of a name. */
export async function renameVaultFile(vault: Vault, from: string, to: string): Promise<void> {
  const file = vault.getAbstractFileByPath(from);
  // An interrupted run already renamed it.
  if (!file && vault.getAbstractFileByPath(to) instanceof TFile) return;
  if (!(file instanceof TFile)) throw new Error(`Missing local file: ${from}`);
  await ensureVaultFolder(vault, to.split("/").slice(0, -1).join("/"));
  await removeEmptyVaultFolder(vault, to);
  // Renaming the folder can have been enough.
  if (file.path !== to) await vault.rename(file, to);
}
