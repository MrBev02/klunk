/**
 * Reading and writing the teacher's content folder.
 *
 * Klunk never uploads anything. The teacher points at a folder once, the app
 * reads and writes in place, and the browser remembers the grant so the next
 * visit reopens it without a second trip through the file dialog.
 *
 * Files are classified by their `type` field rather than by which directory
 * they sit in. Teachers reorganise folders; a file that says what it is
 * survives that, and a convention like "banks live in bank/" does not.
 */

import {
  emptyManifest,
  MANIFEST_PATH,
  note as noteInManifest,
  prune,
  readManifest,
  type DocumentNote,
} from './manifest'
import { emptyLedger, LEDGER_PATH, readLedger, recordRelease } from './ledger'
import { everyStimulus, placeStimulus, stimulusList } from '../shared/types'
import type {
  LedgerExam,
  LedgerQuestion,
  ReleaseLedger,
  Bank,
  Loaded,
  Manifest,
  Paper,
  Profile,
  Question,
  QuestionRef,
  School,
  Settings,
  Syllabus,
} from '../shared/types'
// validate.ts has no runtime imports of its own, so this cannot close a cycle
// back through paper.ts.
import { suggestQuestionId } from '../shared/validate'

const DB_NAME = 'klunk'
const DB_STORE = 'handles'
/** The one handle Klunk remembered before it could hold more than one. */
const LEGACY_KEY = 'contentFolder'
const FOLDERS_KEY = 'contentFolders'
/** What each remembered folder's settings call it, as of the last time it was read. */
const NAMES_KEY = 'folderNames'

/** The one place a folder's settings can be: its root (#137). */
export const SETTINGS_PATH = 'settings.json'

/**
 * How many folders are worth remembering.
 *
 * A teacher is across two or three subjects, not thirty. The cap exists so a
 * teacher who tries a folder once does not carry it forever, not because there
 * is any cost to the eighth.
 */
const MAX_REMEMBERED = 8

/** Directories never worth walking into. */
const SKIP_DIRS = new Set(['node_modules', '.git', '.vscode', '.idea', 'dist', 'dist-single'])

export interface Problem {
  path: string
  message: string
}

export interface ContentIndex {
  profiles: Loaded<Profile>[]
  syllabuses: Loaded<Syllabus>[]
  banks: Loaded<Bank>[]
  papers: Loaded<Paper>[]
  /**
   * The folder's cover branding, normally exactly one.
   *
   * An array rather than a single value so that two of them can be reported
   * rather than silently resolved. A folder holding two would otherwise print
   * one school's logo on another's papers depending on which the walk reached
   * first, and nothing on screen would say why.
   */
  schools: Loaded<School>[]
  /**
   * The folder's own settings, or null when it has none or they are unusable.
   *
   * One value rather than a list like `schools`, because it is found by path:
   * there can only be one at the root, and a copy anywhere else is not this
   * folder's (#137).
   */
  settings: Settings | null
  /** Files that looked like ours but could not be used, kept to be shown rather than swallowed. */
  problems: Problem[]
  /** Total .json files inspected, so "found nothing" can be distinguished from "found nothing of ours". */
  scanned: number
  /**
   * Every PDF in the folder, by path, unread.
   *
   * Past papers and marking guides live alongside the banks they will fill, so
   * the extractor offers what is already there. Only the paths: a folder may
   * hold a lot of PDFs and reading them all on every scan would be slow and
   * pointless.
   */
  pdfs: string[]
  /**
   * Every Word document in the folder, by path, unread.
   *
   * A teacher downloads the syllabus into the same folder as everything else,
   * so the syllabus reader offers what is already there rather than sending
   * them to a file dialog for a file they have already got. Same reasoning as
   * `pdfs`, and the same cost: paths only.
   */
  docx: string[]
  /**
   * Every spreadsheet in the folder, by path, unread.
   *
   * The IB publishes no Word export of its guide, so the document an IB teacher
   * can actually hold is the old-vs-new syllabus map (#4), which is an `.xlsx`.
   * Same reasoning and same cost as `docx`: paths only.
   */
  workbooks: string[]
  /**
   * What each document in the folder turned out to be, as far as Klunk knows.
   *
   * Always present, empty when the folder holds no manifest or an unreadable
   * one, so nothing has to ask whether there is one. It is a cache (#74): it
   * orders the lists of documents and adds a line under a chosen file, and no
   * reader consults it before refusing.
   */
  manifest: Manifest
  /**
   * What has been released to students, and when each exam was sat (#150).
   * Empty when the folder has released nothing. `ledgerUnreadable` is set when
   * the file is there and will not parse, which blocks a release rather than
   * overwriting a record nothing else holds.
   */
  ledger: ReleaseLedger
  ledgerUnreadable?: boolean
  /**
   * Stimulus images, keyed by folder-relative path, as object URLs.
   *
   * Loaded eagerly for the images questions actually reference, rather than
   * every image in the folder: a faculty folder may hold a lot of unrelated
   * pictures, and the ones nothing points at are nobody's business.
   */
  images: Map<string, string>
}

export function emptyIndex(): ContentIndex {
  return {
    profiles: [],
    syllabuses: [],
    banks: [],
    papers: [],
    schools: [],
    settings: null,
    problems: [],
    scanned: 0,
    pdfs: [],
    docx: [],
    workbooks: [],
    manifest: emptyManifest(),
    ledger: emptyLedger(),
    images: new Map(),
  }
}

/** Every document in the folder Klunk has a reader for, which is what a manifest is about. */
export function documentPaths(index: ContentIndex): string[] {
  return [...index.pdfs, ...index.docx, ...index.workbooks]
}

/**
 * Resolve a stimulus path against the bank file that referenced it.
 *
 * Stimulus paths are relative to their bank, so a bank at `bank/design.json`
 * referencing `stimulus/handle.png` means `bank/stimulus/handle.png`. Keeping
 * them relative means a teacher can move or copy a bank folder and its images
 * travel with it.
 */
export function joinPath(baseFile: string, rel: string): string {
  if (rel.startsWith('/')) return rel.replace(/^\/+/, '')
  const parts = baseFile.split('/').slice(0, -1)
  for (const seg of rel.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  return parts.join('/')
}

/**
 * Release an index's image object URLs.
 *
 * The rule is that a `ContentIndex` owns the object URLs in its `images` map, so
 * whoever discards an index must release it. `scanFolder` does that for the
 * index it replaces; a caller that throws an index away without scanning a
 * replacement calls this itself. Object URLs live until the page unloads, and a
 * rescan happens on every reload and every paper save, so nothing else reclaims
 * them.
 */
export function releaseImages(index: ContentIndex): void {
  for (const url of index.images.values()) URL.revokeObjectURL(url)
  index.images.clear()
}

async function fileAt(dir: FileSystemDirectoryHandle, path: string): Promise<File | null> {
  const parts = path.split('/').filter(Boolean)
  const name = parts.pop()
  if (!name) return null

  let here: FileSystemDirectoryHandle = dir
  for (const part of parts) {
    const next = await here.getDirectoryHandle(part).catch(() => null)
    if (!next) return null
    here = next
  }
  const handle = await here.getFileHandle(name).catch(() => null)
  return handle ? await handle.getFile() : null
}

/**
 * Load every image a question points at.
 *
 * A missing image is left out of the map rather than treated as an error, so
 * the renderer can print a placeholder naming the file. That is deliberate: a
 * missing picture should be obvious on the proof rather than discovered in the
 * exam room.
 */
async function loadImages(dir: FileSystemDirectoryHandle, index: ContentIndex): Promise<void> {
  // Keyed by path so one picture used by two questions is read once, and holding
  // what referenced it so a missing one can be reported in those terms. A cover
  // that prints a grey box saying "logo.png" is a different thing to fix from a
  // question whose stimulus has gone.
  const wanted = new Map<string, string>()
  const want = (path: string, what: string) => {
    if (!wanted.has(path)) wanted.set(path, what)
  }

  for (const bank of index.banks) {
    for (const question of bank.data.questions) {
      // A part's pictures as well as the question's, which is what
      // `everyStimulus` exists to say once rather than in each place that walks
      // them.
      for (const s of everyStimulus(question)) {
        if (s.kind === 'image' && s.file) {
          want(joinPath(bank.path, s.file), 'image referenced by a question is missing')
        }
      }
    }
  }

  // The cover logo, on the same terms as a stimulus image: read through the
  // folder handle at print time rather than bundled, which is what lets it work
  // in the single-file build on a shared drive without touching the CSP.
  for (const school of index.schools) {
    const logo = school.data.logoFile?.trim()
    if (logo) want(joinPath(school.path, logo), 'logo named by school.json is missing')
  }
  for (const paper of index.papers) {
    const logo = paper.data.school?.logoFile?.trim()
    if (logo) want(joinPath(paper.path, logo), 'logo named by a paper is missing')
  }

  for (const [path, message] of wanted) {
    const file = await fileAt(dir, path).catch(() => null)
    if (file) index.images.set(path, URL.createObjectURL(file))
    else index.problems.push({ path, message })
  }
}

/* ------------------------------------------------------------ handle storage */

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => req.result.createObjectStore(DB_STORE)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function idbPut(key: string, value: unknown): Promise<void> {
  const db = await openDb()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readwrite')
    tx.objectStore(DB_STORE).put(value, key)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
  db.close()
}

async function idbGet<T>(key: string): Promise<T | undefined> {
  const db = await openDb()
  const value = await new Promise<T | undefined>((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readonly')
    const req = tx.objectStore(DB_STORE).get(key)
    req.onsuccess = () => resolve(req.result as T | undefined)
    req.onerror = () => reject(req.error)
  })
  db.close()
  return value
}

async function idbDelete(key: string): Promise<void> {
  const db = await openDb()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readwrite')
    tx.objectStore(DB_STORE).delete(key)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
  db.close()
}

/* ------------------------------------------------------------------- picking */

/**
 * Remembering more than one folder, because a subject is a folder.
 *
 * Content is laid out one folder per syllabus model: the permission grant is
 * the unit, and a faculty-wide folder would hand every teacher write access to
 * every other subject's banks and rescan all of them on every save. Plenty of
 * teachers are across two or three subjects though, so the layout only works if
 * moving between them is trivial. It is a click: a remembered folder already
 * holds its grant, so switching never opens the file picker. Only adding one
 * does.
 */

/** How long to wait for the browser to answer anything about a remembered folder. */
export const PERMISSION_WAIT_MS = 2000

/**
 * A browser call on a stored handle, given up on after a short wait.
 *
 * A handle read back from IndexedDB can go bad so that the browser answers
 * nothing about it at all: not `queryPermission`, not `requestPermission`, not
 * `isSameEntry` (#271, #275). It was seen in one Chrome profile for every
 * remembered folder at once, about a week after they had last worked, and
 * deleting the site's data was the only cure. Every call on a stored handle
 * goes through this, because a single one left unbounded hangs whatever is
 * waiting on it, which was startup, then a click on a remembered folder, then
 * adding a folder, in that order.
 */
async function answered<T>(call: () => Promise<T>, fallback: T, waitMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const silence = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), waitMs)
  })
  try {
    return await Promise.race([
      Promise.resolve()
        .then(call)
        .catch(() => fallback),
      silence,
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Identity is `isSameEntry`, never the name: two subjects' folders can share one.
 *
 * A handle that does not answer is not the same as anything, so adding a folder
 * alongside a bad one keeps both rather than waiting on the bad one for good.
 */
export async function isSame(
  a: FileSystemDirectoryHandle,
  b: FileSystemDirectoryHandle,
  waitMs = PERMISSION_WAIT_MS,
): Promise<boolean> {
  return answered(() => a.isSameEntry(b), false, waitMs)
}

/** Each of `list` compared with `handle` at once, so N bad handles cost one wait. */
async function sameAs(
  list: FileSystemDirectoryHandle[],
  handle: FileSystemDirectoryHandle,
): Promise<boolean[]> {
  return Promise.all(list.map((other) => isSame(other, handle)))
}

/**
 * Fold a folder into the remembered list, most recently used first.
 *
 * Kept separate from the storage so the ordering and the deduplication can be
 * tested without an IndexedDB. The freshly picked handle replaces the stored
 * one rather than the other way round, because it is the one that was just
 * granted.
 */
export async function mergeFolder(
  existing: FileSystemDirectoryHandle[],
  handle: FileSystemDirectoryHandle,
  limit = MAX_REMEMBERED,
): Promise<FileSystemDirectoryHandle[]> {
  const same = await sameAs(existing, handle)
  const rest = existing.filter((_, i) => !same[i])
  return [handle, ...rest].slice(0, limit)
}

function isDirectoryHandle(value: unknown): value is FileSystemDirectoryHandle {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as FileSystemDirectoryHandle).kind === 'directory'
  )
}

/** The remembered handles, newest first, whether or not they still have permission. */
async function storedFolders(): Promise<FileSystemDirectoryHandle[]> {
  const stored = await idbGet<unknown[]>(FOLDERS_KEY).catch(() => undefined)
  if (Array.isArray(stored)) return stored.filter(isDirectoryHandle)

  // Before Klunk could hold more than one folder there was a single key. That
  // grant is live and working, so it is migrated rather than dropped: a teacher
  // reopening after an update must not be sent back through the file dialog.
  const legacy = await idbGet<unknown>(LEGACY_KEY).catch(() => undefined)
  return isDirectoryHandle(legacy) ? [legacy] : []
}

export interface RememberedFolder {
  handle: FileSystemDirectoryHandle
  /**
   * What to call it: the name its settings gave when it was last opened, else
   * the directory's. Remembered rather than read, because a folder whose grant
   * has lapsed cannot be read, and that is exactly when a teacher is choosing
   * between them by name (#137).
   */
  label: string
  /** 'granted' means it opens with no further ceremony. Anything else costs a click. */
  permission: PermissionState
  /**
   * The browser gave no answer about this folder at all (#275). Such a handle
   * has gone bad: asking for permission on it hangs as well, so it is offered
   * for forgetting rather than opening, and chosen again from the dialog.
   */
  silent: boolean
}

/**
 * Whether a handle can be used without asking, given up on after a short wait.
 *
 * `queryPermission` normally answers at once, but in a Chrome profile under a
 * school's management it was seen never to answer at all, for every
 * remembered folder (#271). Startup waits on this, so with no limit Klunk sat
 * on "Looking for the folder you used last time…" for good. Not answering is
 * treated as 'prompt': the folder is still offered, and the click that opens
 * it is the gesture that can ask properly.
 */
export async function permissionOf(
  handle: FileSystemHandle,
  waitMs = PERMISSION_WAIT_MS,
): Promise<PermissionState> {
  return (await probe(handle, waitMs)) ?? 'prompt'
}

/** `queryPermission`, or null when the browser gave no answer in time (#275). */
export async function probe(
  handle: FileSystemHandle,
  waitMs = PERMISSION_WAIT_MS,
): Promise<PermissionState | null> {
  return answered<PermissionState | null>(
    () => handle.queryPermission({ mode: 'readwrite' }).catch((): PermissionState => 'prompt'),
    null,
    waitMs,
  )
}

/** Every remembered folder, newest first, each with whether it can be opened silently. */
export async function listFolders(): Promise<RememberedFolder[]> {
  const handles = await storedFolders()
  const names = await storedNames()
  // All at once, so eight folders that never answer cost one wait, not eight.
  const answers = await Promise.all(handles.map((h) => probe(h)))
  return Promise.all(
    handles.map(async (handle, i) => {
      const answer = answers[i] ?? null
      // A silent handle is not compared with the names: every comparison would
      // be another wait, and it is going to be forgotten rather than opened.
      let label = handle.name
      if (answer !== null) {
        const same = await Promise.all(names.map((named) => isSame(named.handle, handle)))
        const at = same.indexOf(true)
        if (at >= 0) label = names[at]!.name
      }
      return { handle, permission: answer ?? 'prompt', label, silent: answer === null }
    }),
  )
}

interface NamedFolder {
  handle: FileSystemDirectoryHandle
  name: string
}

async function storedNames(): Promise<NamedFolder[]> {
  const stored = await idbGet<unknown[]>(NAMES_KEY).catch(() => undefined)
  if (!Array.isArray(stored)) return []
  return stored.filter(
    (v): v is NamedFolder =>
      typeof v === 'object' &&
      v !== null &&
      isDirectoryHandle((v as NamedFolder).handle) &&
      typeof (v as NamedFolder).name === 'string',
  )
}

/**
 * Note what a folder's settings call it, or that they call it nothing.
 *
 * Called after every scan, so a name changed by a colleague on a shared folder
 * is picked up the next time this teacher opens it, and a name removed stops
 * being shown. Kept to the folders still remembered, so forgetting one forgets
 * its name too.
 */
export async function rememberName(
  handle: FileSystemDirectoryHandle,
  name: string | undefined,
): Promise<void> {
  const remembered = await storedFolders()
  const named = await storedNames()
  const keep = await Promise.all(
    named.map(async (n) => {
      if (await isSame(n.handle, handle)) return false
      return (await sameAs(remembered, n.handle)).includes(true)
    }),
  )
  const kept = named.filter((_, i) => keep[i])
  if (name) kept.push({ handle, name })
  await idbPut(NAMES_KEY, kept)
}

async function saveFolders(list: FileSystemDirectoryHandle[]): Promise<void> {
  await idbPut(FOLDERS_KEY, list)
  // Once the list exists the old single key is never read again, so dropping it
  // is only tidying. It is worth doing: "forget this folder" should not leave a
  // handle to it sitting in the database.
  await idbDelete(LEGACY_KEY).catch(() => undefined)
}

export async function rememberFolder(handle: FileSystemDirectoryHandle): Promise<void> {
  await saveFolders(await mergeFolder(await storedFolders(), handle))
}

/** Add a folder. Opens the file picker, so it must be called from a click. */
export async function pickFolder(): Promise<FileSystemDirectoryHandle | null> {
  if (typeof window.showDirectoryPicker !== 'function') return null
  try {
    const handle = await window.showDirectoryPicker({ id: 'klunk-content', mode: 'readwrite' })
    await rememberFolder(handle)
    return handle
  } catch (err) {
    // AbortError just means the teacher closed the dialog, which is not a fault.
    if (err instanceof DOMException && err.name === 'AbortError') return null
    throw err
  }
}

/**
 * Reopen the folder last used, if the browser still has the grant.
 *
 * Returns null when nothing is remembered, or when every grant has lapsed and
 * would need a fresh gesture. Permission cannot be requested here: browsers
 * require a gesture, and this runs at startup. The lapsed ones are not lost —
 * `listFolders` still reports them, so the welcome screen can offer them as a
 * click rather than sending the teacher back through the file dialog.
 */
export async function restoreFolder(): Promise<FileSystemDirectoryHandle | null> {
  for (const { handle, permission } of await listFolders()) {
    if (permission === 'granted') return handle
  }
  return null
}

/**
 * Make a remembered folder usable now.
 *
 * Must be called from a click: a lapsed grant needs a gesture to renew, and
 * that gesture has to be the same click that chose the folder, or switching
 * subjects costs two.
 */
export async function openFolder(handle: FileSystemDirectoryHandle): Promise<boolean> {
  const answer = await probe(handle)
  if (answer === 'granted') return true
  // A handle that cannot say whether it is granted will not answer a request
  // either, and a request has no limit, because a real one may be waiting on
  // the teacher. So it is refused here rather than asked (#275).
  if (answer === null) throw new FolderSilentError(handle.name)
  return (await handle.requestPermission({ mode: 'readwrite' })) === 'granted'
}

/**
 * Whether a failure means the folder is no longer there.
 *
 * A handle outlives what it points at. A folder renamed, moved to another drive
 * or deleted between sessions leaves a handle that is still remembered, still
 * reports its permission, and then throws on the first read. That is an ordinary
 * end to a folder's life — a shared OneDrive folder reorganised over a holiday
 * does it — so it is worth telling apart from a genuine failure, which is all
 * "Something went wrong" could say.
 *
 * By name rather than `instanceof DOMException`, because the throw comes from
 * the browser's file system and the type is not worth depending on.
 */
/** The browser gave no answer at all about a remembered folder (#275). */
export class FolderSilentError extends Error {
  override name = 'FolderSilentError'
  constructor(folder: string) {
    super(`The browser gave no answer about “${folder}”.`)
  }
}

export function folderIsSilent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { name?: unknown }).name === 'FolderSilentError'
  )
}

export function folderIsMissing(err: unknown): boolean {
  return (
    typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'NotFoundError'
  )
}

/** A folder failure, said in a way a teacher can act on. */
export interface FolderProblem {
  /** What happened, then what to do about it. */
  message: string
  /**
   * The browser's own words, carried only where Klunk did not recognise the
   * failure. Shown as something to quote in a fault report rather than as the
   * answer, because on its own it is not one.
   */
  detail?: string
}

/**
 * What went wrong with a folder, for the panel that has to say so.
 *
 * The failures below are the ones a teacher reaches by clicking, and each has a
 * different way out, so each gets its own sentence naming the button that takes
 * it. Everything else gets a plain sentence and keeps the browser's text
 * separately: the help page points at a public issue tracker (#40), and a report
 * saying only "it would not open" cannot be acted on.
 *
 * Without this the panel printed whatever the browser threw, which reads
 * "Failed to execute 'requestPermission' on 'FileSystemHandle': User activation
 * is required to request permissions." (#41)
 */
export function folderProblem(err: unknown, name?: string): FolderProblem {
  const which = name ? `“${name}”` : 'that folder'
  const kind =
    typeof err === 'object' && err !== null ? (err as { name?: unknown }).name : undefined

  if (kind === 'FolderSilentError') {
    return {
      message:
        `Your browser has stopped answering about ${which}, so Klunk cannot open it. Click ` +
        `Forget folders that do not answer, then Choose a folder and pick it again. Nothing ` +
        `in the folder is changed.`,
    }
  }
  if (kind === 'NotFoundError') {
    return { message: `${which} is no longer on this computer, so there is nothing to read.` }
  }
  if (kind === 'NotAllowedError' || kind === 'SecurityError') {
    return {
      message:
        `Your browser did not give Klunk access to ${which}. Click Choose a folder, pick it ` +
        `again, and confirm access when the browser asks.`,
    }
  }

  const detail = err instanceof Error ? err.message : String(err)
  return {
    message:
      `Klunk could not open ${which}. Click Choose a folder and pick it again. If that does ` +
      `not work, check the folder is on a drive this computer can reach.`,
    ...(detail ? { detail } : {}),
  }
}

/** Stop remembering one folder. The folder itself is untouched. */
export async function forgetFolder(handle: FileSystemDirectoryHandle): Promise<void> {
  const stored = await storedFolders()
  const same = await sameAs(stored, handle)
  await saveFolders(stored.filter((_, i) => !same[i]))
  const named = await storedNames()
  const sameName = await Promise.all(named.map((n) => isSame(n.handle, handle)))
  await idbPut(
    NAMES_KEY,
    named.filter((_, i) => !sameName[i]),
  ).catch(() => undefined)
}

/**
 * Stop remembering every folder the browser will not answer about (#275).
 *
 * `forgetFolder` cannot do it: it finds a folder by `isSameEntry`, which a bad
 * handle does not answer, so the bad handle is never found and never dropped.
 * Asking each stored handle again is the only test that works on one.
 */
export async function forgetSilentFolders(): Promise<void> {
  const stored = await storedFolders()
  const answers = await Promise.all(stored.map((h) => probe(h)))
  await saveFolders(stored.filter((_, i) => answers[i] !== null))
  const named = await storedNames()
  const namedAnswers = await Promise.all(named.map((n) => probe(n.handle)))
  await idbPut(
    NAMES_KEY,
    named.filter((_, i) => namedAnswers[i] !== null),
  ).catch(() => undefined)
}

/* ------------------------------------------------------------------ scanning */

async function* walk(
  dir: FileSystemDirectoryHandle,
  prefix = '',
  depth = 0,
): AsyncGenerator<{ path: string; handle: FileSystemFileHandle }> {
  // Deep enough for any sane folder, shallow enough that a stray symlinked tree
  // cannot spin forever.
  if (depth > 6) return

  for await (const [name, entry] of dir.entries()) {
    if (name.startsWith('.')) continue
    const path = prefix ? `${prefix}/${name}` : name

    if (entry.kind === 'directory') {
      if (SKIP_DIRS.has(name)) continue
      yield* walk(entry, path, depth + 1)
    } else {
      yield { path, handle: entry }
    }
  }
}

/**
 * Read every JSON file in the folder and sort it into the index by its `type`.
 *
 * A file that fails to parse, or that carries a Klunk type but the wrong shape,
 * becomes a problem rather than an exception. One bad file must not stop a
 * teacher seeing the other forty.
 *
 * Pass the index this one replaces as `previous` and its image object URLs are
 * released, which is the only thing that reclaims them.
 */
export async function scanFolder(
  dir: FileSystemDirectoryHandle,
  previous?: ContentIndex,
): Promise<ContentIndex> {
  const index = emptyIndex()

  for await (const { path, handle } of walk(dir)) {
    // A past paper is not content Klunk owns, so it is only noted, never read
    // here: the bytes are fetched when a teacher picks one. Noting it at all is
    // what lets the extractor offer the papers already in the folder instead of
    // sending a teacher to a file dialog for something they have downloaded.
    if (path.toLowerCase().endsWith('.pdf')) {
      index.pdfs.push(path)
      continue
    }
    // Office lock files are real .docx- and .xlsx-adjacent entries in the folder
    // and are not documents. Offering `~$syllabus.docx` would only ever waste a
    // click.
    const lock = (path.split('/').pop() ?? '').startsWith('~$')
    if (path.toLowerCase().endsWith('.docx') && !lock) {
      index.docx.push(path)
      continue
    }
    if (path.toLowerCase().endsWith('.xlsx') && !lock) {
      index.workbooks.push(path)
      continue
    }
    if (!path.toLowerCase().endsWith('.json')) continue

    index.scanned += 1

    let data: unknown
    try {
      data = JSON.parse(await (await handle.getFile()).text())
    } catch (err) {
      if (path === LEDGER_PATH) index.ledgerUnreadable = true
      // Only complain about files that were probably meant to be ours. A
      // tsconfig.json in the folder is not the teacher's problem.
      if (looksLikeContentPath(path)) {
        index.problems.push({ path, message: `not valid JSON: ${(err as Error).message}` })
      }
      continue
    }

    if (typeof data !== 'object' || data === null) continue

    // Klunk's own note of what each document turned out to be, and the one file
    // it owns that is found by path rather than by `type`. There is nothing for
    // a teacher to organise in it, and a second copy of it somewhere in the
    // folder should be ignored rather than merged into the first.
    //
    // A manifest that will not parse never reaches here at all: `JSON.parse`
    // above throws, `looksLikeContentPath` says this is not a file worth
    // complaining about, and the scan moves on with an empty one. That is the
    // intended handling and not an oversight — it is a cache, and the next write
    // replaces it whole.
    if (path === MANIFEST_PATH) {
      index.manifest = readManifest(data)
      continue
    }
    if (path === LEDGER_PATH) {
      index.ledger = readLedger(data)
      continue
    }
    // By path, unlike everything Klunk reads below. Settings describe the folder
    // that was opened, and opening the folder above a subject's would otherwise
    // take that subject's name for the whole faculty (#137).
    if (path === SETTINGS_PATH) {
      const read = readSettings(data)
      if (typeof read === 'string') index.problems.push({ path, message: read })
      else index.settings = read
      continue
    }

    const type = (data as { type?: unknown }).type

    switch (type) {
      case 'klunk_profile':
        pushIf(index.profiles, index, path, data as Profile, hasSections)
        break
      case 'klunk_syllabus':
        pushIf(index.syllabuses, index, path, data as Syllabus, (d) => Array.isArray(d.courses))
        break
      case 'klunk_bank':
        pushIf(index.banks, index, path, data as Bank, (d) => Array.isArray(d.questions))
        break
      case 'klunk_paper':
        pushIf(index.papers, index, path, data as Paper, (d) => Array.isArray(d.sections))
        break
      case 'klunk_school':
        pushIf(index.schools, index, path, data as School, (d) => typeof d.name === 'string')
        break
      default:
        break
    }
  }

  const byPath = (a: Loaded<unknown>, b: Loaded<unknown>) => a.path.localeCompare(b.path)
  index.profiles.sort(byPath)
  index.syllabuses.sort(byPath)
  index.banks.sort(byPath)
  index.papers.sort(byPath)
  index.schools.sort(byPath)
  index.pdfs.sort((a, b) => a.localeCompare(b))
  index.docx.sort((a, b) => a.localeCompare(b))
  index.workbooks.sort((a, b) => a.localeCompare(b))

  await loadImages(dir, index)

  // Last, and only on success: a scan that throws leaves the previous index on
  // screen, still needing the images it points at.
  if (previous) releaseImages(previous)

  return index
}

function hasSections(p: Profile): boolean {
  return Array.isArray(p.paper?.sections)
}

function looksLikeContentPath(path: string): boolean {
  // `school.json` by name as well as by directory, because it is the one file
  // Klunk owns that sits at the top of the folder rather than under bank/ or
  // papers/. A malformed one would otherwise be skipped in silence and the cover
  // would print with no branding and no explanation.
  return (
    /(^|\/)(bank|banks|papers|profiles|syllabus|release)\//i.test(path) ||
    /(^|\/)school\.json$/i.test(path) ||
    // Root only, for the same reason it is read by path: a settings.json further
    // down is some other tool's, or another folder's.
    path === SETTINGS_PATH
  )
}

function pushIf<T>(
  target: Loaded<T>[],
  index: ContentIndex,
  path: string,
  data: T,
  valid: (d: T) => boolean,
): void {
  if (valid(data)) {
    target.push({ path, data })
  } else {
    index.problems.push({ path, message: 'has a Klunk type but is missing its required contents' })
  }
}

/* ------------------------------------------------------------------- writing */

export async function writeJson(
  dir: FileSystemDirectoryHandle,
  path: string,
  value: unknown,
): Promise<void> {
  await writeFile(dir, path, `${JSON.stringify(value, null, 2)}\n`)
}

/** Write a file, creating any directories on the way. */
export async function writeFile(
  dir: FileSystemDirectoryHandle,
  path: string,
  data: FileSystemWriteChunkType,
): Promise<void> {
  const parts = path.split('/').filter(Boolean)
  const filename = parts.pop()
  if (!filename) throw new Error(`not a file path: ${path}`)

  let target = dir
  for (const part of parts) {
    target = await target.getDirectoryHandle(part, { create: true })
  }

  const file = await target.getFileHandle(filename, { create: true })
  const writable = await file.createWritable()
  await writable.write(data)
  await writable.close()
}

/**
 * Write down what a document turned out to be, and never fail doing it (#74).
 *
 * Two properties, and both are deliberate.
 *
 * **It re-reads the manifest from disk before merging**, exactly as
 * `saveQuestion` re-reads a bank, and for the same reason: the index is a
 * snapshot from the last scan, and two teachers on one OneDrive folder is the
 * ordinary case rather than the exotic one. A write from the in-memory copy
 * would drop whatever the other teacher had learned since. Merging by path makes
 * that safe in a way overwriting never could be.
 *
 * **It never rejects.** Reading a paper must not fail because a note about it
 * could not be filed — the questions are the point and the manifest is a
 * convenience. Callers therefore need no `catch`, which is what stops one being
 * forgotten at the fifth call site.
 */
export async function rememberDocument(
  dir: FileSystemDirectoryHandle,
  index: ContentIndex,
  entry: DocumentNote,
): Promise<void> {
  // Queued behind whatever is already being written. Reading a paper with its
  // marking guide files two notes in the same tick, and without this the second
  // re-read the manifest off disk before the first had written to it and put
  // back a copy with the paper's own entry missing. Re-reading before writing
  // handles another teacher on the same OneDrive folder; it cannot handle this
  // tab racing itself, because both reads happen before either write.
  //
  // Found by driving it, not by reading it: the guide was recorded and the paper
  // silently was not.
  writing = writing.then(() => writeNote(dir, index, entry))
  return writing
}

/** Serialises manifest writes within this tab. See `rememberDocument`. */
let writing: Promise<void> = Promise.resolve()

async function writeNote(
  dir: FileSystemDirectoryHandle,
  index: ContentIndex,
  entry: DocumentNote,
): Promise<void> {
  try {
    let manifest = emptyManifest()
    const there = await fileAt(dir, MANIFEST_PATH).catch(() => null)
    if (there) {
      try {
        manifest = readManifest(JSON.parse(await there.text()))
      } catch {
        // Unreadable is the same as absent here. The whole file is derived, so
        // starting again costs a stale sort order until it refills.
      }
    }

    manifest = noteInManifest(manifest, entry)
    // The document just written about may have been copied in this session and
    // so be missing from the last scan's listing, which would prune the very
    // entry being added.
    manifest = prune(manifest, [...documentPaths(index), entry.path])
    await writeJson(dir, MANIFEST_PATH, manifest)
    // Kept in step with the disk so the next note in the same session starts
    // from what this one wrote. A rescan replaces the index outright, and until
    // one happens this is the truth about the folder.
    index.manifest = manifest
  } catch {
    // See above: a note that cannot be filed is not worth a teacher's attention.
  }
}

/**
 * Copy a file the teacher chose into the folder, without overwriting anything.
 *
 * Two different photographs called `handle.png` is not a rare event, and the
 * second one silently replacing the first would change a question nobody was
 * editing. So a name already in use gets a numbered sibling, and the name
 * actually used is returned for the stimulus path to be written against.
 */
export async function copyFileInto(
  dir: FileSystemDirectoryHandle,
  directory: string,
  name: string,
  data: Blob,
): Promise<string> {
  const safe = safeFilename(name)
  const dot = safe.lastIndexOf('.')
  const stem = dot > 0 ? safe.slice(0, dot) : safe
  const ext = dot > 0 ? safe.slice(dot) : ''

  let chosen = safe
  for (let n = 1; await exists(dir, joinDir(directory, chosen)); n += 1) {
    chosen = `${stem}-${n}${ext}`
    if (n > 200) throw new Error(`too many files called ${safe} already`)
  }

  await writeFile(dir, joinDir(directory, chosen), data)
  return chosen
}

/**
 * Pictures a teacher chose in the editor for a question that is not saved yet,
 * keyed by the path its stimulus names, relative to the bank.
 *
 * The editor copies a chosen picture into the folder as it saves. Opened from
 * a review of read or drafted questions it saves nothing (#212), so the file
 * travels with the question until the review's own save writes both.
 */
export type ChosenPictures = Record<string, File>

/**
 * Copy each chosen picture beside the bank, and point its stimulus at the copy.
 *
 * Called before the question is written, for the reason the editor copies
 * first: a question naming a file that was never written prints a placeholder.
 * A picture whose name is taken gets a numbered sibling, so the path written is
 * the one `copyFileInto` reports rather than the one the editor showed.
 */
export async function writeChosenPictures(
  dir: FileSystemDirectoryHandle,
  bankPath: string,
  question: Question,
  chosen: ChosenPictures | undefined,
): Promise<Question> {
  if (!chosen || Object.keys(chosen).length === 0) return question
  const bankDir = bankPath.split('/').slice(0, -1)
  const placed = []
  for (const s of stimulusList(question)) {
    const path = s.item.kind === 'image' ? s.item.file : undefined
    const file = path === undefined ? undefined : chosen[path]
    if (path === undefined || !file) {
      placed.push(s)
      continue
    }
    const sub = path.split('/').slice(0, -1)
    const name = await copyFileInto(dir, [...bankDir, ...sub].join('/'), file.name, file)
    placed.push({ ...s, item: { ...s.item, file: [...sub, name].join('/') } })
  }
  return placeStimulus(question, placed)
}

/**
 * Copy a file in, unless that same file is already there.
 *
 * `copyFileInto` never overwrites, which is right for a stimulus image: two
 * photographs called `handle.png` are two different pictures. A past paper
 * chosen from Downloads is the opposite case. A teacher comes back to the same
 * download to take the marking guide with it, or to fill a second bank, and
 * numbering every time would leave `2019-paper-3.pdf` in `source/` by the third
 * visit.
 *
 * Same name and same length is taken as the same file. Comparing the bytes
 * would mean reading a megabyte off disk to answer a question the name and the
 * size already answer, and two different papers filed under one name at exactly
 * one length is not a case worth paying for.
 */
export async function copyFileIntoUnlessThere(
  dir: FileSystemDirectoryHandle,
  directory: string,
  file: File,
): Promise<{ name: string; wrote: boolean }> {
  const safe = safeFilename(file.name)
  const there = await fileAt(dir, joinDir(directory, safe))
  if (there && there.size === file.size) return { name: safe, wrote: false }
  return { name: await copyFileInto(dir, directory, safe, file), wrote: true }
}

function joinDir(directory: string, name: string): string {
  return directory ? `${directory}/${name}` : name
}

/** Strip anything that would turn a filename into a path or an argument. */
export function safeFilename(name: string): string {
  const cleaned = name
    .split(/[\\/]/)
    .pop()
    ?.replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned || 'file'
}

export async function exists(dir: FileSystemDirectoryHandle, path: string): Promise<boolean> {
  return (await fileAt(dir, path).catch(() => null)) !== null
}

/**
 * Read a file from the folder as bytes.
 *
 * For the PDFs the scan noted but did not open. Read on demand rather than
 * held, because a past paper is a megabyte and a folder may hold twenty-two of
 * them; keeping them all in memory to open one would be a poor trade.
 */
export async function readBytes(dir: FileSystemDirectoryHandle, path: string): Promise<Uint8Array> {
  const file = await fileAt(dir, path)
  if (!file) throw new Error(`There is no file at ${path} any more.`)
  return new Uint8Array(await file.arrayBuffer())
}

/**
 * Add or replace one question in a bank file, leaving the rest of it alone.
 *
 * The bank is re-read from disk rather than taken from the index, because the
 * index is a snapshot from the last scan. A teacher with the folder open in two
 * tabs, or a bank edited by hand since the scan, would otherwise have that work
 * overwritten by a save of one unrelated question.
 */
export interface SaveQuestionOptions {
  name?: string | undefined
  syllabusId?: string | undefined
  /**
   * The question this save replaces, when it is an edit of one already there.
   *
   * Absent means the question is new, and that distinction is the whole point:
   * without it a save cannot tell "put my changes back" from "add this", and an
   * id that turned out to be taken was treated as the former.
   *
   * `asLoaded` is the question as it was when the teacher opened it, which is
   * the only way to tell an edit landing on untouched text from one landing on
   * somebody else's changes. Comparing against the incoming question would say
   * "changed" every time, since that is what editing is.
   */
  replacing?: { id: string; asLoaded?: Question } | undefined
}

export interface SaveQuestionResult {
  created: boolean
  /** The id actually written, which is not always the one that was asked for. */
  id: string
  /** Set when the id asked for was taken on disk and a free one was used. */
  reassignedFrom?: string
  /** Set when an edit landed on a question somebody else had changed. */
  overwroteChanges?: boolean
}

/**
 * Write one question into a bank, without treading on anybody else's.
 *
 * The bank is re-read here rather than taken from the in-memory index, because
 * the folder is normally a shared OneDrive and the index is as old as the last
 * scan. That much was always true. What it did not do was notice that the id it
 * had been handed was minted against that same stale index: two teachers who
 * both had the bank open at sixteen questions were both given
 * `example-bank-sa-02`, and the second save replaced the first teacher's
 * question, because a collision is indistinguishable from an edit unless
 * somebody says which one it is. Neither of them was told, and the file still
 * held seventeen questions, so nothing looked wrong.
 */
export async function saveQuestion(
  dir: FileSystemDirectoryHandle,
  bankPath: string,
  question: Question,
  options?: SaveQuestionOptions,
): Promise<SaveQuestionResult> {
  const existing = await readJson(dir, bankPath)

  let bank: Bank
  let created = false
  if (existing === null) {
    bank = { formatVersion: '1', type: 'klunk_bank', questions: [] }
    if (options?.name) bank.name = options.name
    if (options?.syllabusId) bank.syllabusId = options.syllabusId
    created = true
  } else if (isBank(existing)) {
    bank = existing
  } else {
    // Refusing rather than replacing: a teacher typing an existing paper's name
    // into the "new bank" box would otherwise destroy the paper.
    throw new Error(`${bankPath} is already there and is not a question bank`)
  }

  const replacing = options?.replacing
  const target =
    replacing === undefined ? -1 : bank.questions.findIndex((q) => q.id === replacing.id)

  // Anything else holding this id belongs to somebody else, whoever they are.
  const clash = bank.questions.findIndex((q, i) => q.id === question.id && i !== target)

  let written = question
  let reassignedFrom: string | undefined
  if (clash >= 0) {
    const taken = new Set(bank.questions.map((q) => q.id))
    const free = suggestQuestionId(bankPath, question.questionType, taken)
    written = { ...question, id: free }
    reassignedFrom = question.id
  }

  let overwroteChanges: boolean | undefined
  if (target >= 0) {
    // An edit: the question keeps its place in the file, so a bank does not
    // reshuffle itself every time somebody fixes a typo.
    const onDisk = bank.questions[target]
    const asLoaded = replacing?.asLoaded
    if (asLoaded && onDisk && JSON.stringify(onDisk) !== JSON.stringify(asLoaded)) {
      overwroteChanges = true
    }
    bank.questions[target] = written
  } else {
    bank.questions.push(written)
  }

  await writeJson(dir, bankPath, bank)
  return {
    created,
    id: written.id,
    ...(reassignedFrom !== undefined ? { reassignedFrom } : {}),
    ...(overwroteChanges ? { overwroteChanges } : {}),
  }
}

async function readJson(dir: FileSystemDirectoryHandle, path: string): Promise<unknown | null> {
  const file = await fileAt(dir, path).catch(() => null)
  if (!file) return null
  return JSON.parse(await file.text()) as unknown
}

function isBank(value: unknown): value is Bank {
  if (typeof value !== 'object' || value === null) return false
  const bank = value as Bank
  return bank.type === 'klunk_bank' && Array.isArray(bank.questions)
}

function isProfile(value: unknown): value is Profile {
  if (typeof value !== 'object' || value === null) return false
  const profile = value as Profile
  return profile.type === 'klunk_profile' && Array.isArray(profile.paper?.sections)
}

/**
 * Write a profile a teacher wrote or edited.
 *
 * `installProfile` refuses to overwrite anything, because it offers a stock
 * profile and a teacher who has edited theirs must not lose it to a stray
 * click. This one has to be able to overwrite, since editing is the whole
 * point — but only the profile it was opened from. Anything else at that path
 * belongs to somebody else, and a teacher who picks an id another subject is
 * already using would otherwise replace that subject's paper structure and be
 * told it saved.
 */
export async function saveProfile(
  dir: FileSystemDirectoryHandle,
  profile: Profile,
  options?: { replacingId?: string | undefined; path?: string | undefined },
): Promise<{ path: string }> {
  const path = profilePath(profile.id, options?.path)
  const existing = await readJson(dir, path).catch(() => null)

  if (existing !== null && options?.replacingId !== profile.id) {
    throw new Error(
      isProfile(existing)
        ? `${path} is already there and holds another paper structure, "${existing.name}". ` +
            'Give this one a different id.'
        : `${path} is already there and is not a paper structure`,
    )
  }

  await writeJson(dir, path, profile)

  // An id change leaves the old file behind, holding a profile no longer being
  // edited. Deleting it is not this function's call — a paper may still name it,
  // and papers resolve a profile by id — so the caller is told instead.
  return { path }
}

/**
 * Where a profile is written.
 *
 * The scan reads profiles from anywhere in the folder, so one a teacher has
 * tidied into a subfolder must be written back there: a fresh copy at the root
 * would leave two files with one id, and the old one would go on being read.
 * A changed id stays beside the file it was read from for the same reason. Only
 * a profile read from nowhere goes to `profiles/` at the root.
 */
export function profilePath(id: string, readFrom?: string): string {
  if (readFrom === undefined) return `profiles/${id}.json`
  const slash = readFrom.lastIndexOf('/')
  return `${slash < 0 ? '' : readFrom.slice(0, slash + 1)}${id}.json`
}

/**
 * The folder's settings, or what is wrong with them.
 *
 * Unlike the manifest, which is a cache and is ignored when it will not read, a
 * teacher wrote this, so a fault in it is reported. A field of the wrong kind is
 * the whole file's fault rather than dropped on its own, because a name that
 * silently did nothing is the same puzzle as a file that did nothing.
 */
const NOT_SETTINGS =
  'is not a Klunk settings file. Move it out of the top of this folder to use Settings.'

export function readSettings(data: unknown): Settings | string {
  if (typeof data !== 'object' || data === null) return NOT_SETTINGS
  const raw = data as Record<string, unknown>
  if (raw.type !== 'klunk_settings') return NOT_SETTINGS
  const out: Settings = { formatVersion: '1', type: 'klunk_settings' }
  for (const key of ['name', 'defaultBank'] as const) {
    const value = raw[key]
    if (value === undefined) continue
    if (typeof value !== 'string')
      return `${key} has to be in quotes. Nothing in this file was used.`
    const trimmed = value.trim()
    if (trimmed) out[key] = trimmed
  }
  return out
}

/** What a folder is called on screen: its own declared name, else its directory's (#137). */
export function folderLabel(
  handle: FileSystemDirectoryHandle,
  settings: Settings | null | undefined,
): string {
  return settings?.name ?? handle.name
}

/**
 * Write the folder's settings.
 *
 * Always at the root, since that is the only place they are read from. Refuses
 * to overwrite a `settings.json` that is not Klunk's: a folder shared with some
 * other tool may well have one, and it is not Klunk's to replace.
 */
export async function saveSettings(
  dir: FileSystemDirectoryHandle,
  settings: Settings,
): Promise<{ path: string }> {
  // Only a file that is not there at all may be created. Every other failure to
  // read one used to count as absence, so a settings.json that was not JSON, or
  // that could not be read, was replaced without a word.
  let existing: File | null = null
  try {
    existing = await (await dir.getFileHandle(SETTINGS_PATH)).getFile()
  } catch (err) {
    if (!folderIsMissing(err)) {
      throw new Error(`${SETTINGS_PATH} is there but could not be read, so nothing was written.`)
    }
  }
  if (existing) {
    let data: unknown
    try {
      data = JSON.parse(await existing.text())
    } catch {
      data = undefined
    }
    if (
      typeof data !== 'object' ||
      data === null ||
      (data as { type?: unknown }).type !== 'klunk_settings'
    ) {
      throw new Error(
        `${SETTINGS_PATH} is already there and is not Klunk's, so nothing was written.`,
      )
    }
  }
  await writeJson(dir, SETTINGS_PATH, settings)
  return { path: SETTINGS_PATH }
}

function isSchool(value: unknown): value is School {
  if (typeof value !== 'object' || value === null) return false
  const school = value as School
  return school.type === 'klunk_school' && typeof school.name === 'string'
}

/**
 * Write the folder's cover branding.
 *
 * `school.json` at the folder root, which is where a teacher will look for it,
 * unless the scan already found one somewhere else: this rewrites the file it
 * was read from, so a teacher who tidied theirs into a subfolder does not get a
 * second one at the root that silently loses to the first.
 *
 * Refuses anything at that path that is not a school, the way `saveQuestion`
 * refuses a bank path holding a paper. Overwriting a school with a school is the
 * whole point, so unlike `saveProfile` there is no id to guard: a folder has one
 * of these, and rewriting it is what editing means.
 */
export async function saveSchool(
  dir: FileSystemDirectoryHandle,
  school: School,
  options?: { path?: string | undefined },
): Promise<{ path: string }> {
  const path = options?.path ?? 'school.json'
  const existing = await readJson(dir, path).catch(() => null)

  if (existing !== null && !isSchool(existing)) {
    throw new Error(`${path} is already there and is not a cover sheet, so nothing was written.`)
  }

  await writeJson(dir, path, school)
  return { path }
}

function isPaper(value: unknown): value is Paper {
  if (typeof value !== 'object' || value === null) return false
  const paper = value as Paper
  return paper.type === 'klunk_paper' && Array.isArray(paper.sections)
}

/**
 * Write a paper, unless the file belongs to a different one.
 *
 * A paper's id is made from its title, and every new paper starts with the same
 * default title, so `papers/trial-hsc-examination.json` is the file two papers
 * in a row will ask for. Writing straight to it replaced a finished paper with
 * an empty draft and reported a successful save, which is the one outcome a
 * teacher cannot undo: papers are not in any history.
 *
 * `replacing` is the caller saying this paper *is* the one in that file. The
 * check reads the folder rather than the last scan, so it also catches the other
 * teacher on the shared drive who saved between this paper being started and
 * this save being pressed.
 */
export async function savePaper(
  dir: FileSystemDirectoryHandle,
  paper: Paper,
  options?: { replacing?: boolean },
): Promise<{ path: string }> {
  const path = `papers/${paper.id}.json`

  if (!options?.replacing) {
    const existing = await readJson(dir, path).catch(() => null)
    if (existing !== null) {
      throw new Error(
        isPaper(existing)
          ? `${path} is already there and holds "${existing.title}". Retitle this paper, ` +
              'or close it and open that one to add to it.'
          : `${path} is already there and is not a paper`,
      )
    }
  }

  await writeJson(dir, path, paper)
  return { path }
}

/**
 * Delete a paper, unless the file no longer holds it.
 *
 * `savePaper`'s check the other way up, and for the same reason: the list a
 * teacher clicks in is the last scan, and on a shared drive the file may have
 * been replaced since. Writing over the wrong paper is recoverable by whoever
 * wrote the version that went; deleting the wrong one is not, because papers are
 * in no history. So the folder is read first and the file has to still hold the
 * paper on the row.
 *
 * Matched on the title rather than on the whole file, because the title is what
 * the teacher read on the row and a paper's id is only its title slugged, so two
 * different papers cannot occupy this path without differing in it. A paper
 * edited and saved by somebody else under the same title is still that paper.
 */
export async function deletePaper(
  dir: FileSystemDirectoryHandle,
  paper: Paper,
): Promise<{ path: string }> {
  const path = `papers/${paper.id}.json`
  const existing = await readJson(dir, path).catch(() => null)

  if (existing === null) {
    throw new Error(`${path} is no longer in this folder, so nothing was deleted.`)
  }
  if (!isPaper(existing)) {
    throw new Error(`${path} is not a paper, so nothing was deleted.`)
  }
  if (existing.title !== paper.title) {
    throw new Error(
      `${path} now holds "${existing.title}" rather than "${paper.title}", so nothing was ` +
        'deleted. Close this folder and open it again to see what is there.',
    )
  }

  await removeFile(dir, path)
  return { path }
}

/** Delete a file. Missing directories on the way throw, as a missing file does. */
async function removeFile(dir: FileSystemDirectoryHandle, path: string): Promise<void> {
  const parts = path.split('/').filter(Boolean)
  const filename = parts.pop()
  if (!filename) throw new Error(`not a file path: ${path}`)

  let target = dir
  for (const part of parts) target = await target.getDirectoryHandle(part)
  await target.removeEntry(filename)
}

/* ------------------------------------------------------------------ querying */

/**
 * Which syllabus a question belongs to.
 *
 * The bank's default, overridden by the question's own. `bank.schema.json`
 * calls the bank field a default and says a question may override it, so
 * resolving it here means nothing downstream has to remember that — and it is
 * one rule rather than two, which matters now that both the folder listing and
 * a paper's own references have to answer the question.
 */
function syllabusOf(bank: Bank, question: Question): string | undefined {
  return question.syllabus?.syllabusId ?? bank.syllabusId
}

/** Every question across every bank, tagged with the file it came from. */
export function allQuestions(index: ContentIndex): QuestionRef[] {
  const out: QuestionRef[] = []
  for (const bank of index.banks) {
    for (const question of bank.data.questions) {
      out.push({
        question,
        file: bank.path,
        bankName: bank.data.name,
        syllabusId: syllabusOf(bank.data, question),
      })
    }
  }
  return out
}

/**
 * Whether this question could be part of that syllabus.
 *
 * A question that names a different syllabus is not, and a question that names
 * none cannot be ruled out — all that is known about it is the bare topic id it
 * was tagged with, and hiding one a teacher tagged is worse than showing one
 * they did not mean. So this narrows only where the file actually disagrees.
 */
export function inSyllabus(ref: QuestionRef, syllabusId: string): boolean {
  return ref.syllabusId === undefined || ref.syllabusId === syllabusId
}

/**
 * Whether this question could be part of that course of a syllabus.
 *
 * The same rule as `inSyllabus`, one level down, and deliberately the same rule
 * rather than a stricter one: a question naming a course is held to it, and a
 * question naming none is offered, because all that is known about it then is a
 * bare topic id that could belong to any course in the model. That is the
 * reading #47 settled and `idsFor` already encodes.
 *
 * It matters more here than it looks. A subject runs across several years and
 * each year sets its own papers, so without this the Year 9 mid-year exam is
 * built from a list holding every question in the subject, Years 7 to 10
 * together and indistinguishable — the same fault `inSyllabus` was written for
 * when one folder held two subjects.
 *
 * Read off the question rather than off `QuestionRef`, because unlike a syllabus
 * a course has no bank-level default to fall back to: `bank.schema.json` carries
 * `syllabusId` and no `courseId`, so a question is the only thing that can say.
 */
export function inCourse(ref: QuestionRef, courseId: string): boolean {
  const named = ref.question.syllabus?.courseId
  return named === undefined || named === courseId
}

/** Every question id in the folder, which is what a new id must not collide with. */
export function questionIds(index: ContentIndex): Set<string> {
  const out = new Set<string>()
  for (const bank of index.banks) {
    for (const question of bank.data.questions) out.add(question.id)
  }
  return out
}

export interface FoundQuestion {
  question: Question
  /** Where it was actually found, which may differ from where the paper looked. */
  file: string
  /** True when the exact path missed and the question was recovered elsewhere. */
  relocated: boolean
  /** The syllabus it belongs to, so a paper can notice one from another subject. */
  syllabusId?: string | undefined
}

/**
 * Find a question a paper refers to, surviving a moved or renamed bank.
 *
 * A paper stores paths relative to the folder the teacher picked. Point Klunk
 * at a different root, or move a bank into a subfolder, and every exact path
 * misses. That should not destroy a paper, so resolution falls back: same
 * filename elsewhere in the folder, then a question id that is unique across
 * every bank. Both fallbacks are reported rather than applied silently, because
 * quietly using a different question than the one recorded is worse than saying
 * the reference is broken.
 */
export function findQuestion(
  index: ContentIndex,
  file: string,
  questionId: string,
): FoundQuestion | null {
  const exact = index.banks.find((b) => b.path === file)
  const hit = exact?.data.questions.find((q) => q.id === questionId)
  if (hit && exact) {
    return {
      question: hit,
      file: exact.path,
      relocated: false,
      syllabusId: syllabusOf(exact.data, hit),
    }
  }

  const base = file.split('/').pop()
  if (base) {
    for (const bank of index.banks) {
      if (bank.path.split('/').pop() !== base) continue
      const found = bank.data.questions.find((q) => q.id === questionId)
      if (found) {
        return {
          question: found,
          file: bank.path,
          relocated: true,
          syllabusId: syllabusOf(bank.data, found),
        }
      }
    }
  }

  // Last resort: the id is unique across the whole folder, so there is only one
  // question it could mean. More than one match is genuinely ambiguous and is
  // reported as missing instead of guessed at.
  const matches: FoundQuestion[] = []
  for (const bank of index.banks) {
    for (const q of bank.data.questions) {
      if (q.id === questionId) {
        matches.push({
          question: q,
          file: bank.path,
          relocated: true,
          syllabusId: syllabusOf(bank.data, q),
        })
      }
    }
  }
  return matches.length === 1 ? (matches[0] ?? null) : null
}

/** Topic and point ids a question is tagged against, flattened for filtering. */
export function syllabusIdsOf(question: Question): string[] {
  const s = question.syllabus
  if (!s) return []
  return [...(s.topicIds ?? []), ...(s.pointIds ?? [])]
}

/* ------------------------------------------------------- the student folder */

/**
 * Each content folder's student folder, remembered per browser (#150).
 *
 * Paired with the content folder rather than kept as one, because a teacher
 * with two subjects has two faculty folders and releases each to its own
 * students.
 */
const STUDENT_FOLDERS_KEY = 'studentFolders'

interface StudentPair {
  content: FileSystemDirectoryHandle
  student: FileSystemDirectoryHandle
}

async function studentPairs(): Promise<StudentPair[]> {
  const stored = await idbGet<unknown[]>(STUDENT_FOLDERS_KEY).catch(() => undefined)
  if (!Array.isArray(stored)) return []
  return stored.filter(
    (p): p is StudentPair =>
      typeof p === 'object' &&
      p !== null &&
      isDirectoryHandle((p as StudentPair).content) &&
      isDirectoryHandle((p as StudentPair).student),
  )
}

/** The student folder remembered for this content folder, with whether it opens silently. */
export async function studentFolderFor(
  content: FileSystemDirectoryHandle,
): Promise<RememberedFolder | null> {
  for (const pair of await studentPairs()) {
    if (!(await isSame(pair.content, content))) continue
    const answer = await probe(pair.student)
    return {
      handle: pair.student,
      permission: answer ?? 'prompt',
      label: pair.student.name,
      silent: answer === null,
    }
  }
  return null
}

/**
 * Why a folder cannot be the student folder for this content folder, or null.
 *
 * Releasing into the faculty folder hands students nothing, since they cannot
 * open it; a student folder inside the faculty folder, or holding it, would put
 * the banks where students can read them.
 */
export async function studentFolderProblem(
  content: FileSystemDirectoryHandle,
  student: FileSystemDirectoryHandle,
): Promise<string | null> {
  if (await isSame(content, student)) {
    return `${student.name} is the folder your questions are in. Choose the folder students can open.`
  }
  if ((await content.resolve(student).catch(() => null)) !== null) {
    return `${student.name} is inside ${content.name}. Choose a folder outside it, shared with students to view only.`
  }
  if ((await student.resolve(content).catch(() => null)) !== null) {
    return `${student.name} holds ${content.name}, so students could open your questions. Choose a folder outside it.`
  }
  return null
}

/**
 * Choose the student folder. Opens the file picker, so it must be called from a click.
 *
 * @returns The folder, null if the dialog was closed, or the reason it was refused.
 */
export async function pickStudentFolder(
  content: FileSystemDirectoryHandle,
): Promise<FileSystemDirectoryHandle | string | null> {
  let handle: FileSystemDirectoryHandle
  try {
    handle = await window.showDirectoryPicker({ id: 'klunk-students', mode: 'readwrite' })
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return null
    throw err
  }
  const problem = await studentFolderProblem(content, handle)
  if (problem) return problem

  const kept: StudentPair[] = []
  for (const pair of await studentPairs()) {
    if (!(await isSame(pair.content, content))) kept.push(pair)
  }
  await idbPut(STUDENT_FOLDERS_KEY, [{ content, student: handle }, ...kept])
  return handle
}

/* ------------------------------------------------------------- releasing */

export interface ReleaseWrite {
  path: string
  release: unknown
  images: { from: string; to: string }[]
  ledger: LedgerExam
  questions: LedgerQuestion[]
}

/**
 * Write one release into the student folder and record it in the ledger.
 *
 * Every picture is read before anything is written, so a missing one stops the
 * release with nothing half done. The ledger is re-read from disk and merged,
 * as a bank is, because two teachers on one shared folder is the ordinary case;
 * and one that is there and will not parse stops the release instead of being
 * overwritten, because the dates and approvals in it are held nowhere else.
 * The ledger is written last, so it never records a release that did not land.
 */
export async function writeRelease(
  content: FileSystemDirectoryHandle,
  student: FileSystemDirectoryHandle,
  plan: ReleaseWrite,
): Promise<void> {
  const problem = await studentFolderProblem(content, student)
  if (problem) throw new Error(problem)

  let ledger = emptyLedger()
  const there = await fileAt(content, LEDGER_PATH)
  if (there) {
    try {
      ledger = readLedger(JSON.parse(await there.text()))
    } catch {
      throw new Error(
        `${LEDGER_PATH} in your folder cannot be read, so nothing was released. ` +
          `Open it and fix it, or move it aside to start a new record.`,
      )
    }
  }

  const pictures: { to: string; file: File }[] = []
  for (const { from, to } of plan.images) {
    const file = await fileAt(content, from)
    if (!file) throw new Error(`${from} is not in your folder, so nothing was released.`)
    pictures.push({ to, file })
  }

  for (const { to, file } of pictures) await writeFile(student, to, file)
  await writeJson(student, plan.path, plan.release)
  await writeJson(content, LEDGER_PATH, recordRelease(ledger, plan.ledger, plan.questions))
}
