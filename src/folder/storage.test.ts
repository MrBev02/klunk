/**
 * Tests for folder scanning, specifically the parts that leak or lose data
 * rather than merely look wrong.
 *
 * Object URLs live until the page unloads. A teacher reloads the folder and
 * saves a paper many times in a sitting, and each of those rescans builds a
 * fresh set, so a missed release is a leak that grows all afternoon. Nothing on
 * screen changes when it happens, which is exactly why it needs a test.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  allQuestions,
  copyFileInto,
  copyFileIntoUnlessThere,
  writeChosenPictures,
  deletePaper,
  emptyIndex,
  folderIsMissing,
  inCourse,
  inSyllabus,
  joinPath,
  mergeFolder,
  profilePath,
  releaseImages,
  safeFilename,
  savePaper,
  saveProfile,
  saveQuestion,
  scanFolder,
  saveSettings,
  folderLabel,
  readSettings,
  type ContentIndex,
  folderProblem,
  permissionOf,
  PERMISSION_WAIT_MS,
  probe,
  isSame,
  openFolder,
  folderIsSilent,
} from './storage'
import type { Bank, Loaded, Paper, Profile, Question, QuestionRef } from '../shared/types'

/* -------------------------------------------------- a folder made of strings */

/**
 * A directory tree in memory, writable, standing in for the File System Access
 * API. Writable because the interesting failures are writes: a save that
 * flattens the rest of a bank, or an image copy that replaces a picture some
 * other question was using.
 */
type Node = string | Blob | Directory
type Directory = Map<string, Node>

/** Build a directory tree from a flat map of folder-relative path to contents. */
function tree(files: Record<string, string>): Directory {
  const root: Directory = new Map()
  for (const [path, content] of Object.entries(files)) {
    const parts = path.split('/')
    const name = parts.pop() as string
    let here = root
    for (const part of parts) {
      const next = here.get(part)
      if (next instanceof Map) {
        here = next
      } else {
        const made: Directory = new Map()
        here.set(part, made)
        here = made
      }
    }
    here.set(name, content)
  }
  return root
}

/** Read a path out of a tree, for asserting on what a write actually did. */
function read(node: Directory, path: string): Node | undefined {
  let here: Node | undefined = node
  for (const part of path.split('/')) {
    if (!(here instanceof Map)) return undefined
    here = here.get(part)
  }
  return here
}

function readJson(node: Directory, path: string): unknown {
  const value = read(node, path)
  if (typeof value !== 'string') throw new Error(`not a text file: ${path}`)
  return JSON.parse(value)
}

function fileHandle(parent: Directory, name: string): FileSystemFileHandle {
  return {
    kind: 'file',
    name,
    getFile: async () => {
      const value = parent.get(name)
      const text = value instanceof Blob ? await value.text() : String(value ?? '')
      return { name, text: async () => text, size: text.length }
    },
    createWritable: async () => ({
      write: async (data: unknown) => {
        parent.set(name, data instanceof Blob ? data : String(data))
      },
      close: async () => undefined,
    }),
  } as unknown as FileSystemFileHandle
}

function dirHandle(node: Directory, name = 'content'): FileSystemDirectoryHandle {
  const handle = {
    kind: 'directory',
    name,
    async *entries(): AsyncGenerator<[string, unknown]> {
      for (const [child, value] of node) {
        yield [child, value instanceof Map ? dirHandle(value, child) : fileHandle(node, child)]
      }
    },
    async getDirectoryHandle(child: string, options?: { create?: boolean }) {
      const value = node.get(child)
      if (value instanceof Map) return dirHandle(value, child)
      if (!options?.create) throw new DOMException(`no such directory: ${child}`, 'NotFoundError')
      const made: Directory = new Map()
      node.set(child, made)
      return dirHandle(made, child)
    },
    async getFileHandle(child: string, options?: { create?: boolean }) {
      const value = node.get(child)
      if (value === undefined) {
        if (!options?.create) throw new DOMException(`no such file: ${child}`, 'NotFoundError')
        node.set(child, '')
      } else if (value instanceof Map) {
        throw new Error(`${child} is a directory`)
      }
      return fileHandle(node, child)
    },
    async removeEntry(child: string) {
      if (!node.has(child)) throw new Error(`no such entry: ${child}`)
      node.delete(child)
    },
  }
  return handle as unknown as FileSystemDirectoryHandle
}

/** A folder holding one bank whose question points at one stimulus image. */
function folderWithImage(): FileSystemDirectoryHandle {
  const bank: Bank = {
    formatVersion: '1',
    type: 'klunk_bank',
    name: 'Test bank',
    questions: [
      {
        id: 'q1',
        questionType: 'short_answer',
        questionText: 'Evaluate the handle shown.',
        marks: 4,
        stimulus: [{ kind: 'image', file: 'stimulus/handle.png' }],
      },
    ],
  }
  return dirHandle(
    tree({
      'bank/design.json': JSON.stringify(bank),
      'bank/stimulus/handle.png': 'not really a png',
    }),
  )
}

/* ------------------------------------------------------ object URL bookkeeping */

const real = { create: URL.createObjectURL, revoke: URL.revokeObjectURL }
let created: string[] = []
let revoked: string[] = []

beforeEach(() => {
  created = []
  revoked = []
  URL.createObjectURL = (() => {
    const url = `blob:test/${created.length}`
    created.push(url)
    return url
  }) as typeof URL.createObjectURL
  URL.revokeObjectURL = ((url: string) => {
    revoked.push(url)
  }) as typeof URL.revokeObjectURL
})

afterEach(() => {
  URL.createObjectURL = real.create
  URL.revokeObjectURL = real.revoke
})

/** Object URLs handed out and not yet given back. */
function live(): string[] {
  return created.filter((url) => !revoked.includes(url))
}

describe('scanFolder image loading', () => {
  it('loads an object URL for a referenced stimulus image', async () => {
    const index = await scanFolder(folderWithImage())

    expect(index.banks).toHaveLength(1)
    expect([...index.images.keys()]).toEqual(['bank/stimulus/handle.png'])
    expect(live()).toHaveLength(1)
    expect(index.problems).toHaveLength(0)
  })

  // A picture can hang off a part (#100), and one that is not loaded prints as a
  // grey box naming a file that is sitting in the folder, with nothing on screen
  // to say why.
  it("loads an image a part points at, as well as the question's own", async () => {
    const bank: Bank = {
      formatVersion: '1',
      type: 'klunk_bank',
      questions: [
        {
          id: 'q1',
          questionType: 'short_answer',
          questionText: 'Look at the two chairs.',
          marks: 4,
          stimulus: [{ kind: 'image', file: 'stimulus/chairs.png' }],
          config: {
            parts: [
              { label: '(a)', text: 'Name the joint shown.', marks: 1 },
              {
                label: '(b)',
                text: 'Evaluate it.',
                marks: 3,
                stimulus: [{ kind: 'image', file: 'stimulus/joint.png' }],
              },
            ],
          },
        },
      ],
    }
    const index = await scanFolder(
      dirHandle(
        tree({
          'bank/design.json': JSON.stringify(bank),
          'bank/stimulus/chairs.png': 'not really a png',
          'bank/stimulus/joint.png': 'not really a png either',
        }),
      ),
    )

    expect([...index.images.keys()].sort()).toEqual([
      'bank/stimulus/chairs.png',
      'bank/stimulus/joint.png',
    ])
    expect(index.problems).toHaveLength(0)
  })

  it('reports a referenced image that is not there rather than failing', async () => {
    const bank: Bank = {
      formatVersion: '1',
      type: 'klunk_bank',
      questions: [
        {
          id: 'q1',
          questionType: 'short_answer',
          questionText: 'Evaluate the handle shown.',
          marks: 4,
          stimulus: [{ kind: 'image', file: 'stimulus/gone.png' }],
        },
      ],
    }
    const index = await scanFolder(dirHandle(tree({ 'bank/design.json': JSON.stringify(bank) })))

    expect(index.images.size).toBe(0)
    expect(index.problems).toEqual([
      { path: 'bank/stimulus/gone.png', message: 'image referenced by a question is missing' },
    ])
  })

  it('releases the index it replaces, so rescanning does not accumulate URLs', async () => {
    const dir = folderWithImage()

    const first = await scanFolder(dir)
    const firstUrl = first.images.get('bank/stimulus/handle.png')
    expect(firstUrl).toBeDefined()

    const second = await scanFolder(dir, first)

    // The new index is usable and the old one has given everything back.
    expect(second.images.size).toBe(1)
    expect(revoked).toEqual([firstUrl])
    expect(first.images.size).toBe(0)
    expect(live()).toEqual([second.images.get('bank/stimulus/handle.png')])

    // The point of the fix: many rescans, still one live URL.
    let current = second
    for (let i = 0; i < 5; i += 1) current = await scanFolder(dir, current)
    expect(created).toHaveLength(7)
    expect(live()).toHaveLength(1)
  })

  it('revokes nothing on a first scan, when there is no previous index', async () => {
    await scanFolder(folderWithImage())
    expect(revoked).toEqual([])
  })

  /**
   * The cover logo is loaded and released on exactly the same terms as a
   * stimulus image, which is what lets it survive `build:single` on a shared
   * drive without being bundled and without touching the CSP.
   */
  it('loads the logo school.json names, relative to school.json', async () => {
    const dir = dirHandle(
      tree({
        'school.json': JSON.stringify({
          formatVersion: '1',
          type: 'klunk_school',
          name: 'Redlands',
          logoFile: 'brand/logo.png',
        }),
        'brand/logo.png': 'not really a png',
      }),
    )

    const index = await scanFolder(dir)
    expect(index.schools).toHaveLength(1)
    expect([...index.images.keys()]).toEqual(['brand/logo.png'])
    expect(index.problems).toHaveLength(0)
    expect(live()).toHaveLength(1)
  })

  it("loads a paper's own logo relative to the paper file, not to the root", async () => {
    const paper: Paper = {
      formatVersion: '1',
      type: 'klunk_paper',
      id: 'trial',
      title: 'Trial',
      school: { logoFile: 'logo.png' },
      sections: [{ refs: [] }],
    }
    const index = await scanFolder(
      dirHandle(
        tree({ 'papers/trial.json': JSON.stringify(paper), 'papers/logo.png': 'not really a png' }),
      ),
    )
    expect([...index.images.keys()]).toEqual(['papers/logo.png'])
  })

  it('names a missing logo as a logo, not as a question stimulus', async () => {
    const index = await scanFolder(
      dirHandle(
        tree({
          'school.json': JSON.stringify({
            formatVersion: '1',
            type: 'klunk_school',
            name: 'Redlands',
            logoFile: 'logo.png',
          }),
        }),
      ),
    )
    expect(index.problems).toEqual([
      { path: 'logo.png', message: 'logo named by school.json is missing' },
    ])
  })

  it('releases the logo on a rescan, the way it releases a stimulus image', async () => {
    const dir = dirHandle(
      tree({
        'school.json': JSON.stringify({
          formatVersion: '1',
          type: 'klunk_school',
          name: 'Redlands',
          logoFile: 'logo.png',
        }),
        'logo.png': 'not really a png',
      }),
    )

    const first = await scanFolder(dir)
    const url = first.images.get('logo.png')
    const second = await scanFolder(dir, first)

    expect(revoked).toEqual([url])
    expect(live()).toEqual([second.images.get('logo.png')])
  })

  it('reports two school files rather than quietly picking one', async () => {
    const school = (name: string) =>
      JSON.stringify({ formatVersion: '1', type: 'klunk_school', name })
    const index = await scanFolder(
      dirHandle(tree({ 'school.json': school('Redlands'), 'old/school.json': school('Another') })),
    )
    expect(index.schools.map((s) => s.path)).toEqual(['old/school.json', 'school.json'])
  })

  it('keeps the previous index usable when the rescan fails', async () => {
    const first = await scanFolder(folderWithImage())

    const broken = {
      kind: 'directory',
      name: 'content',
      async *entries(): AsyncGenerator<[string, unknown]> {
        throw new Error('permission revoked mid-scan')
      },
    } as unknown as FileSystemDirectoryHandle

    await expect(scanFolder(broken, first)).rejects.toThrow('permission revoked mid-scan')
    expect(first.images.size).toBe(1)
    expect(revoked).toEqual([])
  })
})

describe('folderIsMissing', () => {
  /**
   * A folder Klunk still remembers and that is no longer on the computer.
   *
   * What a browser actually hands back: a handle that answers for its name and
   * its permission, and throws only when something is read from it. Found in the
   * real IndexedDB on the development machine, not imagined.
   */
  const vanished = {
    kind: 'directory',
    name: 'klunk-english',
    async *entries(): AsyncGenerator<[string, unknown]> {
      throw new DOMException(
        'A requested file or directory could not be found at the time an operation was processed.',
        'NotFoundError',
      )
    },
  } as unknown as FileSystemDirectoryHandle

  it('recognises a scan of a folder that has gone', async () => {
    const err = await scanFolder(vanished).then(
      () => null,
      (thrown: unknown) => thrown,
    )
    expect(folderIsMissing(err)).toBe(true)
  })

  it('does not take an ordinary failure for a folder that has gone', () => {
    expect(folderIsMissing(new Error('permission revoked mid-scan'))).toBe(false)
    expect(folderIsMissing(new DOMException('no', 'NotAllowedError'))).toBe(false)
    expect(folderIsMissing(null)).toBe(false)
    // The name is a property to read, not a string to match against a message.
    expect(folderIsMissing('NotFoundError')).toBe(false)
  })
})

describe('folderProblem', () => {
  // The panel used to print whatever the browser threw, which read "Failed to
  // execute 'requestPermission' on 'FileSystemHandle': User activation is
  // required to request permissions." (#41)
  const browserWords = /requestPermission|FileSystemHandle|DOMException|user activation/i

  it('says what to do when the browser withheld access', () => {
    for (const name of ['NotAllowedError', 'SecurityError']) {
      const { message, detail } = folderProblem(new DOMException('nope', name), 'klunk-content')
      expect(message).toContain('klunk-content')
      // Naming the button is the whole point: the teacher has to press one.
      expect(message).toContain('Choose a folder')
      expect(message).not.toMatch(browserWords)
      // Klunk recognised this one, so there is nothing left to quote.
      expect(detail).toBeUndefined()
    }
  })

  it('says a folder that has gone has gone', () => {
    const err = new DOMException('could not be found', 'NotFoundError')
    expect(folderProblem(err, 'klunk-english').message).toContain('klunk-english')
    expect(folderProblem(err, 'klunk-english').message).not.toMatch(browserWords)
  })

  it('keeps the browser text for a failure it does not recognise, beside the answer', () => {
    // Dropping it entirely would leave a teacher with nothing to put in a fault
    // report, and the help page points at a public issue tracker (#40).
    const { message, detail } = folderProblem(new Error('quota exceeded somewhere odd'), 'klunk-dt')
    expect(message).toContain('klunk-dt')
    expect(message).toContain('Choose a folder')
    expect(message).not.toContain('quota exceeded')
    expect(detail).toBe('quota exceeded somewhere odd')
  })

  it('manages without a folder name, because the file dialog fails before there is one', () => {
    expect(folderProblem(new Error('boom')).message).toContain('that folder')
  })
})

describe('releaseImages', () => {
  it('revokes every URL and empties the map', () => {
    const index = emptyIndex()
    index.images.set('a.png', URL.createObjectURL(new Blob()))
    index.images.set('b.png', URL.createObjectURL(new Blob()))

    releaseImages(index)

    expect(revoked).toEqual(created)
    expect(index.images.size).toBe(0)
  })

  it('is safe to call twice', () => {
    const index = emptyIndex()
    index.images.set('a.png', URL.createObjectURL(new Blob()))

    releaseImages(index)
    releaseImages(index)

    expect(revoked).toHaveLength(1)
  })
})

/* ------------------------------------------------------------ writing a question */

function newQuestion(id: string, text = 'Explain the brief.'): Question {
  return { id, questionType: 'short_answer', questionText: text, marks: 4 }
}

describe('saveQuestion', () => {
  it('creates the bank when there is not one yet', async () => {
    const files = tree({})
    const { created } = await saveQuestion(
      dirHandle(files),
      'bank/design.json',
      newQuestion('design-sa-01'),
      { name: 'Design questions', syllabusId: 'nsw-hsc-design-technology' },
    )

    expect(created).toBe(true)
    expect(readJson(files, 'bank/design.json')).toEqual({
      formatVersion: '1',
      type: 'klunk_bank',
      name: 'Design questions',
      syllabusId: 'nsw-hsc-design-technology',
      questions: [newQuestion('design-sa-01')],
    })
  })

  it('adds to a bank without disturbing what is already in it', async () => {
    const existing: Bank = {
      formatVersion: '1',
      type: 'klunk_bank',
      name: 'Design questions',
      syllabusId: 'nsw-hsc-design-technology',
      questions: [newQuestion('design-sa-01'), newQuestion('design-sa-02')],
    }
    const files = tree({ 'bank/design.json': JSON.stringify(existing) })

    const { created } = await saveQuestion(
      dirHandle(files),
      'bank/design.json',
      newQuestion('design-sa-03'),
    )

    expect(created).toBe(false)
    const written = readJson(files, 'bank/design.json') as Bank
    expect(written.questions.map((q) => q.id)).toEqual([
      'design-sa-01',
      'design-sa-02',
      'design-sa-03',
    ])
    expect(written.name).toBe('Design questions')
    expect(written.syllabusId).toBe('nsw-hsc-design-technology')
  })

  it('replaces a question in place, keeping its position in the bank', async () => {
    const was = newQuestion('b', 'Old wording.')
    const existing: Bank = {
      formatVersion: '1',
      type: 'klunk_bank',
      questions: [newQuestion('a'), was, newQuestion('c')],
    }
    const files = tree({ 'bank/design.json': JSON.stringify(existing) })

    await saveQuestion(dirHandle(files), 'bank/design.json', newQuestion('b', 'New wording.'), {
      replacing: { id: 'b', asLoaded: was },
    })

    const written = readJson(files, 'bank/design.json') as Bank
    expect(written.questions.map((q) => q.id)).toEqual(['a', 'b', 'c'])
    expect(written.questions[1]?.questionText).toBe('New wording.')
  })

  // Two teachers, one bank on a shared drive. Both had it open at two
  // questions, so both were handed the same next free id.
  it('gives a new question a free id rather than overwriting the one that took it', async () => {
    const theirs = newQuestion('design-sa-03', 'Written by somebody else.')
    const existing: Bank = {
      formatVersion: '1',
      type: 'klunk_bank',
      questions: [newQuestion('design-sa-01'), newQuestion('design-sa-02'), theirs],
    }
    const files = tree({ 'bank/design.json': JSON.stringify(existing) })

    const written = await saveQuestion(
      dirHandle(files),
      'bank/design.json',
      newQuestion('design-sa-03', 'Written by me.'),
      // No `replacing`: this question is new.
    )

    expect(written.id).toBe('design-sa-04')
    expect(written.reassignedFrom).toBe('design-sa-03')

    const bank = readJson(files, 'bank/design.json') as Bank
    // Nobody lost anything: four questions, and theirs still reads as theirs.
    expect(bank.questions.map((q) => q.id)).toEqual([
      'design-sa-01',
      'design-sa-02',
      'design-sa-03',
      'design-sa-04',
    ])
    expect(bank.questions[2]).toEqual(theirs)
    expect(bank.questions[3]?.questionText).toBe('Written by me.')
  })

  it('says when an edit landed on a question somebody else had changed', async () => {
    const asLoaded = newQuestion('b', 'What I opened.')
    const existing: Bank = {
      formatVersion: '1',
      type: 'klunk_bank',
      questions: [newQuestion('b', 'What somebody else saved while I was typing.')],
    }
    const files = tree({ 'bank/design.json': JSON.stringify(existing) })

    const written = await saveQuestion(
      dirHandle(files),
      'bank/design.json',
      newQuestion('b', 'What I saved.'),
      { replacing: { id: 'b', asLoaded } },
    )

    expect(written.overwroteChanges).toBe(true)
    // Still last-write-wins, but no longer silently.
    expect((readJson(files, 'bank/design.json') as Bank).questions[0]?.questionText).toBe(
      'What I saved.',
    )
  })

  it('says nothing unusual when an edit lands on the question it was opened from', async () => {
    const asLoaded = newQuestion('b', 'Untouched.')
    const files = tree({
      'bank/design.json': JSON.stringify({
        formatVersion: '1',
        type: 'klunk_bank',
        questions: [asLoaded],
      }),
    })

    const written = await saveQuestion(
      dirHandle(files),
      'bank/design.json',
      newQuestion('b', 'Edited.'),
      { replacing: { id: 'b', asLoaded } },
    )

    expect(written.overwroteChanges).toBeUndefined()
    expect(written.reassignedFrom).toBeUndefined()
    expect(written.id).toBe('b')
  })

  it('adds an edited question back when it has gone from the bank', async () => {
    // Somebody deleted it while it was open. The teacher meant to keep it.
    const files = tree({
      'bank/design.json': JSON.stringify({
        formatVersion: '1',
        type: 'klunk_bank',
        questions: [newQuestion('a')],
      }),
    })

    await saveQuestion(dirHandle(files), 'bank/design.json', newQuestion('b', 'Still wanted.'), {
      replacing: { id: 'b', asLoaded: newQuestion('b') },
    })

    const bank = readJson(files, 'bank/design.json') as Bank
    expect(bank.questions.map((q) => q.id)).toEqual(['a', 'b'])
  })

  it('reads the bank from disk rather than trusting a stale copy', async () => {
    // Two saves in a row through separate handles: the second must see the
    // first, which it only does by re-reading.
    const files = tree({})
    await saveQuestion(dirHandle(files), 'bank/design.json', newQuestion('a'))
    await saveQuestion(dirHandle(files), 'bank/design.json', newQuestion('b'))

    const written = readJson(files, 'bank/design.json') as Bank
    expect(written.questions.map((q) => q.id)).toEqual(['a', 'b'])
  })

  it('refuses to write over a file that is not a bank', async () => {
    // Typing an existing paper's name into the "new bank" box would otherwise
    // destroy the paper.
    const paper: Paper = {
      formatVersion: '1',
      type: 'klunk_paper',
      id: 'trial',
      title: 'Trial HSC Examination',
      sections: [],
    }
    const files = tree({ 'papers/trial.json': JSON.stringify(paper) })

    await expect(
      saveQuestion(dirHandle(files), 'papers/trial.json', newQuestion('a')),
    ).rejects.toThrow('not a question bank')
    expect(readJson(files, 'papers/trial.json')).toEqual(paper)
  })
})

describe('copyFileInto', () => {
  it('writes the image and reports the name it used', async () => {
    const files = tree({})
    const name = await copyFileInto(
      dirHandle(files),
      'bank/stimulus',
      'handle.png',
      new Blob(['first']),
    )

    expect(name).toBe('handle.png')
    expect(read(files, 'bank/stimulus/handle.png')).toBeInstanceOf(Blob)
  })

  it('never replaces an image already there', async () => {
    // Two teachers, two photographs, both called handle.png. Overwriting would
    // change a question nobody was editing.
    const dir = tree({ 'bank/stimulus/handle.png': 'the first one' })
    const handle = dirHandle(dir)

    expect(await copyFileInto(handle, 'bank/stimulus', 'handle.png', new Blob(['second']))).toBe(
      'handle-1.png',
    )
    expect(await copyFileInto(handle, 'bank/stimulus', 'handle.png', new Blob(['third']))).toBe(
      'handle-2.png',
    )
    expect(read(dir, 'bank/stimulus/handle.png')).toBe('the first one')
  })
})

describe('writeChosenPictures (#212)', () => {
  const base = newQuestion('a')

  it('copies a chosen picture beside the bank and points the question at the copy', async () => {
    const files = tree({ 'bank/stimulus/handle.png': 'somebody else' })
    const question: Question = {
      ...base,
      stimulus: [{ kind: 'image', file: 'stimulus/handle.png', alt: 'A handle' }],
      config: {
        parts: [
          {
            label: 'a',
            text: 'Name it.',
            marks: 1,
            stimulus: [{ kind: 'image', file: 'stimulus/grip.png' }],
          },
        ],
      },
    }

    const written = await writeChosenPictures(dirHandle(files), 'bank/trial.json', question, {
      'stimulus/handle.png': new File(['mine'], 'handle.png'),
      'stimulus/grip.png': new File(['grip'], 'grip.png'),
    })

    expect(written.stimulus).toEqual([
      { kind: 'image', file: 'stimulus/handle-1.png', alt: 'A handle' },
    ])
    expect(written.config?.parts?.[0]?.stimulus).toEqual([
      { kind: 'image', file: 'stimulus/grip.png' },
    ])
    expect(read(files, 'bank/stimulus/handle.png')).toBe('somebody else')
    expect(read(files, 'bank/stimulus/handle-1.png')).toBeInstanceOf(Blob)
  })

  it('leaves a picture already in the folder alone', async () => {
    const files = tree({})
    const question: Question = {
      ...base,
      stimulus: [{ kind: 'image', file: 'stimulus/old.png' }],
    }
    expect(await writeChosenPictures(dirHandle(files), 'bank/trial.json', question, {})).toBe(
      question,
    )
    expect(read(files, 'bank/stimulus')).toBeUndefined()
  })
})

describe('copyFileIntoUnlessThere', () => {
  it('copies a paper in and says it wrote one', async () => {
    const files = tree({})
    const written = await copyFileIntoUnlessThere(
      dirHandle(files),
      'source',
      new File(['the 2019 paper'], '2019 hsc paper.pdf'),
    )

    // The space is gone because a filename becomes part of a path.
    expect(written).toEqual({ name: '2019-hsc-paper.pdf', wrote: true })
    expect(read(files, 'source/2019-hsc-paper.pdf')).toBeInstanceOf(Blob)
  })

  it('leaves the same download alone the second time', async () => {
    // The case this exists for: a teacher comes back to the paper they already
    // read, to take its marking guide. `copyFileInto` would leave 2019-1.pdf.
    const files = tree({ 'source/2019.pdf': 'the 2019 paper' })
    const handle = dirHandle(files)

    expect(
      await copyFileIntoUnlessThere(handle, 'source', new File(['the 2019 paper'], '2019.pdf')),
    ).toEqual({ name: '2019.pdf', wrote: false })
    expect(read(files, 'source/2019.pdf')).toBe('the 2019 paper')
    expect([...(read(files, 'source') as Map<string, unknown>).keys()]).toEqual(['2019.pdf'])
  })

  it('keeps both when the name is shared but the file is not', async () => {
    // Two subjects each downloading `paper.pdf` is the case `copyFileInto`
    // refuses to overwrite for, and that refusal still has to hold here.
    const files = tree({ 'source/paper.pdf': 'design and technology' })
    const handle = dirHandle(files)

    expect(
      await copyFileIntoUnlessThere(handle, 'source', new File(['textiles'], 'paper.pdf')),
    ).toEqual({ name: 'paper-1.pdf', wrote: true })
    expect(read(files, 'source/paper.pdf')).toBe('design and technology')
  })
})

/* ------------------------------------------ which subject a question belongs to */

/**
 * Two banks that both use `HSC-01`, because both NSW models do.
 *
 * The generator numbers topics from one within each course, so Design and
 * Technology's first HSC topic and Textiles' first HSC topic have the same id
 * and always will. A folder holding both models — which `../klunk-content` does
 * — therefore cannot tell the two apart from a topic id alone.
 */
function twoSubjects(): ContentIndex {
  const bank = (name: string, syllabusId: string | undefined, ids: string[]): Loaded<Bank> => ({
    path: `bank/${name}.json`,
    data: {
      formatVersion: '1',
      type: 'klunk_bank',
      ...(syllabusId === undefined ? {} : { syllabusId }),
      questions: ids.map((id) => ({
        id,
        questionType: 'short_answer' as const,
        questionText: `Question ${id}`,
        marks: 4,
        syllabus: { topicIds: ['HSC-01'] },
      })),
    },
  })

  return {
    ...emptyIndex(),
    banks: [
      bank('design', 'nsw-hsc-design-technology', ['dt-1']),
      bank('textiles', 'nsw-hsc-textiles-and-design', ['tex-1']),
      bank('loose', undefined, ['loose-1']),
    ],
  }
}

describe('allQuestions', () => {
  it('resolves each question to a syllabus from its bank', () => {
    const found = allQuestions(twoSubjects())
    expect(found.map((r) => [r.question.id, r.syllabusId])).toEqual([
      ['dt-1', 'nsw-hsc-design-technology'],
      ['tex-1', 'nsw-hsc-textiles-and-design'],
      ['loose-1', undefined],
    ])
  })

  it('lets a question override its bank', () => {
    const index = twoSubjects()
    const first = index.banks[0]!.data.questions[0]!
    first.syllabus = { syllabusId: 'nsw-hsc-textiles-and-design', topicIds: ['HSC-01'] }
    expect(allQuestions(index)[0]!.syllabusId).toBe('nsw-hsc-textiles-and-design')
  })
})

describe('inSyllabus', () => {
  it('separates two subjects that share a topic id', () => {
    const found = allQuestions(twoSubjects())
    const tagged = (id: string) =>
      found
        .filter((r) => (r.question.syllabus?.topicIds ?? []).includes('HSC-01'))
        .filter((r) => inSyllabus(r, id))
        .map((r) => r.question.id)

    expect(tagged('nsw-hsc-design-technology')).toEqual(['dt-1', 'loose-1'])
    expect(tagged('nsw-hsc-textiles-and-design')).toEqual(['tex-1', 'loose-1'])
  })

  it('keeps a question that names no syllabus, since nothing rules it out', () => {
    const loose = allQuestions(twoSubjects())[2]!
    expect(inSyllabus(loose, 'nsw-hsc-design-technology')).toBe(true)
    expect(inSyllabus(loose, 'anything-at-all')).toBe(true)
  })
})

describe('inCourse', () => {
  const ref = (courseId?: string): QuestionRef => ({
    question: {
      id: 'q1',
      questionType: 'short_answer',
      questionText: 'Q',
      marks: 1,
      syllabus: { topicIds: ['Y9-01'], ...(courseId ? { courseId } : {}) },
    },
    file: 'bank/science.json',
  })

  it('separates two years of one subject', () => {
    expect(inCourse(ref('y9'), 'y9')).toBe(true)
    expect(inCourse(ref('y10'), 'y9')).toBe(false)
  })

  it('keeps a question that names no course, on the same terms as inSyllabus', () => {
    // A bank carries a default syllabus and cannot carry a default course, so a
    // question is the only thing that can say, and most say nothing. Holding
    // them all out would empty the rail for every bank written before #49.
    expect(inCourse(ref(), 'y9')).toBe(true)
    expect(inCourse(ref(), 'anything-at-all')).toBe(true)
  })
})

/**
 * The write nobody can undo.
 *
 * A paper's file is named from its title, every new paper starts with the same
 * default title, and papers are in no history: whatever a save replaces is gone.
 */
describe('savePaper', () => {
  const paperNamed = (id: string, title: string): Paper => ({
    formatVersion: '1',
    type: 'klunk_paper',
    id,
    title,
    profileId: 'nsw-hsc-design-technology',
    sections: [{ profileSectionId: 'I', refs: [`bank/design.json#${id}`] }],
  })

  it('writes a paper whose file is not there yet', async () => {
    const files = tree({})
    const { path } = await savePaper(dirHandle(files), paperNamed('trial', 'Trial'))

    expect(path).toBe('papers/trial.json')
    expect(readJson(files, 'papers/trial.json')).toEqual(paperNamed('trial', 'Trial'))
  })

  it('refuses to write over a paper it was not opened from, and names it', async () => {
    const theirs = paperNamed('trial-hsc-examination', 'Trial HSC Examination')
    const files = tree({ 'papers/trial-hsc-examination.json': JSON.stringify(theirs) })

    await expect(
      savePaper(dirHandle(files), paperNamed('trial-hsc-examination', 'Trial HSC Examination')),
    ).rejects.toThrow(/already there and holds "Trial HSC Examination"/)

    // The point of the test: the finished paper is untouched.
    expect(readJson(files, 'papers/trial-hsc-examination.json')).toEqual(theirs)
  })

  it('writes when the caller says this paper is the one in that file', async () => {
    const files = tree({
      'papers/trial.json': JSON.stringify(paperNamed('trial', 'Trial')),
    })
    const edited = { ...paperNamed('trial', 'Trial'), status: 'final' as const }

    await savePaper(dirHandle(files), edited, { replacing: true })
    expect(readJson(files, 'papers/trial.json')).toEqual(edited)
  })

  it('refuses a file that is there and is not a paper', async () => {
    const files = tree({ 'papers/trial.json': JSON.stringify({ type: 'klunk_bank' }) })

    await expect(savePaper(dirHandle(files), paperNamed('trial', 'Trial'))).rejects.toThrow(
      /is not a paper/,
    )
  })

  // The other teacher on the shared drive, who saved between this paper being
  // started and this save being pressed. The last scan does not know about it,
  // so the check has to read the folder.
  it('catches a file that appeared after the last scan', async () => {
    const files = tree({})
    const dir = dirHandle(files)
    await savePaper(dir, paperNamed('trial', 'Mine'))

    files.delete('papers')
    const theirs = paperNamed('trial', 'Theirs')
    const appeared = tree({ 'papers/trial.json': JSON.stringify(theirs) })
    for (const [name, node] of appeared) files.set(name, node)

    await expect(savePaper(dir, paperNamed('trial', 'Mine'))).rejects.toThrow(/holds "Theirs"/)
  })
})

// #132: a profile read from a subfolder was saved as a second copy at the
// root, leaving two files with one id and the edit on the one not being read.
describe('saveProfile', () => {
  const profileNamed = (id: string, name: string): Profile =>
    ({
      formatVersion: '1',
      type: 'klunk_profile',
      id,
      name,
      paper: { totalMarks: 10, sections: [{ id: 'I', name: 'Section I', marks: 10 }] },
    }) as unknown as Profile

  it('writes a new profile to profiles/ at the root', async () => {
    const files = tree({})
    const { path } = await saveProfile(dirHandle(files), profileNamed('ct', 'CT'))

    expect(path).toBe('profiles/ct.json')
    expect(readJson(files, 'profiles/ct.json')).toEqual(profileNamed('ct', 'CT'))
  })

  it('rewrites the file an edited profile was read from, wherever it is', async () => {
    const files = tree({
      'klunk/profiles/ct-practice.json': JSON.stringify(profileNamed('ct-practice', 'Old')),
    })
    const edited = profileNamed('ct-practice', 'New')

    const { path } = await saveProfile(dirHandle(files), edited, {
      replacingId: 'ct-practice',
      path: 'klunk/profiles/ct-practice.json',
    })

    expect(path).toBe('klunk/profiles/ct-practice.json')
    expect(readJson(files, 'klunk/profiles/ct-practice.json')).toEqual(edited)
    // The point of the test: no second copy at the root.
    expect(files.has('profiles')).toBe(false)
  })

  it('still refuses an id another profile beside it already holds', async () => {
    const theirs = profileNamed('other', 'Theirs')
    const files = tree({
      'klunk/profiles/mine.json': JSON.stringify(profileNamed('mine', 'Mine')),
      'klunk/profiles/other.json': JSON.stringify(theirs),
    })

    await expect(
      saveProfile(dirHandle(files), profileNamed('other', 'Mine'), {
        replacingId: 'mine',
        path: 'klunk/profiles/mine.json',
      }),
    ).rejects.toThrow(/holds another paper structure, "Theirs"/)
    expect(readJson(files, 'klunk/profiles/other.json')).toEqual(theirs)
  })
})

describe('profilePath', () => {
  it('puts a profile read from nowhere in profiles/ at the root', () => {
    expect(profilePath('ct')).toBe('profiles/ct.json')
  })

  it('keeps a renamed profile beside the file it was read from', () => {
    expect(profilePath('ct-2', 'klunk/profiles/ct.json')).toBe('klunk/profiles/ct-2.json')
  })

  it('keeps a profile read from the folder root at the root', () => {
    expect(profilePath('ct', 'ct.json')).toBe('ct.json')
  })
})

/**
 * The other write nobody can undo, and the worse of the two.
 *
 * A save that goes to the wrong file destroys work whoever wrote it still has
 * open; a delete that goes to the wrong file destroys work nobody has. So every
 * refusal here is checked for what it left on disk, not only for its message.
 */
describe('deletePaper', () => {
  const paperNamed = (id: string, title: string): Paper => ({
    formatVersion: '1',
    type: 'klunk_paper',
    id,
    title,
    profileId: 'nsw-hsc-design-technology',
    sections: [{ profileSectionId: 'I', refs: [`bank/design.json#${id}`] }],
  })

  it('deletes the paper, and leaves the rest of the folder alone', async () => {
    const mine = paperNamed('trial', 'Trial')
    const files = tree({
      'papers/trial.json': JSON.stringify(mine),
      'papers/yearly.json': JSON.stringify(paperNamed('yearly', 'Yearly')),
      'bank/design.json': JSON.stringify({ type: 'klunk_bank', questions: [] }),
    })

    const { path } = await deletePaper(dirHandle(files), mine)

    expect(path).toBe('papers/trial.json')
    expect(read(files, 'papers/trial.json')).toBeUndefined()
    expect(read(files, 'papers/yearly.json')).toBeDefined()
    expect(read(files, 'bank/design.json')).toBeDefined()
  })

  // The other teacher on the shared drive, who saved a different paper to this
  // path between the scan the click came from and the click.
  it('refuses when the file now holds a different paper, and names both', async () => {
    const theirs = paperNamed('trial', 'Theirs')
    const files = tree({ 'papers/trial.json': JSON.stringify(theirs) })

    await expect(deletePaper(dirHandle(files), paperNamed('trial', 'Mine'))).rejects.toThrow(
      /now holds "Theirs" rather than "Mine"/,
    )
    expect(readJson(files, 'papers/trial.json')).toEqual(theirs)
  })

  it('refuses a file that is not a paper', async () => {
    const files = tree({ 'papers/trial.json': JSON.stringify({ type: 'klunk_bank' }) })

    await expect(deletePaper(dirHandle(files), paperNamed('trial', 'Trial'))).rejects.toThrow(
      /is not a paper/,
    )
    expect(read(files, 'papers/trial.json')).toBeDefined()
  })

  it('says so when the file has already gone', async () => {
    const files = tree({ 'bank/design.json': '{}' })

    await expect(deletePaper(dirHandle(files), paperNamed('trial', 'Trial'))).rejects.toThrow(
      /no longer in this folder/,
    )
  })
})

describe('safeFilename', () => {
  it('reduces anything a chooser hands over to a plain filename', () => {
    expect(safeFilename('C:\\Users\\Aaron\\bench photo.JPG')).toBe('bench-photo.JPG')
    expect(safeFilename('../../etc/passwd')).toBe('passwd')
    expect(safeFilename('!!!')).toBe('file')
  })
})

describe('joinPath', () => {
  it('resolves a stimulus path against its bank', () => {
    expect(joinPath('bank/design.json', 'stimulus/handle.png')).toBe('bank/stimulus/handle.png')
  })

  it('walks out of the bank folder', () => {
    expect(joinPath('bank/hsc/design.json', '../shared/logo.png')).toBe('bank/shared/logo.png')
  })

  it('treats a leading slash as folder-relative, not filesystem-absolute', () => {
    expect(joinPath('bank/design.json', '/stimulus/handle.png')).toBe('stimulus/handle.png')
  })
})

/* ------------------------------------------------- remembering subject folders */

/**
 * A folder handle that knows only its own identity.
 *
 * `isSameEntry` is the only thing that identifies a directory handle: it
 * carries no path, and two subjects' folders can perfectly well both be called
 * `bank` or `HSC`. Naming them the same here is the point of the test.
 */
function folderHandle(id: string, name = id): FileSystemDirectoryHandle {
  const handle = {
    kind: 'directory',
    name,
    id,
    isSameEntry: async (other: FileSystemHandle) => (other as unknown as { id?: string }).id === id,
  }
  return handle as unknown as FileSystemDirectoryHandle
}

const names = (list: FileSystemDirectoryHandle[]) =>
  list.map((h) => (h as unknown as { id: string }).id)

describe('mergeFolder', () => {
  it('puts the folder just used at the front, so the switcher reads by recency', async () => {
    const dt = folderHandle('dt')
    const textiles = folderHandle('textiles')
    expect(names(await mergeFolder([dt], textiles))).toEqual(['textiles', 'dt'])
  })

  it('does not remember the same folder twice when it is picked again', async () => {
    const dt = folderHandle('dt')
    const textiles = folderHandle('textiles')
    const merged = await mergeFolder([dt, textiles], folderHandle('dt'))
    expect(names(merged)).toEqual(['dt', 'textiles'])
  })

  it('tells two folders apart when they have the same name', async () => {
    // Realistic: a teacher keeps `HSC` inside each subject's Teams folder. Going
    // by name would silently drop one subject the first time the other opened.
    const a = folderHandle('dt-hsc', 'HSC')
    const b = folderHandle('textiles-hsc', 'HSC')
    expect(names(await mergeFolder([a], b))).toEqual(['textiles-hsc', 'dt-hsc'])
  })

  it('keeps the freshly granted handle rather than the stored one', async () => {
    // The stored handle is a structured clone from IndexedDB and its permission
    // may have lapsed; the one just returned by the picker is known good.
    const stored = folderHandle('dt')
    const fresh = folderHandle('dt')
    const merged = await mergeFolder([stored], fresh)
    expect(merged[0]).toBe(fresh)
  })

  it('stops remembering the oldest once the list is full', async () => {
    const existing = ['a', 'b', 'c'].map((id) => folderHandle(id))
    expect(names(await mergeFolder(existing, folderHandle('d'), 3))).toEqual(['d', 'a', 'b'])
  })

  it('survives a handle that cannot answer whether it is the same entry', async () => {
    // A handle for a folder on a drive that has been unplugged. It must not take
    // the whole switcher down with it.
    const broken = {
      kind: 'directory',
      name: 'gone',
      id: 'gone',
      isSameEntry: async () => {
        throw new DOMException('no such entry', 'NotFoundError')
      },
    } as unknown as FileSystemDirectoryHandle
    expect(names(await mergeFolder([broken], folderHandle('dt')))).toEqual(['dt', 'gone'])
  })
})

describe('folder settings (#137)', () => {
  const settings = (fields: Record<string, unknown>) =>
    JSON.stringify({ formatVersion: '1', type: 'klunk_settings', ...fields })

  it('reads settings.json at the root', async () => {
    const index = await scanFolder(
      dirHandle(tree({ 'settings.json': settings({ name: ' Computing Technology ' }) }), 'klunk'),
    )
    expect(index.settings).toEqual({
      formatVersion: '1',
      type: 'klunk_settings',
      name: 'Computing Technology',
    })
    expect(index.problems).toEqual([])
  })

  it('ignores a settings file in a subfolder, which belongs to that folder and not this one', async () => {
    const index = await scanFolder(
      dirHandle(
        tree({ 'computing_technology/klunk/settings.json': settings({ name: 'Computing' }) }),
        'subjects',
      ),
    )
    expect(index.settings).toBeNull()
    expect(index.problems).toEqual([])
  })

  it("reports a settings.json at the root that is not Klunk's, or will not read", async () => {
    const foreign = await scanFolder(dirHandle(tree({ 'settings.json': '{"theme":"dark"}' })))
    expect(foreign.settings).toBeNull()
    expect(foreign.problems.map((p) => p.path)).toEqual(['settings.json'])

    const broken = await scanFolder(dirHandle(tree({ 'settings.json': '{ name: ' })))
    expect(broken.problems.map((p) => p.path)).toEqual(['settings.json'])
  })

  it('refuses the whole file when a field is not text, rather than quietly dropping it', () => {
    expect(typeof readSettings({ type: 'klunk_settings', name: 7 })).toBe('string')
    expect(readSettings({ type: 'klunk_settings', name: '  ' })).toEqual({
      formatVersion: '1',
      type: 'klunk_settings',
    })
  })

  it('names a folder by its settings, else by its directory', () => {
    const handle = dirHandle(tree({}), 'klunk')
    expect(folderLabel(handle, null)).toBe('klunk')
    expect(folderLabel(handle, { formatVersion: '1', type: 'klunk_settings' })).toBe('klunk')
    expect(
      folderLabel(handle, { formatVersion: '1', type: 'klunk_settings', name: 'Textiles' }),
    ).toBe('Textiles')
  })

  it("writes settings.json at the root, and will not replace one that is not Klunk's", async () => {
    const files = tree({})
    await saveSettings(dirHandle(files), {
      formatVersion: '1',
      type: 'klunk_settings',
      defaultBank: 'bank/y9.json',
    })
    expect(readJson(files, 'settings.json')).toEqual({
      formatVersion: '1',
      type: 'klunk_settings',
      defaultBank: 'bank/y9.json',
    })

    const other = tree({ 'settings.json': '{"theme":"dark"}' })
    await expect(
      saveSettings(dirHandle(other), { formatVersion: '1', type: 'klunk_settings', name: 'X' }),
    ).rejects.toThrow('is not Klunk')
    expect(readJson(other, 'settings.json')).toEqual({ theme: 'dark' })
  })

  it('will not replace a settings.json that does not read as JSON, or reads as null', async () => {
    for (const text of ['theme = "dark"\n', 'null', '']) {
      const other = tree({ 'settings.json': text })
      await expect(
        saveSettings(dirHandle(other), { formatVersion: '1', type: 'klunk_settings', name: 'X' }),
      ).rejects.toThrow('is not Klunk')
      expect(other.get('settings.json')).toBe(text)
    }
  })

  it('will not write over a settings.json it cannot read', async () => {
    const files = tree({ 'settings.json': settings({ name: 'Textiles' }) })
    const locked = {
      ...dirHandle(files),
      getFileHandle: async () => {
        throw new DOMException('locked by another program', 'NotReadableError')
      },
    } as unknown as FileSystemDirectoryHandle
    await expect(
      saveSettings(locked, { formatVersion: '1', type: 'klunk_settings', name: 'X' }),
    ).rejects.toThrow('could not be read')
    expect(readJson(files, 'settings.json')).toMatchObject({ name: 'Textiles' })
  })
})

describe('permissionOf (#271)', () => {
  // A school-managed Chrome profile was seen to leave queryPermission
  // unanswered for every remembered folder, and startup waited on it for good.
  // A fake that always answers cannot see that, so this one never does.
  const silent = {
    queryPermission: () => new Promise<PermissionState>(() => undefined),
  } as unknown as FileSystemHandle

  it('gives up on a browser that never answers, and calls it prompt', async () => {
    expect(await permissionOf(silent, 20)).toBe('prompt')
  })

  it('still reports an answer that does come', async () => {
    const granted = {
      queryPermission: async () => 'granted' as PermissionState,
    } as unknown as FileSystemHandle
    expect(await permissionOf(granted, 20)).toBe('granted')
  })

  it('treats a refusal to answer as prompt rather than throwing', async () => {
    const broken = {
      queryPermission: async () => {
        throw new DOMException('nope', 'SecurityError')
      },
    } as unknown as FileSystemHandle
    expect(await permissionOf(broken, 20)).toBe('prompt')
  })
})

describe('a remembered folder the browser will not answer about (#275)', () => {
  // The same Chrome profile as #271, once startup was past it. Every call on a
  // stored handle went unanswered: queryPermission, requestPermission and
  // isSameEntry. Deleting the site's data cured it, so the handles had gone bad.
  // These fakes never answer, which is the case a fake that answers cannot see.
  const never = <T>() => new Promise<T>(() => undefined)
  const dead = {
    kind: 'directory',
    name: 'klunk',
    id: 'dead',
    queryPermission: () => never<PermissionState>(),
    requestPermission: () => never<PermissionState>(),
    isSameEntry: () => never<boolean>(),
  } as unknown as FileSystemDirectoryHandle

  afterEach(() => {
    vi.useRealTimers()
  })

  it('is told apart from a folder that answers', async () => {
    expect(await probe(dead, 20)).toBeNull()
    const live = {
      queryPermission: async () => 'prompt' as PermissionState,
    } as unknown as FileSystemHandle
    expect(await probe(live, 20)).toBe('prompt')
  })

  it('is not the same as anything, rather than holding the comparison for good', async () => {
    expect(await isSame(dead, folderHandle('dt'), 20)).toBe(false)
  })

  it('lets a folder be added alongside it, in one wait however many there are', async () => {
    // Adding a folder compared it with every stored one, so a bad stored handle
    // stopped the folder just picked from ever loading.
    vi.useFakeTimers()
    const merging = mergeFolder(
      [dead, { ...dead, id: 'dead2' } as FileSystemDirectoryHandle, dead],
      folderHandle('dt'),
    )
    await vi.advanceTimersByTimeAsync(PERMISSION_WAIT_MS)
    expect(names(await merging)).toEqual(['dt', 'dead', 'dead2', 'dead'])
  })

  it('is refused when clicked rather than asked, since asking would hang', async () => {
    vi.useFakeTimers()
    const opening = openFolder(dead)
    const caught = opening.catch((err: unknown) => err)
    await vi.advanceTimersByTimeAsync(PERMISSION_WAIT_MS)
    const err = await caught
    expect(folderIsSilent(err)).toBe(true)
    expect(folderProblem(err, 'Maths').message).toContain('Forget folders that do not answer')
  })
})
