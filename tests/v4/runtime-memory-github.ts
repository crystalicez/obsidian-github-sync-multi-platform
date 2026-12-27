import type { GitHubCreateTreeEntry } from "../../src/lib/github-git-types";
import { computeV4GitBlobSha1 } from "../../src/lib/v4/git-blob-identity";

/** The Git data calls of GitHubClient, in memory. */
export class MemoryGitHub {
  ref: { ref: string; sha: string; type: string } | null = null;
  files = new Map<string, Uint8Array>();
  blobs = new Map<string, Uint8Array>();
  trees = new Map<string, Map<string, Uint8Array>>();
  commits = new Map<string, { treeSha: string; parents: string[]; message: string }>();
  updateAttempts = 0;
  raceArmed = false;
  raceFired = false;

  async getFileBytes(path: string, ref?: string) {
    const commit = ref ? this.commits.get(ref) : undefined;
    const value = commit ? this.trees.get(commit.treeSha)?.get(path) : this.ref ? this.files.get(path) : undefined;
    return value ? { bytes: new Uint8Array(value), sha: computeV4GitBlobSha1(value) } : null;
  }
  async getGitRefOrNull() { return this.ref; }
  async ensureGitRepositoryInitialized() { return null; }
  async getGitCommit(sha: string) {
    const value = this.commits.get(sha);
    if (!value) throw new Error(`Missing commit ${sha}`);
    return { sha, treeSha: value.treeSha, parentShas: value.parents, message: value.message };
  }
  async getTreeAt(treeSha: string) {
    const tree = this.trees.get(treeSha) ?? new Map<string, Uint8Array>();
    return {
      sha: treeSha,
      url: "",
      truncated: false,
      tree: [...tree.entries()].map(([path, bytes], index) => ({
        path,
        mode: "100644",
        type: "blob" as const,
        sha: computeV4GitBlobSha1(bytes),
        size: bytes.byteLength,
        url: "",
      })),
    };
  }
  async createGitBlob(bytes: Uint8Array) {
    const sha = `blob-${this.blobs.size + 1}`;
    this.blobs.set(sha, new Uint8Array(bytes));
    return sha;
  }
  async createGitTree(entries: GitHubCreateTreeEntry[], baseTree?: string) {
    const tree = new Map(baseTree ? this.trees.get(baseTree) : undefined);
    for (const entry of entries) {
      if (entry.sha === null) {
        // Like GitHub, which answers 422.
        if (!tree.delete(entry.path)) throw new Error(`Cannot delete a missing path: ${entry.path}`);
      }
      else tree.set(entry.path, new Uint8Array(this.blobs.get(entry.sha)!));
    }
    const sha = `tree-${this.trees.size + 1}`;
    this.trees.set(sha, tree);
    return sha;
  }
  async createGitCommit(message: string, treeSha: string, parents: string[]) {
    const sha = `commit-${this.commits.size + 1}`;
    this.commits.set(sha, { treeSha, parents, message });
    return sha;
  }
  async createGitRef(sha: string) {
    this.ref = { ref: "refs/heads/main", sha, type: "commit" };
    this.files = new Map(this.trees.get(this.commits.get(sha)!.treeSha));
  }
  async updateGitRef(sha: string, expected?: string) {
    this.updateAttempts++;
    if (expected && this.ref?.sha !== expected) throw new Error("stale ref");
    if (this.raceArmed && !this.raceFired && this.ref) {
      this.raceFired = true;
      const current = this.ref.sha;
      const currentCommit = this.commits.get(current)!;
      const externalSha = await this.createGitCommit("external-runtime-race", currentCommit.treeSha, [current]);
      await this.createGitRef(externalSha);
      throw new Error("stale ref");
    }
    await this.createGitRef(sha);
  }
}
