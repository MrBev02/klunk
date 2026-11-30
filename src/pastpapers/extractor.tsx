/**
 * Filling a bank from a past paper, one review at a time.
 *
 * The reading is done by `extract.ts` and `guide.ts` and the mapping by
 * `adopt.ts`. What this adds is the part the issue insisted on: **nothing is
 * saved until a teacher has looked at it.** A mis-parsed question that reaches a
 * bank quietly is found in the exam room, so every question is on screen with
 * what the readers noticed about it.
 *
 * What is held back is narrower since #105. Only a question a bank file could
 * not hold at all goes to the editor instead; one that is merely half read
 * saves, carries a `needs-finishing` mark, and is named on any paper it reaches.
 * A paper with no marking guide used to lose every objective question on it,
 * because Klunk had nowhere to put "nobody has read the answer yet".
 *
 * The papers are offered from the teacher's own folder, and since #61 from
 * anywhere on this computer as well. Only the first was true before, on the
 * argument that a paper is downloaded into the content folder anyway, which
 * holds for a paper already there and says nothing about one that is not: a
 * folder with no PDFs in it was told to go to Finder, move the file and reload,
 * which is an instruction standing where a control belongs. That is #57's
 * lesson arriving on the tab beside the one #57 fixed.
 *
 * The paper and the marking guide are one box each, and every route in is on
 * the box: drag it on, click it to open the picker, or take one of the folder's
 * own from the list underneath. Three things were wrong with the pair of selects
 * that came before. The controls carried no `input` class and sat in a `grid2`
 * that is in no stylesheet, so the panel had never been laid out at all and the
 * examination name was cut off in its box. One drop target covered both slots
 * and filled them in the order the files happened to arrive, which decides which
 * document is the paper by something a teacher cannot see before letting go. And
 * the list stayed on screen reading "Choose a PDF…" beside a paper that was
 * already loaded, where the filename is the only thing that says what will be
 * read.
 *
 * A paper chosen from this computer is **copied into `source/`**, and this is
 * where the two screens part company. The syllabus reader reads a picked
 * document where it lies and does not copy it in, because the model is the
 * artefact it writes and the document is done with afterwards. A past paper is
 * never done with: a teacher comes back to it for the marking guide, for a
 * second bank, or to check a question against the page it was read from. So it
 * becomes an ordinary file of the folder at the moment it is chosen, and
 * everything after that point treats it as one.
 */

import { useMemo, useState } from 'preact/hooks'
import { adoptPaper, applyMarking, withKept, type Adopted } from './adopt'
import type { Editing } from '../questions/editor'
import { moveOwner, type Moved } from '../questions/moved'
import type { PageText } from '../documents/page'
import { NotAPaperError, stampSource, type ExtractedQuestion } from './extract'
import {
  MathematicsPaperError,
  PAPER_FORMAT_DESCRIPTIONS,
  readPastPaper,
  type PaperFormat,
} from './paperformats'
import { courseChoices, profilesFor } from '../ai/factory'
import {
  bankPathFault,
  CheckList,
  CopyButton,
  DocumentOptions,
  Field,
  normaliseBankPath,
  startingBank,
  DraftJumps,
  draftAnchor,
} from '../shared/fields'
import { groupFor, historyOf, type DocumentNote } from '../folder/manifest'
import { applyGuide, NotAGuideError } from './guide'
import {
  GUIDE_FORMAT_DESCRIPTIONS,
  MathematicsGuideError,
  readMarkingGuide,
  type GuideFormat,
} from './guideformats'
import { readMarking } from '../ai/guideingest'
import { buildGuidePrompt } from '../ai/guideprompt'
import { choicePictureWarning, ingestQuestions, pictureWarning, type Draft } from '../ai/ingest'
import { markingFromGuide, skeletonFor, type MarkingSkeleton } from './marking'
import { buildPaperPrompt } from '../ai/paperprompt'
import { cutOut, picturesFor, type Cutout } from '../documents/pdfimage'
import { wordPicturesFor, type WordPicture } from './wordpictures'
import { importedPaper, importedPaperId, importedTitle } from './importedpaper'
import { hasMarkup } from '../shared/richtext'
import { openPdf, pagesFromDocument, readPdf } from '../documents/pdftext'
import { QuestionDetail, useChosenImages } from '../questions/question'
import { OwnerSelect, type Owner } from '../questions/owner'
import { optionLetter } from '../papers/paper'
import { hasNoText } from '../documents/textlayer'
import {
  copyFileInto,
  copyFileIntoUnlessThere,
  joinPath,
  questionIds,
  readBytes,
  rememberDocument,
  savePaper,
  saveQuestion,
  writeChosenPictures,
  type ChosenPictures,
  type ContentIndex,
} from '../folder/storage'
import {
  QUESTION_TYPE_LABELS,
  placeStimulus,
  questionLabelSource,
  stimulusList,
  type DocumentPurpose,
  type Manifest,
  type Profile,
  type Question,
} from '../shared/types'
import { Inline } from '../shared/richtextview'
import {
  blocksSaving,
  cleanPaper,
  cleanQuestion,
  recheckQuestion,
  suggestQuestionId,
  validateQuestion,
} from '../shared/validate'

/**
 * NESA was BOSTES until the end of 2016, and a copyright line naming the wrong
 * body is worse than useless: this is the field that decides where a paper
 * holding the question may go.
 */
function copyrightFor(year: number | undefined): string {
  if (year !== undefined && year <= 2016) {
    return 'Board of Studies, Teaching and Educational Standards NSW'
  }
  return 'NSW Education Standards Authority'
}

/** What a screen reader is told a cut-out picture is. */
function altFor(question: Question): string {
  const which = question.source?.questionNumber ?? question.id
  const year = question.source?.year
  return year === undefined
    ? `Picture from question ${which} of the paper`
    : `Picture from question ${which} of the ${year} paper`
}

/**
 * A transcribed draft, in the shape the review below already understands.
 *
 * `Adopted` and `Draft` are the same thing arrived at two ways, so the whole
 * review, discard, edit and save path is reused rather than written twice. What
 * a transcription has none of is pictures and pages: a crop is cut from where
 * the text is not, and a scan has no text anywhere, so `findPictures` has
 * nothing to bound a band with (#89).
 */
function asAdopted(draft: Draft): Adopted {
  return {
    question: draft.question,
    pictures: [],
    pages: [],
    notes: draft.repairs,
    faults: draft.faults,
  }
}

/**
 * A transcribed question with the pictures in its row of the Word paper (#207).
 *
 * Kept where the reply described a picture, which is one the model could not
 * transcribe. Offered dropped where it did not, since a picture it read as a
 * formula is already in the text, and a pasted screenshot of a formula cannot
 * be told from a diagram by anything in the file. Where one is found, the
 * warning that nobody will find it is taken back.
 *
 * A picture beside an option's letter is offered as that option (#238), kept by
 * the same rule: where the reply said the option is a picture. Support 6 of the
 * Year 8 Term 2 task letters four formulas pasted as pictures, which the reply
 * types, and Beyond 3 four drawn shapes, which it cannot.
 */
function withWordPictures(
  item: Adopted,
  draft: Pick<Draft, 'pictureNote' | 'choicePictures'>,
  offered: WordPicture[],
): Adopted {
  if (offered.length === 0) return item
  const note = draft.pictureNote
  const options = holdsChoices(item.question) ? (item.question.config?.choices?.length ?? 0) : 0
  const described = new Map((draft.choicePictures ?? []).map((c) => [c.choice, c.note]))
  const pictures: Adopted['pictures'] = offered.map((cutout) =>
    cutout.choice !== undefined && cutout.choice < options
      ? { cutout, keep: described.has(cutout.choice), at: null, choice: cutout.choice }
      : { cutout, keep: note !== undefined, at: null },
  )
  let faults = item.faults
  const notes = [...item.notes]
  if (note !== undefined && pictures.some((p) => p.choice === undefined)) {
    faults = faults.filter((f) => f.message !== pictureWarning(note))
    notes.push(`Check the picture is the one the AI described: ${note}`)
  }
  for (const [choice, said] of described) {
    if (!pictures.some((p) => p.choice === choice)) continue
    faults = faults.filter((f) => f.message !== choicePictureWarning(choice, said))
    notes.push(`Check option ${optionLetter(choice)} is the picture the AI described: ${said}`)
  }
  return { ...item, pictures, faults, notes }
}

/** The number a transcribed question was printed with, where it is a plain number. */
function printedNumber(question: Question): number | undefined {
  const printed = question.source?.questionNumber?.trim()
  return printed !== undefined && /^\d+$/.test(printed) ? Number(printed) : undefined
}

/** What to call a saved picture, by what kind of image it is. */
function extensionFor(blob: Blob): string {
  const types: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/bmp': 'bmp',
    'image/webp': 'webp',
  }
  return types[blob.type] ?? 'png'
}

/** Where a paper chosen from this computer is put, which is where papers already live. */
const SOURCE_DIRECTORY = 'source'

/** Which of the two slots a chosen file fills. */
type Slot = 'paper' | 'guide'

/**
 * A school's own paper or solutions, as written in Word (#201).
 *
 * No reader is tried on one: it goes straight to an AI. The one pair looked at
 * set a third of its questions' formulas as pictures, some of them screenshots
 * with no text, and its solutions were every answer handwritten in pen over the
 * question paper. A reader would number and mark those questions with what is
 * asked missing, and could get nothing at all from the solutions.
 */
/** Whether a question has lettered options a picture can be (#238). */
function holdsChoices(q: Question): boolean {
  return q.questionType === 'multiple_choice' || q.questionType === 'multiple_response'
}

function isWord(path: string): boolean {
  return /\.docx$/i.test(path)
}

export function Extractor({
  index,
  folder,
  today,
  onEdit,
  onSaved,
}: {
  index: ContentIndex
  folder: FileSystemDirectoryHandle
  /** ISO date, passed in so the clock is not reached for here, as the syllabus reader does. */
  today: string
  onEdit: (editing: Editing) => void
  /** Something landed in the folder, so the folder wants rescanning. */
  onSaved: () => void
}) {
  const courses = useMemo(() => courseChoices(index), [index])
  const banks = index.banks

  // Bumped when a note lands, so the two lists regroup as documents are read.
  // Only saving reloads the folder, and a paper read but not yet saved is
  // exactly what the list should already know about.
  const [, noted] = useState(0)
  const remember = (entry: DocumentNote) => {
    void rememberDocument(folder, index, entry).then(() => noted((n) => n + 1))
  }

  const [paperPath, setPaperPath] = useState('')
  const [guidePath, setGuidePath] = useState('')
  // Copied in this session. Merged with the scan's own list so a paper is
  // selectable the moment it is copied, rather than after the rescan it starts
  // has come back.
  const [added, setAdded] = useState<string[]>([])
  // Which slot is being dragged over, so only that one lights up.
  const [dragging, setDragging] = useState<Slot | null>(null)
  const [taking, setTaking] = useState(false)
  const [took, setTook] = useState('')
  /**
   * Which course every question read here is tagged against.
   *
   * Empty until the teacher says, and deliberately not defaulted to the folder's
   * first course (#90). A default cannot be told from a choice on screen, and
   * this one is written into the bank: three Enterprise Computing questions went
   * in tagged as Visual Arts because the select was showing what it opened with.
   *
   * A wrong course is worse than none. #47 holds a question naming a course to
   * that course, and `modelcheck.ts` cannot report it either, because the ids are
   * real ids of a real model. Untagged is already handled everywhere: #47 and #49
   * both offer a question that names nothing rather than holding it out.
   */
  const [courseKey, setCourseKey] = useState('')
  /**
   * The bank to write into, or `null` for one that does not exist yet.
   *
   * Named apart from `bankPath` below, which is where the questions actually go
   * and is either this or the new path. The same pair the question editor and
   * the factory already keep: this screen was the only one of the three with no
   * way to make a bank at all (#69), while `saveQuestion` had been able to
   * create one from the start.
   */
  const [start] = useState(() =>
    startingBank(
      banks.map((b) => b.path),
      index.settings?.defaultBank,
    ),
  )
  const [bank, setBank] = useState<string | null>(start.bank)
  const [newBankPath, setNewBankPath] = useState(start.newPath)
  const [newBankName, setNewBankName] = useState('')
  /**
   * The examination every question says it came from.
   *
   * Empty until a paper is read, then filled from what the reader made of it.
   * It used to default to `NSW HSC Design and Technology` and sit above the Read
   * button, which was right while NESA was the only reader and became a lie the
   * moment a second one arrived: reading the IB practice paper stamped all
   * thirty questions as NESA's because nobody had thought to retype a field that
   * already looked filled in.
   */
  const [paperName, setPaperName] = useState('')

  const [reading, setReading] = useState(false)
  const [failed, setFailed] = useState('')
  /**
   * No reader would take this paper, so the AI route is offered (#89, #94).
   *
   * Set only after every reader has already refused, which is what makes it a
   * second route rather than a guess about the file. `scanned` separates the two
   * ways a document arrives here: a picture of a paper, which no parser can ever
   * read, and a paper of a shape none of the readers knows. The teacher can see
   * which it is, so telling them the wrong one is what makes a refusal read as a
   * fault in Klunk.
   */
  const [transcribe, setTranscribe] = useState<{ scanned: boolean; word?: boolean } | null>(null)
  /** The reply to the transcription prompt, as pasted. */
  const [pasted, setPasted] = useState('')
  /**
   * The marking guide could not be read either, so it gets the same route.
   *
   * The prompt for it is built from the questions on screen, so this panel can
   * only appear once there are some, whether Klunk read them or an AI did.
   */
  const [markingAsk, setMarkingAsk] = useState<{
    scanned: boolean
    word?: boolean
    path: string
  } | null>(null)
  const [pastedGuide, setPastedGuide] = useState('')
  const [guideFailed, setGuideFailed] = useState('')
  /** What the last marking reply did, so a second one can be judged against it. */
  const [markingRead, setMarkingRead] = useState('')
  /**
   * The year every question carries, as typed.
   *
   * Kept as text rather than a number so a half-typed `20` is not read as a
   * year, and held here rather than per question because one paper is one year
   * and #70's teacher was otherwise being sent into thirty editors to type the
   * same four digits.
   */
  const [yearText, setYearText] = useState('')
  const [read, setRead] = useState<{
    adopted: Adopted[]
    notes: string[]
    /** Which reader claimed it. Absent where none did and an AI transcribed it. */
    format?: PaperFormat
    guideFormat?: GuideFormat
    /** The marking guide was transcribed by an AI rather than read by Klunk. */
    markedByAi?: boolean
    year?: number
  } | null>(null)
  const [discarded, setDiscarded] = useState<string[]>([])
  const [renamed, setRenamed] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  /** The structure picked for the prompt: an id, `none`, or empty for the course's first. */
  const [structureId, setStructureId] = useState('')
  /**
   * Where each card was written, by its id on screen: the bank, and the id it
   * went in under, which `saveQuestion` may have changed. The paper an import
   * makes (#249) is built from this, because it must point at what is on disk.
   */
  const [writtenTo, setWrittenTo] = useState<Record<string, { file: string; id: string }>>({})
  /**
   * The paper this import made, once it has made one, so a second save rewrites
   * it rather than adding another; or why it made none.
   */
  const [paperMade, setPaperMade] = useState<{ id: string; path: string } | null>(null)
  const [paperNote, setPaperNote] = useState('')

  const chosen = courses.find((c) => c.key === courseKey)
  const bankPath = bank === null ? normaliseBankPath(newBankPath) : bank
  const pathFault = bank === null ? bankPathFault(newBankPath) : null

  const pdfs = useMemo(
    () => [...new Set([...index.pdfs, ...index.docx, ...added])].sort((a, b) => a.localeCompare(b)),
    [index.pdfs, index.docx, added],
  )

  /** A PDF from this computer: the pickers and a drop both land here. */
  const take = async (file: File, slot: Slot) => {
    setTaking(true)
    setFailed('')
    try {
      const { name, wrote } = await copyFileIntoUnlessThere(folder, SOURCE_DIRECTORY, file)
      const path = `${SOURCE_DIRECTORY}/${name}`
      setAdded((a) => (a.includes(path) ? a : [...a, path]))
      if (slot === 'paper') setPaperPath(path)
      else setGuidePath(path)
      setTook(
        wrote
          ? `${file.name} is now in your folder, as ${path}.`
          : `${path} was already in your folder, so nothing was written.`,
      )
      onSaved()
    } catch (err) {
      setFailed(`${file.name} could not be copied into your folder: ${(err as Error).message}`)
    } finally {
      setTaking(false)
    }
  }

  const pick = async (slot: Slot) => {
    setFailed('')
    try {
      const handles = await window.showOpenFilePicker({
        id: 'klunk-paper',
        multiple: false,
        types: [
          {
            description: 'Past papers',
            accept: {
              'application/pdf': ['.pdf'],
              'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'],
            },
          },
        ],
      })
      const handle = handles[0]
      if (!handle) return
      await take(await handle.getFile(), slot)
    } catch (err) {
      // Closing the dialog is not a fault.
      if (err instanceof DOMException && err.name === 'AbortError') return
      setFailed((err as Error).message)
    }
  }

  /**
   * A drop fills the box it landed on, and takes one file.
   *
   * It used to take two at once, the first as the paper and the second as the
   * marking guide, off one box covering both. Which file a drag holds first is
   * not something a teacher can see before letting go, so that rule decided
   * which document was the paper by an order nobody chose.
   */
  const drop = async (e: DragEvent, slot: Slot) => {
    e.preventDefault()
    setDragging(null)
    const dropped = [...(e.dataTransfer?.files ?? [])]
    const file = dropped.find((f) => /\.(pdf|docx)$/i.test(f.name))
    if (!file) {
      const first = dropped[0]
      setFailed(
        first
          ? `${first.name} is not a .pdf or a Word .docx. Drop the paper as one of those.`
          : 'That was not a file Klunk could take. Drop the paper itself, not a link to it.',
      )
      return
    }
    await take(file, slot)
  }

  const readPaper = async () => {
    if (!paperPath) return
    setReading(true)
    setFailed('')
    setDiscarded([])
    setRenamed({})
    setWrittenTo({})
    setPaperMade(null)
    setPaperNote('')
    setRead(null)
    setTranscribe(null)
    setMarkingAsk(null)
    setGuideFailed('')
    // Not a refusal, so nothing is remembered and nothing is in the alert box:
    // the transcription panel is the whole of what happens to a Word paper.
    // Its marking guide is picked up once the reply is read, as for any
    // transcribed paper.
    if (isWord(paperPath)) {
      setTranscribe({ scanned: false, word: true })
      setReading(false)
      return
    }
    // Held outside the try so the refusal below can say what kind of document
    // this is, rather than only that no reader wanted it.
    let pages: PageText[] = []
    try {
      // One open document for both the text and the pictures: `getDocument`
      // detaches the bytes it is given, so opening the same file twice throws.
      const doc = await openPdf(await readBytes(folder, paperPath))
      pages = await pagesFromDocument(doc)
      const { format, paper: readAs } = readPastPaper(pages)
      remember({ path: paperPath, read: 'paper', when: today })
      let paper = readAs
      let guideFormat: GuideFormat | undefined
      let refusedGuide = ''
      if (guidePath && isWord(guidePath)) {
        setMarkingAsk({ scanned: false, word: true, path: guidePath })
      } else if (guidePath) {
        // A marking guide Klunk cannot read must not take the paper down with
        // it. The questions are still worth having, so this is reported against
        // the paper as a whole rather than thrown: losing thirty read questions
        // because the second file was the wrong one would be the worse trade.
        const guidePages = await readPdf(await readBytes(folder, guidePath))
        try {
          const reading = readMarkingGuide(guidePages)
          guideFormat = reading.format
          paper = applyGuide(paper, reading.guide)
          remember({ path: guidePath, read: 'marking guide', when: today })
        } catch (err) {
          if (!(err instanceof NotAGuideError)) throw err
          refusedGuide = `${guidePath}: ${err.message}`
          // A mathematics guide is a guide, so it is not filed as one that is not (#198).
          if (!(err instanceof MathematicsGuideError)) {
            remember({ path: guidePath, refused: 'marking guide', when: today })
          }
          // The answers are in there, they are simply not in a shape any reader
          // knows. Setting fifteen of them by hand was the only route out of
          // this until #94.
          setMarkingAsk({ scanned: hasNoText(guidePages), path: guidePath })
        }
      }
      const year = paper.year
      // Stamped whether or not a year was found. The examination, the origin and
      // the question number are known either way, and #70 was that a paper with
      // no year got no source at all — which left the origin defaulting to
      // `authored` and so hid the editor's own Year field behind the very
      // condition that told the teacher to go and use it.
      // `Past paper` is vague, and vague is the point: it is true of anything,
      // where a named examination Klunk guessed would not be.
      const examination =
        paperName.trim() || (format === 'nesa' ? 'NSW HSC Design and Technology' : 'Past paper')
      paper = stampSource(paper, {
        paper: examination,
        ...(year === undefined ? {} : { year }),
        // NESA's alone. Klunk does not know who owns a paper read by any other
        // reader, and `bank.schema.json` says copyright is what constrains where
        // the paper holding the question may go, so guessing is not cosmetic.
        ...(format === 'nesa' ? { copyright: copyrightFor(year) } : {}),
      })

      // Where the text is not, on the pages a question covers.
      const wanted = new Map<ExtractedQuestion, ReturnType<typeof picturesFor>>()
      for (const question of paper.questions) {
        const regions = picturesFor(question, pages)
        if (regions.length > 0) wanted.set(question, regions)
      }
      const cut = await cutOut(doc, [...wanted.values()].flat())
      const cutouts = new Map<ExtractedQuestion, Cutout[]>()
      for (const [question, regions] of wanted) {
        const mine = cut.filter((c) => regions.includes(c.region))
        if (mine.length > 0) cutouts.set(question, mine)
      }

      const adopted = adoptPaper(
        paper,
        {
          bankPath,
          inFolder: questionIds(index),
          inBank: new Set(
            (banks.find((b) => b.path === bankPath)?.data.questions ?? []).map((q) => q.id),
          ),
          syllabusId: chosen?.syllabus.id,
          courseId: chosen?.course.id,
        },
        cutouts,
      )

      const notes = [...paper.notes]
      if (refusedGuide) notes.push(refusedGuide)
      // A missing year is no longer a note. It used to say "add the year in the
      // editor", which named the wrong screen and a hidden field; it is a box on
      // the review panel now, so the panel says it rather than the notes list.
      setYearText(year === undefined ? '' : String(year))
      setPaperName(examination)
      setRead({
        adopted,
        notes,
        format,
        ...(guideFormat === undefined ? {} : { guideFormat }),
        ...(year === undefined ? {} : { year }),
      })
    } catch (err) {
      // Both readers refused it, which is worth writing down: it is what keeps
      // the subject guide out of the top of this list next time. Anything else
      // that threw says nothing about what the document is.
      if (err instanceof NotAPaperError) {
        // Except a mathematics paper, which is a past paper Klunk cannot read:
        // remembered as refused, it would be offered under "Not a past paper" (#198).
        if (!(err instanceof MathematicsPaperError)) {
          remember({ path: paperPath, refused: 'paper', when: today })
        }
        // The questions are in there, so this is the refusal that opens a second
        // route instead of closing the screen. #89 opened it only for a document
        // holding no text, to keep a shape worth a reader from being sent to an
        // AI instead. It opens on any refusal now: a paper that is neither
        // NESA's nor a plain numbered list is most school papers, there is no
        // publisher standard to write that reader against, and a reader has
        // already refused by the time this runs.
        setTranscribe({ scanned: hasNoText(pages) })
      }
      setFailed((err as Error).message)
    } finally {
      setReading(false)
    }
  }

  /** The year as typed, where four digits have been typed. */
  const typedYear = /^\d{4}$/.test(yearText.trim()) ? Number(yearText.trim()) : undefined

  /**
   * The prompt for a document no reader can have.
   *
   * Rebuilt as the examination and year are typed, because both are printed in
   * it and a prompt naming the wrong paper is worse than one naming none.
   */
  const structures = useMemo(
    () => profilesFor(index, chosen?.syllabus, chosen?.course.id),
    [index, chosen],
  )
  // A pick that is not among this course's structures, because the course has
  // changed since, falls back to the first rather than to another course's.
  const transcribeProfile =
    structureId === 'none'
      ? undefined
      : (structures.find((p) => p.id === structureId) ?? structures[0])

  const transcribePrompt = useMemo(() => {
    if (!transcribe) return ''
    return buildPaperPrompt({
      examination: paperName.trim() || 'Past paper',
      year: typedYear,
      profile: transcribeProfile,
      syllabus: chosen?.syllabus,
      course: chosen?.course,
      scanned: transcribe.scanned,
      word: transcribe.word,
    })
  }, [transcribe, paperName, typedYear, transcribeProfile, chosen])

  /**
   * The prompt for the marking guide, built from the questions on screen.
   *
   * Deliberately not from the paper: what goes in it is the skeleton of what was
   * actually read or transcribed, so a question Klunk lost is a question the
   * guide is not asked about, and the numbers match what the teacher is looking
   * at (#94).
   */
  const markingPrompt = useMemo(() => {
    if (!markingAsk || !read) return ''
    const questions = read.adopted
      .filter((a) => !discarded.includes(a.question.id))
      .map((a) => skeletonFor(a.question))
      .filter((s): s is MarkingSkeleton => s !== undefined)
    if (questions.length === 0) return ''
    return buildGuidePrompt({
      examination: paperName.trim() || 'Past paper',
      year: typedYear,
      questions,
      syllabus: chosen?.syllabus,
      course: chosen?.course,
      scanned: markingAsk.scanned,
      // A PDF guide to a Word paper is most likely that paper printed with the
      // answers inked on, which is what the Term 2 solutions were.
      word: markingAsk.word === true || isWord(paperPath),
    })
  }, [markingAsk, read, discarded, paperName, typedYear, chosen, paperPath])

  /**
   * Read back what the teacher's AI made of the paper.
   *
   * The same `ingestQuestions` the Draft with AI tab uses, told that these came
   * off a named paper, which is what turns a question number in the reply into
   * provenance. Content points are deliberately not offered: a course can carry
   * hundreds, and tagging is by topic here (#89).
   */
  const readReply = async () => {
    setFailed('')
    const examination = paperName.trim() || 'Past paper'
    const out = ingestQuestions(pasted, {
      bankPath,
      inFolder: questionIds(index),
      inBank: new Set(
        (banks.find((b) => b.path === bankPath)?.data.questions ?? []).map((q) => q.id),
      ),
      syllabusId: chosen?.syllabus.id,
      courseId: chosen?.course.id,
      topicIds: (chosen?.course.topics ?? []).map((t) => t.id),
      points: [],
      outcomes: [],
      paper: { examination, year: typedYear },
    })

    if (out.drafts.length === 0) {
      setFailed(out.failure ?? 'That reply held no questions.')
      return
    }

    let adopted = out.drafts.map(asAdopted)
    // A new reply is new cards, so a paper made from the last one is not theirs.
    setWrittenTo({})
    setPaperMade(null)
    setPaperNote('')
    const notes = [
      ...out.notes,
      ...out.rejected.map((r) => `Entry ${r.at + 1} was not a question: ${r.why}`),
    ]

    // A Word paper holds each picture whole, in its question's table row, so
    // a transcription of one need not go without them (#207).
    if (isWord(paperPath)) {
      try {
        const bytes = await readBytes(folder, paperPath)
        const offered = await wordPicturesFor(
          bytes.buffer as ArrayBuffer,
          out.drafts.map((d) => ({
            number: printedNumber(d.question),
            section: d.question.source?.section,
          })),
        )
        if (offered === null) {
          // Left where the transcription put them, each picture still a warning
          // on its question, rather than risk one band's diagrams on another's.
          notes.push(
            `The pictures in ${paperPath} were not placed. The paper numbers each section from 1, and the reply does not have the same sections, so Klunk cannot tell which question is which.`,
          )
        } else {
          adopted = adopted.map((item, i) => {
            const placed = withWordPictures(item, out.drafts[i]!, offered[i] ?? [])
            return {
              ...placed,
              faults: recheckQuestion(
                item.question,
                placed.faults,
                withKept(item.question, placed.pictures),
                currentIds(),
              ),
            }
          })
        }
      } catch (err) {
        notes.push(`The pictures in ${paperPath} could not be read: ${(err as Error).message}`)
      }
    }

    // The marking guide was never opened on this route until #94: `readPaper`
    // throws before it reaches the guide, so a teacher who chose both files got
    // the paper transcribed and the second file ignored without a word. It is
    // tried here, and a guide Klunk can read needs no AI at all.
    let guideFormat: GuideFormat | undefined
    if (guidePath && isWord(guidePath)) {
      setMarkingAsk({ scanned: false, word: true, path: guidePath })
    } else if (guidePath) {
      try {
        const guidePages = await readPdf(await readBytes(folder, guidePath))
        try {
          const reading = readMarkingGuide(guidePages)
          guideFormat = reading.format
          const applied = applyMarking(adopted, markingFromGuide(reading.guide), {
            inBank: new Set(
              (banks.find((b) => b.path === bankPath)?.data.questions ?? []).map((q) => q.id),
            ),
            inFolder: questionIds(index),
          })
          adopted = applied.adopted
          notes.push(...applied.notes)
          remember({ path: guidePath, read: 'marking guide', when: today })
        } catch (err) {
          if (!(err instanceof NotAGuideError)) throw err
          notes.push(`${guidePath}: ${err.message}`)
          // A mathematics guide is a guide, so it is not filed as one that is not (#198).
          if (!(err instanceof MathematicsGuideError)) {
            remember({ path: guidePath, refused: 'marking guide', when: today })
          }
          setMarkingAsk({ scanned: hasNoText(guidePages), path: guidePath })
        }
      } catch (err) {
        notes.push(`${guidePath} could not be opened: ${(err as Error).message}`)
      }
    }

    setRead({
      adopted,
      notes,
      ...(guideFormat === undefined ? {} : { guideFormat }),
      ...(typedYear === undefined ? {} : { year: typedYear }),
    })
  }

  /**
   * Read back what the teacher's AI made of the marking guide.
   *
   * Applied to the questions on screen rather than to the paper, which is what
   * makes one path serve a paper Klunk read and a paper an AI transcribed. Every
   * answer that lands says on its own question that a model read it.
   */
  const readMarkingReply = () => {
    setGuideFailed('')
    if (!read) return
    const marking = readMarking(pastedGuide, {
      outcomes: (chosen?.course.outcomes ?? []).map((o) => o.code),
    })
    if (marking.entries.length === 0) {
      setGuideFailed(nothingRead(marking))
      return
    }

    const applied = applyMarking(read.adopted, marking, {
      inBank: new Set(
        (banks.find((b) => b.path === bankPath)?.data.questions ?? []).map((q) => q.id),
      ),
      inFolder: questionIds(index),
    })

    // A reply can parse, hold entries, and put nothing on any question: entries
    // numbered for a different paper, or answers naming options these questions
    // do not have. Writing that up as a success was how pasting the wrong reply
    // looked exactly like pasting the right one.
    if (applied.marked === 0) {
      // Two different mistakes end here and the count tells them apart: a reply
      // for another paper, whose numbers match nothing, and a reply that is not
      // a marking guide, whose entries name questions and say nothing about them.
      const refused = marking.rejected.length
      setGuideFailed(
        'Nothing in that reply landed on a question of this paper' +
          (refused > 0
            ? `: ${refused} of its ${refused + marking.entries.length} entries named a question ` +
              'and said nothing about it.'
            : '.') +
          ' Check that you pasted the marking guide reply rather than the paper one.',
      )
      return
    }

    setRead({
      ...read,
      adopted: applied.adopted,
      markedByAi: marking.byAi,
      notes: [
        ...read.notes,
        ...applied.notes,
        ...marking.rejected.map((r) => `Entry ${r.at + 1} was not an answer: ${r.why}`),
      ],
    })
    // The panel stays. Reading a marking guide is the one step here a teacher
    // can get wrong invisibly by pasting the wrong reply, and closing it left
    // them with no way to paste the right one. A second read lands over the
    // first.
    setPastedGuide('')
    setMarkingRead(
      `${applied.marked} question${applied.marked === 1 ? '' : 's'} marked. Paste a different ` +
        'reply to read the guide again.',
    )
  }

  // Worked out from the folder rather than remembered. A question sent to the
  // editor used to be saved there; it comes back to its card now (#212), and
  // only `saveReady` writes.
  const alreadySaved = useMemo(() => questionIds(index), [index])
  const savedAs = (a: Adopted) => renamed[a.question.id] ?? a.question.id
  const live = (read?.adopted ?? []).filter((a) => !discarded.includes(a.question.id))
  const unsaved = live.filter((a) => !alreadySaved.has(savedAs(a)))
  // Everything the bank file can hold, which since #105 is nearly everything.
  // What is left over is a question the file could not represent at all, rather
  // than one that is merely half read.
  const ready = unsaved.filter((a) => !blocksSaving(a.faults))
  const stuck = unsaved.length - ready.length
  const owed = ready.filter((a) => a.faults.some((f) => f.unfinished)).length
  // The card numbers behind those two counts, so the sentences can link to them (#257).
  const cardsWhere = (keep: (a: Adopted) => boolean) =>
    live.flatMap((a, at) => (unsaved.includes(a) && keep(a) ? [{ at, id: a.question.id }] : []))
  const owedCards = cardsWhere((a) => !blocksSaving(a.faults) && a.faults.some((f) => f.unfinished))
  const stuckCards = cardsWhere((a) => blocksSaving(a.faults))

  /**
   * Put the typed year on every question read, or take it off them all.
   *
   * Applied to the adopted questions rather than re-read, because re-reading
   * would throw away every picture the teacher has already dropped and every
   * question they have discarded.
   */
  const applyYear = (text: string) => {
    setYearText(text)
    const trimmed = text.trim()
    const year = /^\d{4}$/.test(trimmed) ? Number(trimmed) : undefined
    setRead((r) => {
      if (r === null) return r
      return {
        ...r,
        adopted: r.adopted.map((a) => {
          const source = { ...(a.question.source ?? {}) }
          if (year === undefined) delete source.year
          else source.year = year
          return { ...a, question: { ...a.question, source } }
        }),
      }
    })
  }

  /**
   * Re-mint the ids when the bank changes, because an id is named after its bank.
   *
   * `adoptPaper` hands out ids at read time against whichever bank was selected
   * then, so switching afterwards used to leave thirty questions called
   * `example-bank-mc-22` sitting in `ib-dt-p1-practice.json`. The id is derived
   * from the filename by design, so one naming a different bank is not untidy,
   * it is wrong.
   *
   * Anything already written is left alone: a saved question's id is what a
   * paper points at, and #64's sibling lesson is that renaming those silently
   * would break every paper using them. The faults are rechecked with the ids,
   * because a clash inside the target bank is one of the things they report,
   * and rechecked rather than recomputed so a reader's note survives (#237).
   *
   * A discard is remembered by id, so it follows its question to the new one.
   * Worked out here rather than inside `setRead`, whose updater may run twice.
   */
  const retargetIds = (path: string) => {
    if (read === null) return
    const leaving = currentIds()
    const inFolder = questionIds(index)
    const inBank = new Set(
      (banks.find((b) => b.path === path)?.data.questions ?? []).map((q) => q.id),
    )
    const taken = new Set(inFolder)
    const now = new Map<string, string>()
    const adopted = read.adopted.map((a) => {
      // `savedAs`, because a question renamed as it was saved is in the folder
      // under its new id while its card still carries the old one.
      if (alreadySaved.has(savedAs(a))) {
        taken.add(a.question.id)
        return a
      }
      const id = suggestQuestionId(path, a.question.questionType, taken)
      taken.add(id)
      now.set(a.question.id, id)
      const question = { ...a.question, id }
      return {
        ...a,
        question,
        faults: recheckQuestion(
          withKept(a.question, a.pictures),
          a.faults,
          withKept(question, a.pictures),
          { inBank, inFolder },
          leaving,
        ),
      }
    })
    setRead({ ...read, adopted })
    setDiscarded((d) => d.map((id) => now.get(id) ?? id))
  }

  const chooseBank = (value: string) => {
    setBank(value || null)
    retargetIds(value || normaliseBankPath(newBankPath))
  }

  const chooseNewBankPath = (value: string) => {
    setNewBankPath(value)
    if (bankPathFault(value) === null) retargetIds(normaliseBankPath(value))
  }

  /** The examination name on every question read, the way `applyYear` does the year. */
  const applyExamination = (text: string) => {
    setPaperName(text)
    const name = text.trim() || 'Past paper'
    setRead((r) =>
      r === null
        ? r
        : {
            ...r,
            adopted: r.adopted.map((a) => ({
              ...a,
              question: { ...a.question, source: { ...(a.question.source ?? {}), paper: name } },
            })),
          },
    )
  }

  /** Change one picture of one question, keeping everything else as it was. */
  const changePicture = (
    id: string,
    n: number,
    patch: (p: Adopted['pictures'][number]) => Adopted['pictures'][number],
  ) => {
    setRead((r) =>
      r === null
        ? r
        : {
            ...r,
            adopted: r.adopted.map((a) => {
              if (a.question.id !== id) return a
              const pictures = a.pictures.map((p, i) => (i === n ? patch(p) : p))
              return {
                ...a,
                pictures,
                // Keeping, dropping or moving an option's picture is what makes
                // that option empty or not.
                faults: recheckQuestion(
                  withKept(a.question, a.pictures),
                  a.faults,
                  withKept(a.question, pictures),
                  currentIds(),
                ),
              }
            }),
          },
    )
  }

  /**
   * Put a question edited in the editor back on its card (#212).
   *
   * The card keeps its cut-out pictures, notes and pages. A picture assigned to
   * a part the edit removed goes back to the question, where the card shows it,
   * rather than printing under whatever part now has that letter.
   */
  /** The ids a question here must not take: the bank's, and the whole folder's. */
  const currentIds = () => ({
    inBank: new Set(
      (banks.find((b) => b.path === bankPath)?.data.questions ?? []).map((q) => q.id),
    ),
    inFolder: questionIds(index),
  })

  const withPictures = (
    a: Adopted,
    question: Question,
    chosen: ChosenPictures,
    pictures: Adopted['pictures'],
  ): Adopted => ({
    ...a,
    question,
    chosen,
    pictures,
    faults: recheckQuestion(
      withKept(a.question, a.pictures),
      a.faults,
      withKept(question, pictures),
      currentIds(),
    ),
  })

  const takeEdit = (id: string, question: Question, chosen: ChosenPictures, moved: Moved) => {
    setRead((r) =>
      r === null
        ? r
        : {
            ...r,
            adopted: r.adopted.map((a) =>
              a.question.id !== id
                ? a
                : withPictures(
                    a,
                    question,
                    chosen,
                    // Moved by index with the options and parts the edit removed,
                    // a removed one's picture going back to the question. Keeping
                    // an index that was still in range put B's picture on C.
                    a.pictures.map((p) => moveOwner(p, moved)),
                  ),
            ),
          },
    )
  }

  /**
   * Write the paper the saved questions make, or say why there is none (#249).
   *
   * Only for a transcribed paper, where the teacher has just said which
   * structure it is. A paper Klunk read itself was never asked that, and the
   * course's first structure is a guess this would write into the folder.
   * Rewritten on every save, since a paper saved in two goes is one paper.
   * Never throws: by now the questions are in the bank, and a paper that could
   * not be written must not read as questions that were not.
   */
  const makePaper = async (written: Record<string, { file: string; id: string }>) => {
    if (!transcribe) return
    if (!transcribeProfile) {
      setPaperNote(
        'No paper was made: no paper structure was chosen. Build the paper from the bank on Papers.',
      )
      return
    }
    const saved = live.flatMap((a) => {
      const to = written[a.question.id]
      return to ? [{ question: { ...a.question, id: to.id }, file: to.file }] : []
    })
    const model = index.syllabuses.find((s) => s.data.id === transcribeProfile.syllabusId)?.data
    const title = importedTitle(paperName, typedYear)
    const made = importedPaper({
      structure: transcribeProfile,
      examination: paperName,
      year: typedYear,
      document: paperPath,
      saved,
      id: paperMade?.id ?? importedPaperId(title, new Set(index.papers.map((p) => p.data.id))),
      about: {
        subject: model?.name,
        course: model?.courses.find((c) => c.id === transcribeProfile.courseId)?.name,
      },
    })
    if ('refused' in made) {
      setPaperNote(made.refused)
      return
    }
    try {
      const { path } = await savePaper(folder, cleanPaper(made.paper, transcribeProfile), {
        replacing: paperMade !== null,
      })
      setPaperMade({ id: made.paper.id, path })
      setPaperNote('')
    } catch (err) {
      setPaperNote(
        `The paper was not saved: ${(err as Error).message} The questions are saved in ${bankPath}.`,
      )
    }
  }

  const saveReady = async () => {
    setSaving(true)
    setFailed('')
    // Outside the try, so a save that fails part way still remembers what it
    // wrote: those questions are in the bank, and the next save's paper needs them.
    const wrote: Record<string, { file: string; id: string }> = {}
    try {
      const moved: Record<string, string> = {}
      for (const item of ready) {
        // The pictures go in first, because the question has to point at them and
        // a question pointing at a file that was never written prints a
        // placeholder naming a file nobody has.
        const kept = item.pictures.filter((p) => p.keep)
        // Seeded with what the question already carries, since a transcription
        // can arrive holding a text stimulus the model read off the page and no
        // crops at all (a scan has no text for a band to be bounded by).
        const stimulus = stimulusList(item.question)
        for (const [n, picture] of kept.entries()) {
          const name = `${item.question.id}${kept.length > 1 ? `-${n + 1}` : ''}.${extensionFor(picture.cutout.blob)}`
          const written = await copyFileInto(
            folder,
            imageDirectory(bankPath),
            name,
            picture.cutout.blob,
          )
          stimulus.push({
            at: picture.at,
            ...(picture.choice === undefined ? {} : { choice: picture.choice }),
            item: {
              kind: 'image' as const,
              // Stored relative to the bank, which is how every other stimulus is
              // stored and what lets the whole folder be moved.
              file: relativeToBank(bankPath, imageDirectory(bankPath), written),
              // Built in two pieces rather than interpolating a possibly-absent
              // year, which left "of the  paper" with a hole in it once a paper
              // without one could be read at all.
              alt: altFor(item.question),
            },
          })
        }

        const question = await writeChosenPictures(
          folder,
          bankPath,
          placeStimulus(item.question, stimulus),
          item.chosen,
        )
        const written = await saveQuestion(folder, bankPath, cleanQuestion(question), {
          syllabusId: chosen?.syllabus.id,
          // Only used when the bank does not exist yet; `saveQuestion` creates it
          // on the first question and ignores this on every one after.
          ...(bank === null && newBankName.trim() ? { name: newBankName.trim() } : {}),
        })
        if (written.reassignedFrom !== undefined) moved[written.reassignedFrom] = written.id
        wrote[item.question.id] = { file: bankPath, id: written.id }
      }
      setRenamed((r) => ({ ...r, ...moved }))
      const allWritten = { ...writtenTo, ...wrote }
      setWrittenTo(allWritten)
      await makePaper(allWritten)
      // Where this paper's questions ended up, which nothing has recorded until
      // now: a bank holds the examination and the year, and never the file they
      // were read out of.
      if (ready.length > 0) {
        remember({ path: paperPath, read: 'paper', into: bankPath, when: today })
      }
      onSaved()
    } catch (err) {
      setWrittenTo((w) => ({ ...w, ...wrote }))
      setFailed((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div class="factory">
      <section class="panel">
        <p class="panel__title">
          <span class="step">1</span> Choose the paper
        </p>
        <p class="hint">
          Both files stay on your computer. Klunk reads them in the browser and sends nothing
          anywhere.
        </p>

        <div class="slots">
          <PdfSlot
            label="Past paper"
            id="ex-paper"
            what="the paper"
            path={paperPath}
            inFolder={pdfs}
            manifest={index.manifest}
            want="paper"
            busy={taking}
            over={dragging === 'paper'}
            onOver={(on) => setDragging(on ? 'paper' : null)}
            onChoose={setPaperPath}
            onPick={() => void pick('paper')}
            onDrop={(e) => void drop(e, 'paper')}
          />

          <PdfSlot
            label="Marking guide"
            id="ex-guide"
            what="the marking guide"
            optional
            hint="Brings the answers, the criteria and the syllabus outcomes with it."
            path={guidePath}
            // Never the paper itself, which was the one thing the old pair of
            // selects got right.
            inFolder={pdfs.filter((p) => p !== paperPath)}
            manifest={index.manifest}
            want="marking guide"
            busy={taking}
            over={dragging === 'guide'}
            onOver={(on) => setDragging(on ? 'guide' : null)}
            onChoose={setGuidePath}
            onPick={() => void pick('guide')}
            onDrop={(e) => void drop(e, 'guide')}
          />
        </div>

        {took && <p class="hint">{took}</p>}

        <div class="fieldrow">
          <Field label="Tag against" for="ex-course">
            <select
              id="ex-course"
              class="input"
              value={courseKey}
              onChange={(e) => setCourseKey((e.target as HTMLSelectElement).value)}
            >
              <option value="">
                {courses.length === 0 ? 'No syllabus in this folder' : 'Not one of these'}
              </option>
              {courses.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.label}
                </option>
              ))}
            </select>
            <p class="hint">
              {chosen === undefined
                ? 'Every question is saved untagged. You can tag them later in the library.'
                : `Every question is saved tagged against ${chosen.syllabus.name}, ${chosen.course.name}.`}
            </p>
          </Field>
        </div>

        <div class="rowbtns">
          <button
            class="btn btn--primary"
            disabled={!paperPath || reading}
            onClick={() => void readPaper()}
          >
            {reading ? 'Reading…' : 'Read the paper'}
          </button>
        </div>

        {failed && (
          <div class="panel panel--alert" style={{ marginTop: '0.8rem' }}>
            <p>{failed}</p>
          </div>
        )}
      </section>

      {transcribe && (
        <TranscribePanel
          paperPath={paperPath}
          word={transcribe.word === true}
          prompt={transcribePrompt}
          profileName={transcribeProfile?.name}
          structures={structures}
          structureId={structureId === 'none' ? 'none' : (transcribeProfile?.id ?? '')}
          onStructure={setStructureId}
          courseName={chosen ? `${chosen.syllabus.name}, ${chosen.course.name}` : undefined}
          examination={paperName}
          onExamination={setPaperName}
          year={yearText}
          onYear={setYearText}
          pasted={pasted}
          onPasted={setPasted}
          onRead={() => void readReply()}
        />
      )}

      {markingAsk && read && (
        <MarkingPanel
          guidePath={markingAsk.path}
          word={markingAsk.word === true}
          prompt={markingPrompt}
          step={transcribe ? 3 : 2}
          pasted={pastedGuide}
          onPasted={setPastedGuide}
          onRead={readMarkingReply}
          failed={guideFailed}
          done={markingRead}
          onSkip={() => setMarkingAsk(null)}
        />
      )}

      {read && (
        <section class="panel">
          <p class="panel__title">
            <span class="step">{2 + (transcribe ? 1 : 0) + (markingAsk ? 1 : 0)}</span> Review every
            question before saving
          </p>
          <p class="hint">
            Check each question against the paper. Anything Klunk was unsure about is flagged below.
          </p>

          {read.notes.length > 0 && (
            <div class="draft__note">
              <p class="det__label">About the paper as a whole</p>
              <ul class="plain">
                {read.notes.map((n, i) => (
                  <li key={i}>{n}</li>
                ))}
              </ul>
            </div>
          )}

          <div class="fieldrow">
            <Field label="Bank to save into" for="ex-bank">
              <select
                id="ex-bank"
                class="input"
                value={bank ?? ''}
                onChange={(e) => chooseBank((e.target as HTMLSelectElement).value)}
              >
                {banks.map((b) => (
                  <option key={b.path} value={b.path}>
                    {b.data.name ? `${b.data.name} (${b.path})` : b.path}
                  </option>
                ))}
                <option value="">A new bank…</option>
              </select>
            </Field>

            <Field
              label="Year"
              for="ex-year"
              hint="So Klunk can warn that students may have seen one"
            >
              <input
                id="ex-year"
                class="input"
                inputMode="numeric"
                placeholder="2025"
                value={yearText}
                onInput={(e) => applyYear((e.target as HTMLInputElement).value)}
              />
            </Field>
          </div>

          {/* Provenance is confirmed here rather than on the panel above,
              because here the teacher can see what was actually read. Both
              fields write to every question at once, which is the whole reason
              they are not left to the editor: one paper is one examination and
              one year. */}
          <Field
            label="Examination"
            for="ex-name"
            hint="Recorded on every question, as the paper it came from"
          >
            <input
              id="ex-name"
              type="text"
              class="input"
              value={paperName}
              onInput={(e) => applyExamination((e.target as HTMLInputElement).value)}
            />
          </Field>

          {bank === null && (
            <div class="fieldrow">
              <Field label="File" for="ex-path">
                <input
                  id="ex-path"
                  class="input mono"
                  value={newBankPath}
                  onInput={(e) => chooseNewBankPath((e.target as HTMLInputElement).value)}
                />
              </Field>
              <Field label="Bank name" for="ex-bankname" hint="Shown in Klunk, optional">
                <input
                  id="ex-bankname"
                  class="input"
                  placeholder="IB Design Technology Paper 1"
                  value={newBankName}
                  onInput={(e) => setNewBankName((e.target as HTMLInputElement).value)}
                />
              </Field>
            </div>
          )}
          {pathFault && <p class="missing">{pathFault}</p>}

          <p class="det__label" style={{ marginTop: '0.6rem' }}>
            {read.adopted.length} question{read.adopted.length === 1 ? '' : 's'} read
            {/^\d{4}$/.test(yearText.trim()) && ` from the ${yearText.trim()} paper`} ·{' '}
            {read.adopted.reduce((sum, a) => sum + a.question.marks, 0)} marks
          </p>
          {/* Which reader claimed the document, for the reason the syllabus tab
              says it: if Klunk has taken this for the wrong shape, the questions
              below are what look wrong, and this line is what says why. */}
          <p class="hint">
            {read.format === undefined
              ? 'An AI transcribed these questions, so they are tagged ai-transcribed. Klunk did not read the paper itself.'
              : `Klunk read this as ${PAPER_FORMAT_DESCRIPTIONS[read.format]}.`}
            {read.guideFormat !== undefined &&
              ` The marking guide is ${GUIDE_FORMAT_DESCRIPTIONS[read.guideFormat]}.`}
            {read.markedByAi === true &&
              ' An AI transcribed the marking guide, so what it answered is tagged ai-marked. Check every answer against it.'}
          </p>

          <ol class="drafts">
            {live.map((item, i) => (
              <ExtractedCard
                key={item.question.id}
                item={item}
                at={i}
                bankPath={bankPath}
                onTogglePicture={(n) =>
                  changePicture(item.question.id, n, (p) => ({ ...p, keep: !p.keep }))
                }
                onPictureBelongsTo={(n, owner) =>
                  changePicture(item.question.id, n, (p) => {
                    const { choice: _, ...rest } = p
                    return { ...rest, ...owner }
                  })
                }
                saved={alreadySaved.has(savedAs(item))}
                savedAs={renamed[item.question.id]}
                onEdit={() =>
                  onEdit({
                    question: item.question,
                    file: bankPath,
                    fresh: true,
                    chosen: item.chosen,
                    update: {
                      label: 'Update the review',
                      note: keptNote(item),
                      take: (question, chosen, moved) =>
                        takeEdit(item.question.id, question, chosen, moved),
                      held: item.pictures
                        .filter((p) => p.keep)
                        .map((p) =>
                          p.choice === undefined ? { at: p.at } : { at: p.at, choice: p.choice },
                        ),
                    },
                  })
                }
                onDiscard={() => setDiscarded((d) => [...d, item.question.id])}
              />
            ))}
          </ol>

          {/* "Saved or discarded" was said whenever nothing was left to save,
              which included nothing having been read in the first place. Both
              readers now refuse a document they cannot read, so this branch
              should be unreachable — it stays because a line claiming a
              successful run of nothing is the fault #64 was filed for. */}
          {read.adopted.length === 0 ? (
            <p class="hint">No questions were read from this paper.</p>
          ) : unsaved.length === 0 ? (
            <p class="hint">{finished(live.length, read.adopted.length - live.length)}</p>
          ) : (
            <div class="rowbtns">
              <button
                class="btn btn--primary"
                disabled={ready.length === 0 || saving || !bankPath || pathFault !== null}
                onClick={() => void saveReady()}
              >
                {saving
                  ? 'Saving…'
                  : `Save ${ready.length} question${ready.length === 1 ? '' : 's'} into this bank`}
              </button>
              {owed > 0 && (
                <p class="hint">
                  {owed === 1 ? 'Question' : 'Questions'} <DraftJumps cards={owedCards} />{' '}
                  {owed === 1 ? 'is' : 'are'} not finished. They save with a{' '}
                  <span class="mono">needs-finishing</span> mark, and the Questions tab lists them.
                </p>
              )}
              {stuck > 0 && (
                <p class="hint">
                  {stuck === 1 ? 'Question' : 'Questions'} <DraftJumps cards={stuckCards} /> cannot
                  go in a bank as {stuck === 1 ? 'it stands' : 'they stand'}. Open one in the editor
                  to finish it.
                </p>
              )}
            </div>
          )}
          {paperMade && (
            <p class="hint">
              The paper is saved too, as <span class="mono">{paperMade.path}</span>. Open it on
              Papers to check or print it.
            </p>
          )}
          {paperNote && <p class="missing">{paperNote}</p>}
        </section>
      )}
    </div>
  )
}

/**
 * What became of a paper once nothing is left to save.
 *
 * Counted, because "saved or discarded" lumped the two together and read the
 * same whether thirty questions had gone into the bank or none had. Every live
 * question is in the folder by the time this shows, so live is the saved count.
 */
function finished(saved: number, discarded: number): string {
  const n = (count: number) => `${count} question${count === 1 ? '' : 's'}`
  if (saved === 0)
    return `${discarded === 1 ? 'The one question was' : `All ${n(discarded)} were`} discarded, so nothing was saved.`
  if (discarded === 0) return `${n(saved)} saved. The Questions tab lists them.`
  return `${n(saved)} saved and ${discarded} discarded. The Questions tab lists the saved ones.`
}

/**
 * One document, chosen however the teacher has it to hand.
 *
 * The paper and its marking guide are the same kind of thing and are chosen the
 * same way, so they are one component and sit side by side. Both routes in are
 * on the box: drag it on, or click anywhere to open the picker, and a folder
 * that already holds PDFs offers those underneath as well. A paper downloaded
 * this morning and a paper filed last year are both one action away.
 *
 * **The list goes once the document is chosen.** A select still reading "Choose
 * a PDF…" beside a paper that is already loaded says nothing true about what
 * will be read; the filename does. Choose a different one puts the box back to
 * empty, which is where all three routes are again, and for the marking guide
 * is also how it goes back to none.
 */
function PdfSlot({
  label,
  id,
  what,
  hint,
  optional,
  path,
  inFolder,
  manifest,
  want,
  busy,
  over,
  onOver,
  onChoose,
  onPick,
  onDrop,
}: {
  label: string
  id: string
  /** Named in the instruction, so each box says which document it wants. */
  what: string
  hint?: string
  optional?: boolean
  path: string
  inFolder: string[]
  /** What the folder already knows its documents are, which orders the list (#74). */
  manifest: Manifest
  /** Which slot this is, so the list is ordered for what this box wants. */
  want: DocumentPurpose
  busy: boolean
  over: boolean
  onOver: (on: boolean) => void
  onChoose: (path: string) => void
  onDrop: (e: DragEvent) => void
  onPick: () => void
}) {
  const filled = path !== ''
  return (
    <div
      class={`slot${filled ? ' slot--filled' : ''}${over ? ' slot--over' : ''}`}
      onDragOver={(e) => {
        e.preventDefault()
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
        if (!over) onOver(true)
      }}
      onDragLeave={() => onOver(false)}
      onDrop={onDrop}
      // The whole box is the target, so the button inside it carries no handler
      // of its own: a click on the button bubbles to here and picks once. That
      // is also what makes the box reachable from the keyboard, without a
      // role on a div that holds a select.
      onClick={(e) => {
        if (filled || busy) return
        if ((e.target as HTMLElement).closest('select')) return
        onPick()
      }}
    >
      <p class="rail__label">
        {label}
        {optional && <span class="muted"> (optional)</span>}
      </p>

      {filled ? (
        <>
          <p class="slot__file mono">{path}</p>
          {/* Reading the same paper into a second bank is a real mistake and had
              no warning until the folder remembered where a document's questions
              went (#74). */}
          {historyOf(manifest, path) && <p class="hint">{historyOf(manifest, path)}</p>}
          <button class="btn btn--small" disabled={busy} onClick={() => onChoose('')}>
            Choose a different one
          </button>
        </>
      ) : (
        <>
          <button class="btn" disabled={busy}>
            {busy ? 'Copying…' : `Choose ${what} on this computer`}
          </button>
          <p class="hint">Or drag it onto this box.</p>
          {inFolder.length > 0 && (
            <p class="slot__inside">
              <label class="hint" for={id}>
                Or one already in your folder:
              </label>
              <select
                id={id}
                class="input"
                value={path}
                onChange={(e) => onChoose((e.target as HTMLSelectElement).value)}
              >
                <option value="">{optional ? 'None' : 'Choose a paper…'}</option>
                <DocumentOptions {...groupFor(inFolder, manifest, want)} want={want} />
              </select>
            </p>
          )}
        </>
      )}

      {hint && <p class="hint">{hint}</p>}
    </div>
  )
}

/** Where a bank's pictures live, beside the bank rather than mixed in with it. */
/**
 * The second route in, for a paper that is a picture of a paper.
 *
 * It appears once every reader has refused a PDF, so it is never an
 * alternative to reading one Klunk can read, and at once for a Word paper, which
 * no reader is tried on (#201). The privacy line is
 * not decoration: every other prompt Klunk writes carries its own content, and
 * the teacher reads the whole of it before copying. This one cannot, because the
 * content is in a file Klunk cannot see, so the teacher attaches the paper
 * themselves and the whole of it leaves their computer (#89).
 */
function TranscribePanel({
  paperPath,
  word,
  prompt,
  profileName,
  structures,
  structureId,
  onStructure,
  courseName,
  examination,
  onExamination,
  year,
  onYear,
  pasted,
  onPasted,
  onRead,
}: {
  paperPath: string
  /** A Word paper, which goes to the AI as a PDF saved from Word. */
  word: boolean
  prompt: string
  /** The profile the structure came from, named because a borrowed one is invisible. */
  profileName?: string | undefined
  /** Every structure this course could be, offered as a choice where there is one. */
  structures: Profile[]
  /** The one in use: an id, or `none`. */
  structureId: string
  onStructure: (id: string) => void
  courseName?: string | undefined
  examination: string
  onExamination: (v: string) => void
  year: string
  onYear: (v: string) => void
  pasted: string
  onPasted: (v: string) => void
  onRead: () => void
}) {
  return (
    <section class="panel">
      <p class="panel__title">
        <span class="step">2</span> Transcribe it with an AI
      </p>

      {/* A PDF because Word draws the pictures into it. Whether an AI given the
          .docx itself sees a formula pasted as a picture was not established
          (#201), and a third of the one school paper's formulas were. */}
      {word ? (
        <p class="hint">
          Copy the prompt. In Word, save {paperPath} as a PDF, attach the PDF in whatever AI your
          school pays for, and paste the reply into the box below. Attach the PDF rather than the
          Word file, so the AI sees the formulas set as pictures.
        </p>
      ) : (
        <p class="hint">
          Copy the prompt, attach {paperPath} in whatever AI your school pays for, and paste the
          reply into the box below.
        </p>
      )}
      <p class="hint">
        You attach the paper yourself, so all of it leaves your computer. Klunk cannot read it to
        show you first.
      </p>

      <div class="slots">
        <Field label="Which examination is this?" for="tr-exam">
          <input
            id="tr-exam"
            class="input"
            value={examination}
            placeholder="Enterprise Computing Year 11 Examination"
            onInput={(e) => onExamination((e.target as HTMLInputElement).value)}
          />
        </Field>
        <Field
          label="Year"
          for="tr-year"
          hint="Printed on every question, so it can be found again."
        >
          <input
            id="tr-year"
            class="input"
            inputMode="numeric"
            value={year}
            placeholder="2025"
            onInput={(e) => onYear((e.target as HTMLInputElement).value)}
          />
        </Field>
      </div>

      {/* The course above is a default until somebody changes it, and the profile
          follows the course, so the totals in this prompt can be another
          examination's entirely. They are stated to the model as fact, so the
          one thing that must not happen is their arriving unattributed. Where
          the course has several, a term task and a yearly say, the teacher
          picks, because the first is as likely wrong as right (#225). */}
      {structures.length > 1 ? (
        <Field
          label="Which paper structure is this?"
          for="tr-structure"
          hint="The prompt gives the AI this structure's marks as what the paper prints."
        >
          <select
            id="tr-structure"
            class="input"
            value={structureId}
            onChange={(e) => onStructure((e.target as HTMLSelectElement).value)}
          >
            {structures.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
            <option value="none">None of these, so the prompt does not describe the layout</option>
          </select>
        </Field>
      ) : (
        <p class="hint">
          {profileName !== undefined
            ? `Structure taken from ${profileName}. Change the course above if that is not ` +
              'this paper.'
            : courseName === undefined
              ? 'The prompt does not say how the paper is laid out. Choose a course above to ' +
                'take that from its paper structure.'
              : `No paper structure for ${courseName} in this folder, so the prompt does not say ` +
                'how the paper is laid out.'}
        </p>
      )}

      {/* The button rides with the prompt rather than with the step heading.
          In the heading it was four blocks and two fields above the thing it
          copies, which are only there because they change what the prompt
          says, so a teacher who had scrolled to the prompt could not see it.
          The factory has the same button two lines from its promptbox, which
          is why the fault showed up here and not there. */}
      <div class="panel__head panel__head--sub">
        <p class="panel__title">The prompt</p>
        <CopyButton text={prompt} />
      </div>
      <pre class="promptbox">{prompt}</pre>

      <Field label="Paste the reply here" for="tr-reply">
        <textarea
          id="tr-reply"
          class="input"
          rows={6}
          value={pasted}
          placeholder="Paste the whole reply, code block and all."
          onInput={(e) => onPasted((e.target as HTMLTextAreaElement).value)}
        />
      </Field>

      <div class="panel__act">
        <button class="btn btn--primary" disabled={!pasted.trim()} onClick={onRead}>
          Read the reply
        </button>
      </div>
    </section>
  )
}

/**
 * Why a reply held no answers, in enough detail to act on.
 *
 * The bare failure covers a reply that is not JSON. A reply that parses and whose
 * every entry was refused is the more likely mistake and needs naming: pasting
 * the paper's own transcription into this box gives 30 entries that name a
 * question and say nothing about it, and *That reply held no answers* alone
 * would leave a teacher with no idea which file they had pasted.
 */
function nothingRead(marking: { failure?: string; rejected: { why: string }[] }): string {
  if (marking.failure && marking.rejected.length === 0) return marking.failure

  const n = marking.rejected.length
  const why = [...new Set(marking.rejected.map((r) => r.why))]
  return (
    `That reply held no answers. ${n} entr${n === 1 ? 'y' : 'ies'} could not be read: ` +
    `${why.slice(0, 2).join('; ')}. Check that you pasted the marking guide reply rather ` +
    'than the paper one.'
  )
}

/**
 * The second route in for a marking guide, and the other half of #89.
 *
 * It stands below the questions rather than beside the paper, because the
 * prompt is built from them: a guide can only be keyed to questions that exist,
 * and until they do there is nothing to ask about. So a scanned pair reads in
 * two passes, the paper first and its guide second, which is also the order the
 * teacher has the two files in.
 *
 * The privacy line differs from the paper panel's by one sentence, and the
 * sentence is the point: the guide leaves the computer and the questions do not.
 */
function MarkingPanel({
  guidePath,
  word,
  prompt,
  step,
  pasted,
  onPasted,
  onRead,
  failed,
  done,
  onSkip,
}: {
  guidePath: string
  /** A Word guide, which goes to the AI as a PDF saved from Word. */
  word: boolean
  prompt: string
  step: number
  pasted: string
  onPasted: (v: string) => void
  onRead: () => void
  failed: string
  /** What the last read did, once one has succeeded. */
  done: string
  onSkip: () => void
}) {
  return (
    <section class="panel">
      <p class="panel__title">
        <span class="step">{step}</span> Read the marking guide with an AI
      </p>

      {/* A prompt with no questions in it is the fault this screen is most
          likely to hide: the panel would simply not appear, and a teacher
          holding a marking guide would be left with no route and no reason. */}
      {prompt === '' ? (
        <p class="missing">
          None of the questions read from this paper carries a question number, so nothing in the
          marking guide can be matched to them. Set the answers yourself as you check each question.
        </p>
      ) : (
        <>
          {/* Handwritten answers are ink strokes in the .docx, which Word draws
              into a PDF. The one school's solutions held no typed answer at
              all (#201). */}
          {word ? (
            <p class="hint">
              Copy the prompt. In Word, save {guidePath} as a PDF, attach the PDF in whatever AI
              your school pays for, and paste the reply into the box below. Attach the PDF rather
              than the Word file, so the AI sees handwritten answers and formulas set as pictures.
            </p>
          ) : (
            <p class="hint">
              Copy the prompt, attach {guidePath} in whatever AI your school pays for, and paste the
              reply into the box below.
            </p>
          )}
          <p class="hint">
            You attach the marking guide yourself, so all of it leaves your computer. The questions
            stay here: the prompt lists their numbers and marks only.
          </p>

          <div class="panel__head panel__head--sub">
            <p class="panel__title">The prompt</p>
            <CopyButton text={prompt} />
          </div>
          <pre class="promptbox">{prompt}</pre>

          <Field label="Paste the reply here" for="mg-reply">
            <textarea
              id="mg-reply"
              class="input"
              rows={6}
              value={pasted}
              placeholder="Paste the whole reply, code block and all."
              onInput={(e) => onPasted((e.target as HTMLTextAreaElement).value)}
            />
          </Field>

          {failed && (
            <div class="panel panel--alert">
              <p>{failed}</p>
            </div>
          )}

          {done && !failed && (
            <div class="panel panel--ok">
              <p>{done}</p>
            </div>
          )}

          <div class="panel__act">
            <button class="btn" onClick={onSkip}>
              {done ? 'Done with the marking guide' : 'Set the answers myself'}
            </button>
            <button class="btn btn--primary" disabled={!pasted.trim()} onClick={onRead}>
              Read the reply
            </button>
          </div>
        </>
      )}
    </section>
  )
}

/** The pictures a card keeps, which the editor does not show. */
function keptNote(item: Adopted): string | undefined {
  const kept = item.pictures.filter((p) => p.keep).length
  if (kept === 0) return undefined
  return kept === 1
    ? 'The picture kept on its card stays there and is not shown here.'
    : `The ${kept} pictures kept on its card stay there and are not shown here.`
}

function imageDirectory(bankPath: string): string {
  const slash = bankPath.lastIndexOf('/')
  return slash < 0 ? 'stimulus' : `${bankPath.slice(0, slash)}/stimulus`
}

/** `copyFileInto` returns a filename; a stimulus wants it relative to the bank. */
function relativeToBank(bankPath: string, directory: string, name: string): string {
  const full = directory ? `${directory}/${name}` : name
  const bankDir = bankPath.slice(0, Math.max(0, bankPath.lastIndexOf('/')))
  return bankDir && full.startsWith(`${bankDir}/`) ? full.slice(bankDir.length + 1) : full
}

function ExtractedCard({
  item,
  at,
  saved,
  savedAs,
  bankPath,
  onEdit,
  onDiscard,
  onTogglePicture,
  onPictureBelongsTo,
}: {
  item: Adopted
  at: number
  saved: boolean
  savedAs?: string | undefined
  bankPath: string
  onEdit: () => void
  onDiscard: () => void
  onTogglePicture: (at: number) => void
  onPictureBelongsTo: (at: number, owner: Owner) => void
}) {
  const [open, setOpen] = useState(false)
  const q = item.question
  const chosenImages = useChosenImages(bankPath, item.chosen)
  const parts = q.config?.parts ?? []
  const choices = holdsChoices(q) ? (q.config?.choices?.length ?? 0) : 0
  const errors = item.faults.filter((f) => f.severity === 'error' && !f.unfinished)
  const owed = item.faults.filter((f) => f.unfinished).length
  const state = saved ? 'saved' : errors.length > 0 ? 'bad' : owed > 0 ? 'owed' : 'ready'

  return (
    <li id={draftAnchor(q.id)} tabIndex={-1} class={`draft draft--${state}`}>
      <div class="draft__head">
        <span class="draft__n">{at + 1}</span>
        <span class="draft__stem">
          <Inline flat text={questionLabelSource(q)} />
        </span>
        <span class="draft__state">
          {saved
            ? 'Saved'
            : errors.length > 0
              ? `${errors.length} to fix`
              : owed > 0
                ? `${owed} to finish`
                : 'Ready'}
        </span>
      </div>

      <p class="det__label">
        <span class="mono">{savedAs ?? q.id}</span> · {QUESTION_TYPE_LABELS[q.questionType]} ·{' '}
        {q.marks} mark{q.marks === 1 ? '' : 's'}
        {/* The page is what a doubtful question gets checked against, so it is on
            the card rather than hidden behind the detail. A transcribed question
            has none: nobody read the pages, so there is no page to name. */}
        {item.pages.length > 0 &&
          ` · page${item.pages.length === 1 ? '' : 's'} ${item.pages.join(', ')}`}
        {q.source?.year !== undefined &&
          ` · ${q.source.year}${q.source.section ? ` ${q.source.section}` : ''} Q${q.source.questionNumber}`}
      </p>

      {savedAs && (
        <div class="draft__note">
          <p>
            <span class="mono">{q.id}</span> had been taken since you opened this folder, so this
            went in as <span class="mono">{savedAs}</span> rather than replacing theirs.
          </p>
        </div>
      )}

      {item.pictures.length > 0 && (
        <div class="draft__note">
          <p class="det__label">
            {item.pictures.filter((p) => p.keep).length} of {item.pictures.length} picture
            {item.pictures.length === 1 ? '' : 's'} will be saved with this question
          </p>
          {item.pictures.some((p) => p.cutout.region) ? (
            <p class="hint">
              Drop any picture that is not part of the question. Klunk cuts these from the page, so
              some will be wrong.
            </p>
          ) : (
            <p class="hint">
              Keep the diagrams and drop any formula the question already shows as text. These are
              the pictures in its row of the Word file.
            </p>
          )}
          {parts.length > 0 && (
            <p class="hint">
              Choose the part a picture belongs to. Klunk reads the parts, not where a picture sits
              between them.
            </p>
          )}
          {choices > 0 && (
            <p class="hint">
              Set an option's picture to belong to that option. Keep it only where the option is a
              picture; drop it where the option is already typed.
            </p>
          )}
          <ul class="cutouts">
            {item.pictures.map((picture, n) => (
              <li key={n} class={picture.keep ? '' : 'cutouts--dropped'}>
                <img
                  src={picture.cutout.url}
                  alt={
                    picture.cutout.region
                      ? `Picture ${n + 1} from page ${picture.cutout.region.page}`
                      : `Picture ${n + 1} from the Word file`
                  }
                />
                <button class="btn btn--small" onClick={() => onTogglePicture(n)} disabled={saved}>
                  {picture.keep ? 'Drop this one' : 'Keep it after all'}
                </button>
                {(parts.length > 0 || choices > 0) && picture.keep && (
                  <OwnerSelect
                    owner={picture}
                    parts={parts}
                    choices={choices}
                    disabled={saved}
                    title="What this picture belongs to"
                    onChange={(owner) => onPictureBelongsTo(n, owner)}
                  />
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {item.notes.length > 0 && (
        <div class="draft__note">
          <p class="det__label">Worth checking against the paper</p>
          <ul class="plain">
            {item.notes.map((n, i) => (
              <li key={i}>{n}</li>
            ))}
          </ul>
        </div>
      )}

      {item.faults.length > 0 && (
        <div class={`draft__note ${errors.length > 0 ? 'draft__note--bad' : ''}`}>
          <p class="det__label">
            {errors.length > 0
              ? 'Cannot go in a bank until this is fixed'
              : owed > 0
                ? 'Saves now, and has to be finished'
                : 'Worth knowing'}
          </p>
          <CheckList checks={item.faults} />
        </div>
      )}

      <div class="rowbtns">
        <button class="btn btn--quiet" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'Hide the question' : 'Show the whole question'}
        </button>
        {!saved && (
          <>
            <button class="btn btn--small" onClick={onEdit}>
              {errors.length > 0
                ? 'Fix it in the editor'
                : owed > 0
                  ? 'Finish it in the editor'
                  : 'Open in the editor'}
            </button>
            <button class="btn btn--small" onClick={onDiscard}>
              Discard
            </button>
          </>
        )}
      </div>

      {open && (
        <div class="qrow__detail">
          {/* The heading above shows the stem, so it is not repeated here —
              unless it holds a table, which a clamped heading cannot show (#88). */}
          <QuestionDetail
            question={q}
            showStem={hasMarkup(q.questionText)}
            bankFile={bankPath}
            images={chosenImages}
          />
          <p class="det__label" style={{ marginTop: '0.6rem' }}>
            Will be saved into <span class="mono">{bankPath}</span>
          </p>
        </div>
      )}
    </li>
  )
}
