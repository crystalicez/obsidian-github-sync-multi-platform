import { v4PathKey } from "./paths"
import type { V4LogicalFile } from "./planner"
import type { V4LocalTargetPrecondition } from "./local-io"

/** A file that this sync writes or moves on this device. */
export interface V4LocalTarget {
  file: V4LogicalFile
  origin: "pull" | "local"
  /** The content exists only here, so the file is renamed instead of being written again. */
  rename?: boolean
}

export interface V4LocalStep {
  id: string
  kind: "stage-write" | "trash" | "rename"
  path: string
  from?: string
  precondition: V4LocalTargetPrecondition
  /** The step that puts the same file in its new place. */
  after?: string
  /** What the file at `path` holds afterwards; for a trash step, what it held. */
  file: V4LogicalFile
}

interface Node { step: V4LocalStep; hard: Set<Node>; soft: Set<Node> }

const exactly = (file: V4LogicalFile, path = file.path): V4LocalTargetPrecondition =>
  ({ path, exists: true, size: file.size, mtime: file.mtime, hash: file.hash })

/**
 * Turns the files on disk into the files after the sync, in an order in which every step finds its place
 * free. A deleted file goes to the trash before another file takes its name, and a file that moves is
 * written to its new place before the old one is given up.
 */
export function planV4LocalSteps(input: {
  onDisk: readonly V4LogicalFile[]
  targets: readonly V4LocalTarget[]
  /** Files on disk that another device deleted. */
  deleted: readonly V4LogicalFile[]
  /** Files on disk whose content already is in its new place. */
  leftovers: readonly V4LogicalFile[]
}): V4LocalStep[] {
  const leftovers = new Set(input.leftovers)
  const byId = new Map(input.onDisk.filter(file => !leftovers.has(file)).map(file => [file.fileId, file]))
  const byKey = new Map(input.onDisk.map(file => [v4PathKey(file.path), file]))
  const nodes: Node[] = []
  const add = (step: V4LocalStep): Node => {
    const node: Node = { step, hard: new Set(), soft: new Set() }
    nodes.push(node)
    return node
  }

  /** Files that leave their place, with the step that writes them elsewhere. */
  const leaving = new Map<V4LogicalFile, { id: string; moved?: Node | undefined }>()
  const renamedAway = new Set<V4LogicalFile>()
  for (const { file, rename } of input.targets) {
    const own = byId.get(file.fileId)
    if (rename && own) renamedAway.add(own)
  }
  const placed: Array<{ target: V4LocalTarget; occupant: V4LogicalFile | undefined; node: Node | undefined }> = []
  const freed: Array<{ path: string; node: Node }> = []
  for (const target of input.targets) {
    const { file } = target
    const own = byId.get(file.fileId)
    const prefix = `${target.origin}:${file.fileId}`
    const at = byKey.get(v4PathKey(file.path))
    const occupant = at && renamedAway.has(at) && at !== own ? undefined : at
    if (own && (target.rename || (own === occupant && own.path !== file.path))) {
      const moved = { ...own, path: file.path }
      const node = add({ id: `${prefix}:rename`, kind: "rename", path: file.path, from: own.path, precondition: exactly(own), file: moved })
      freed.push({ path: own.path, node })
      if (own.hash === file.hash) {
        placed.push({ target, occupant: undefined, node })
        continue
      }
      const write = add({ id: `${prefix}:write`, kind: "stage-write", path: file.path, precondition: exactly(own, file.path), file })
      write.hard.add(node)
      placed.push({ target, occupant: undefined, node: write })
      continue
    }
    const inPlace = occupant?.path === file.path
    const node = inPlace && occupant.hash === file.hash ? undefined : add({
      id: `${prefix}:write`, kind: "stage-write", path: file.path, file,
      precondition: inPlace ? exactly(occupant) : { path: file.path, exists: false },
    })
    placed.push({ target, occupant, node })
    if (own && own !== occupant) leaving.set(own, { id: `${prefix}:rename-trash`, moved: node })
  }
  for (const file of input.deleted) leaving.set(file, { id: `pull:${file.fileId}:delete` })
  for (const file of input.leftovers) leaving.set(file, { id: `leftover:${file.path}:delete` })

  const kept = new Set<V4LogicalFile>()
  const deleted = new Set(input.deleted)
  for (const { occupant, node } of placed) {
    if (!occupant || occupant.path !== node?.step.path) {
      if (!node && occupant) kept.add(occupant)
      continue
    }
    if (deleted.has(occupant)) {
      // Overwriting it would leave no copy in the trash.
      node.step.precondition = { path: node.step.path, exists: false }
      continue
    }
    const moved = leaving.get(occupant)?.moved
    if (moved && moved !== node) node.soft.add(moved)
    kept.add(occupant)
  }
  for (const [file, { id, moved }] of leaving) {
    if (kept.has(file)) continue
    const node = add({
      id, kind: "trash", path: file.path, precondition: exactly(file), file,
      ...(moved ? { after: moved.step.id } : {}),
    })
    if (moved) node.soft.add(moved)
    freed.push({ path: file.path, node })
  }

  const written = nodes.filter(node => node.step.kind !== "trash")
  const writtenByKey = new Map(written.map(node => [v4PathKey(node.step.path), node]))
  const writtenInside = new Map<string, Node[]>()
  for (const node of written) {
    const key = v4PathKey(node.step.path)
    for (let slash = key.indexOf("/"); slash > 0; slash = key.indexOf("/", slash + 1)) {
      const folder = key.slice(0, slash)
      const inside = writtenInside.get(folder)
      if (inside) inside.push(node)
      else writtenInside.set(folder, [node])
    }
  }
  for (const { path, node } of freed) {
    const key = v4PathKey(path)
    const needs = [writtenByKey.get(key), ...writtenInside.get(key) ?? []]
    for (let slash = key.indexOf("/"); slash > 0; slash = key.indexOf("/", slash + 1)) needs.push(writtenByKey.get(key.slice(0, slash)))
    for (const other of needs) if (other && other !== node && !node.hard.has(other)) other.hard.add(node)
  }
  const orderedBy = ({ step, soft }: Node): string => step.kind === "trash" && soft.size > 0 ? [...soft][0]!.step.path : step.path
  nodes.sort((left, right) => orderedBy(left).localeCompare(orderedBy(right)))
  return inOrder(nodes).map(node => node.step)
}

/** Keeps the given order where it can. Files that swap names form a cycle, which one early write opens. */
function inOrder(nodes: readonly Node[]): Node[] {
  const waiting = new Map(nodes.map(node => [node, new Set([...node.hard, ...node.soft])]))
  const followers = new Map<Node, Node[]>()
  for (const [node, needs] of waiting) {
    for (const need of needs) {
      const known = followers.get(need)
      if (known) known.push(node)
      else followers.set(need, [node])
    }
  }
  const ordered: Node[] = []
  const emit = (first: Node): void => {
    const ready = [first]
    for (let node = ready.pop(); node; node = ready.pop()) {
      if (!waiting.delete(node)) continue
      ordered.push(node)
      for (const follower of [...followers.get(node) ?? []].reverse()) {
        const needs = waiting.get(follower)
        needs?.delete(node)
        if (needs?.size === 0) ready.push(follower)
      }
    }
  }
  for (const node of nodes) if (waiting.get(node)?.size === 0) emit(node)
  while (waiting.size > 0) {
    const open = [...waiting].filter(([node, needs]) => ![...node.hard].some(need => needs.has(need))).map(([node]) => node)
    emit(open.find(node => node.step.kind !== "trash") ?? open[0] ?? waiting.keys().next().value!)
  }
  return ordered
}

/** The files on disk after these steps. */
export function applyV4LocalSteps(onDisk: readonly V4LogicalFile[], steps: readonly V4LocalStep[]): V4LogicalFile[] {
  const files = new Map(onDisk.map(file => [file.path, file]))
  for (const step of steps) {
    if (step.kind === "trash") files.delete(step.path)
    else {
      if (step.from !== undefined) files.delete(step.from)
      files.set(step.path, step.file)
    }
  }
  return [...files.values()]
}
