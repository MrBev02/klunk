/**
 * Reading back whatever the AI actually returned.
 *
 * The model on the other end of the prompt is not controlled, not consistent
 * between vendors, and not consistent with itself between two runs. It wraps
 * JSON in prose, fences it, answers with a single object when asked for a list,
 * writes `"correctAnswer": "B"` when told twice to write a number, and invents
 * syllabus ids that do not exist. None of that should reach a bank.
 *
 * So everything here does one of three things: repairs something unambiguous
 * and says so, drops something it cannot trust and says so, or refuses. What it
 * never does is accept quietly. A repair a teacher cannot see is worse than a
 * rejection, because the paper still prints.
 *
 * Klunk keeps hold of what Klunk knows. Ids are assigned here, never taken from
 * the model. The syllabus and course are stamped from the prompt that was sent.
 * The model may only choose among the topic ids, point ids and outcome codes
 * that prompt listed.
 */

import { cleanCode } from '../shared/code'
import type { Check } from '../shared/validate'
import type { ChosenPictures } from '../folder/storage'
import {
  QUESTION_TYPES,
  QUESTION_TYPE_LABELS,
  type MarkCriterion,
  type MatchItem,
  type Question,
  type QuestionConfig,
  type QuestionPart,
  type QuestionType,
  type Stimulus,
  type WorkingMethod,
  type WorkingStep,
  type TableCell,
  type TableRow,
} from '../shared/types'
import { suggestQuestionId, UNFINISHED_TAG, validateQuestion } from '../shared/validate'

/**
 * Stamped where a model **wrote** the question, because a bank should say so.
 *
 * Only where it wrote it. A question copied off a paper Klunk could not read is
 * a different claim entirely and gets `AI_TRANSCRIBED_TAG`: the wording, the
 * marks and the options are the examination's, and the model's part was reading
 * a picture of them. Wearing the same tag as an invented question loses exactly
 * the distinction a teacher asks about later, which is where a question came
 * from (#89, #94).
 */
export const AI_TAG = 'ai-drafted'

/** Stamped where a model transcribed a question off a document instead. */
export const AI_TRANSCRIBED_TAG = 'ai-transcribed'

/**
 * The tags Klunk decides and a model may not claim.
 *
 * The two AI ones so that one can be swapped for the other rather than added
 * to it, and `needs-finishing` because it is a fact about the question that
 * `cleanQuestion` works out on the way to disk (#105). A reply asserting it is
 * asserting something Klunk is in a position to know.
 */
const KLUNK_TAGS = [AI_TAG, AI_TRANSCRIBED_TAG, UNFINISHED_TAG]

/** A content point the prompt offered, and the topic it belongs to. */
export interface OfferedPoint {
  id: string
  topicId: string
}

export interface IngestContext {
  /** Where the questions will be written, which is what ids are named after. */
  bankPath: string
  /** Question ids anywhere in the folder, which a new id must not collide with. */
  inFolder: Set<string>
  /** Question ids in the bank being written to. */
  inBank: Set<string>
  syllabusId?: string | undefined
  courseId?: string | undefined
  /** Topic ids the prompt listed. */
  topicIds: string[]
  /** Content points the prompt listed. */
  points: OfferedPoint[]
  /** Outcome codes the prompt listed. Empty means do not check. */
  outcomes: string[]
  /**
   * What the prompt asked for, used to fill a gap and to notice a departure.
   *
   * Absent when there is nothing to depart from. Drafting asks for one type at
   * one mark value, so a reply worth 3 where 1 was asked for is worth saying;
   * transcribing a paper takes whatever each question is printed as, and
   * reporting all 30 of them as departures would be reporting the paper (#89).
   */
  expected?: { questionType: QuestionType; marks: number } | undefined
  /**
   * The paper these questions were transcribed from, when they were.
   *
   * Set only by the extraction path. It is what turns a "number" in the reply
   * into provenance: unlike the source field, which is dropped because a model
   * cannot know it, the question number is printed on the page it read.
   */
  paper?: { examination: string; year?: number | undefined } | undefined
}

export interface Draft {
  /**
   * The question as read, not yet cleaned.
   *
   * Cleaning happens on save, exactly as it does in the editor. It used to
   * matter more than it does: cleaning filled a multiple choice question's
   * missing `correctAnswer` with zero, and doing it here would have hidden the
   * fault saying nobody chose one. Since #105 neither happens, and the reason
   * to clean on save is the plain one, that what is written is what was checked.
   */
  question: Question
  /** What Klunk changed or dropped, in the teacher's words. */
  repairs: string[]
  faults: Check[]
  /** Pictures the teacher chose for it in the editor, written when the drafts are (#212). */
  chosen?: ChosenPictures
  /**
   * The reply's description of a picture the question prints, as given.
   *
   * Already a warning in `faults`. Kept apart too because a Word paper's
   * pictures can be taken from the `.docx` (#207), and whether the model saw a
   * picture it could only describe is what says one of them is a diagram
   * rather than a formula it has already transcribed.
   */
  pictureNote?: string
  /**
   * The options the reply said are pictures, by index, with what each shows
   * (#238). Kept apart for `pictureNote`'s reason: on a Word paper it is what
   * says a picture beside a letter is that option, rather than a formula the
   * reply has already typed.
   */
  choicePictures?: { choice: number; note: string }[]
}

export interface Ingest {
  drafts: Draft[]
  /** Why nothing could be read at all. Present only when `drafts` is empty. */
  failure?: string
  /** Entries that were not questions, and why. */
  rejected: { at: number; why: string }[]
  /** What it took to find the JSON, when it took anything. */
  notes: string[]
}

/* --------------------------------------------------------------- the entry point */

export function ingestQuestions(pasted: string, ctx: IngestContext): Ingest {
  const notes: string[] = []
  const rejected: { at: number; why: string }[] = []

  const found = extractJson(pasted)
  if ('failure' in found) return { drafts: [], rejected, notes, failure: found.failure }
  if (found.note) notes.push(found.note)

  let value: unknown
  try {
    value = JSON.parse(found.json)
  } catch (err) {
    return {
      drafts: [],
      rejected,
      notes,
      failure:
        `That is not valid JSON: ${(err as Error).message}. Copy the whole reply, ` +
        'code block and all, and paste it again. If the model stopped halfway ' +
        'through, ask it for fewer questions.',
    }
  }

  const list = questionsFrom(value)
  if ('failure' in list) return { drafts: [], rejected, notes, failure: list.failure }
  if (list.note) notes.push(list.note)

  // Ids assigned here have to avoid each other as well as the folder, so the
  // set grows as the batch is read.
  const taken = new Set(ctx.inFolder)
  const drafts: Draft[] = []
  const questions: unknown[] = []
  list.items.forEach((raw, at) => {
    // The last object of a long reply is the model saying what it could not
    // read, which `paperprompt.ts` asks for in exactly this shape. Read as a
    // question it is rejected for having no text, so a model reporting a sheet
    // the scanner ate was told it had made a mistake and the report was thrown
    // away. `guideingest.ts` has always read it; this side never did.
    const pages = unreadablePages(raw)
    if (pages !== undefined) {
      notes.push(
        `Some of the document could not be read: ${pages} Check the paper for anything missing.`,
      )
      return
    }
    questions.push(raw)
    const read = readQuestion(raw, ctx, taken)
    if ('why' in read) rejected.push({ at, why: read.why })
    else drafts.push(read)
  })

  // Said once, not thirty times: as a per-question repair it buried the four
  // that mattered under thirty that did not. Only where nothing keeps it. A
  // question off a named paper records its section in its provenance (#208).
  if (!ctx.paper && questions.some((raw) => hasSection(raw))) {
    notes.push(
      'Each question said which section of the paper it came from. A bank does not ' +
        'record sections, so that was not kept.',
    )
  }

  if (drafts.length === 0 && rejected.length === 0) {
    return { drafts, rejected, notes, failure: 'That JSON parsed, but holds no questions.' }
  }
  return { drafts, rejected, notes }
}

/**
 * A page the model could not read, reported for the batch rather than a question.
 *
 * `number` is what tells it from a question: the prompt asks for one final
 * object carrying nothing else, and a question carrying its own `unreadable`
 * field says what it could not read within itself.
 */
function unreadablePages(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  if (obj.number !== undefined || obj.questionText !== undefined) return undefined
  return asString(obj.unreadablePages)
}

/** Did the model say which section this question came from? */
function hasSection(raw: unknown): boolean {
  return (
    typeof raw === 'object' &&
    raw !== null &&
    !Array.isArray(raw) &&
    (raw as Record<string, unknown>).section !== undefined
  )
}

/* -------------------------------------------------------------- finding the JSON */

/**
 * Pull the JSON out of whatever surrounds it.
 *
 * When nothing parses, the most likely candidate is returned anyway rather than
 * a failure, so the JSON error the caller reports names the real problem
 * instead of complaining about the word "Here".
 */
export function extractJson(pasted: string): { json: string; note?: string } | { failure: string } {
  const text = pasted.trim()
  if (!text) return { failure: 'Nothing pasted yet.' }

  if (parses(text)) return { json: text }

  const fenced = /```(?:json)?[ \t]*\r?\n([\s\S]*?)```/i.exec(text)?.[1]
  if (fenced !== undefined && parses(fenced)) {
    return { json: fenced, note: 'Read the JSON out of a code block and ignored the rest.' }
  }

  const carved = carve(text)
  if (carved !== null && parses(carved)) {
    return { json: carved, note: 'Ignored the writing around the JSON.' }
  }

  // Last, so a reply that parses as it came is never rewritten.
  for (const candidate of [fenced, carved, text]) {
    if (candidate === undefined || candidate === null) continue
    const repaired = formulasEscaped(candidate)
    if (repaired !== candidate && parses(repaired)) {
      return {
        json: repaired,
        note:
          "Doubled the backslashes in the reply's formulas, which it had written singly. " +
          'Check each formula on the proof.',
      }
    }
  }

  return { json: fenced ?? carved ?? text }
}

/**
 * Every formula's backslashes doubled, for a reply that wrote them singly (#151).
 *
 * The prompt asks for `"\\(x\\)"`, and a model that forgets writes `"\(x\)"`.
 * `\(` is not a JSON escape, so the whole reply fails to parse, which is the
 * case this repairs. Only inside a `\(…\)` or `\[…\]` span, because there every
 * backslash is TeX's: a `\n` between them is the start of `\neq`, not a line
 * break, since a formula sits on one line. A span never crosses a quotation
 * mark or a line, so it cannot reach out of the string it is in. A backslash
 * already doubled is not an opener, so a span written correctly is not touched.
 */
function formulasEscaped(json: string): string {
  return json.replace(/(?<!\\)\\(\(|\[)[^"\n]*?(?<!\\)\\(\)|\])/g, (span, open, close) =>
    (open === '(') === (close === ')') ? span.replace(/\\/g, '\\\\') : span,
  )
}

/** From the first bracket to the last matching one, prose either side discarded. */
function carve(text: string): string | null {
  const opens = [text.indexOf('['), text.indexOf('{')].filter((i) => i >= 0)
  if (opens.length === 0) return null
  const from = Math.min(...opens)
  const to = text.lastIndexOf(text[from] === '[' ? ']' : '}')
  return to > from ? text.slice(from, to + 1) : null
}

function parses(text: string): boolean {
  try {
    JSON.parse(text)
    return true
  } catch {
    // The only recovery there is: try the next way of finding the JSON.
    return false
  }
}

function questionsFrom(value: unknown): { items: unknown[]; note?: string } | { failure: string } {
  if (Array.isArray(value)) return { items: value }

  if (typeof value !== 'object' || value === null) {
    return { failure: `Expected an array of questions, but that JSON is a ${typeof value}.` }
  }

  const obj = value as Record<string, unknown>
  if (Array.isArray(obj.questions)) {
    return {
      items: obj.questions,
      note:
        obj.type === 'klunk_bank'
          ? 'That was a whole bank file. Only the questions in it were read.'
          : 'Read the questions out of the object wrapped around them.',
    }
  }
  if (typeof obj.questionText === 'string') {
    return { items: [obj], note: 'That was a single question rather than a list.' }
  }

  const keys = Object.keys(obj)
  return {
    failure:
      'Expected an array of questions. That JSON is an object with ' +
      (keys.length === 0 ? 'no keys at all' : `the keys ${keys.slice(0, 8).join(', ')}`) +
      ', and none of them holds a list of questions.',
  }
}

/* ------------------------------------------------------------ one question */

/** Fields Klunk stores, plus the ones it will accept under another name. */
const KNOWN_FIELDS = new Set([
  'id',
  'questionType',
  'questionText',
  'marks',
  'difficulty',
  'syllabus',
  'outcomes',
  'tags',
  'stimulus',
  'markingGuide',
  'source',
  'config',
  // tolerated aliases, consumed below
  'question',
  'text',
  'stem',
  'type',
  'topicIds',
  'pointIds',
  // Consumed as warnings on the draft, by `transcriptionNotes`.
  'unreadable',
  'stimulusNote',
  // Reported once for the batch rather than on every question, below.
  'section',
])

/**
 * One question out of a reply, cleaned of everything a model got wrong.
 *
 * Exported for `exam.ts`, which reads a whole paper: its questions arrive
 * inside sections rather than in one flat array, so it cannot go through
 * `ingestQuestions`, and a second reader would be a second set of repairs.
 * `taken` is shared across the whole reply so two sections cannot be handed the
 * same id.
 */
export function readQuestion(
  raw: unknown,
  ctx: IngestContext,
  taken: Set<string>,
): Draft | { why: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {
      why: `expected a question object, got ${Array.isArray(raw) ? 'an array' : typeof raw}`,
    }
  }
  const src = raw as Record<string, unknown>
  const repairs: string[] = []

  const stem =
    asString(src.questionText) ?? asString(src.question) ?? asString(src.text) ?? asString(src.stem)
  // A question with no stem of its own is one `validateQuestion` accepts when
  // its parts do the asking, as a paper printing the heading and then (a) does.
  // Rejecting it here made a transcriber invent a stem or fold the parts into
  // one text and lose their marks.
  if (stem === undefined && !partsAsk(src)) {
    return { why: 'no question text, so there is nothing here to ask' }
  }
  const questionText = stem ?? ''
  if (stem !== undefined && asString(src.questionText) === undefined) {
    repairs.push('Took the question text from a field not called "questionText".')
  }

  const questionType = readType(
    src.questionType ?? src.type,
    ctx.expected?.questionType ?? 'short_answer',
    repairs,
  )
  const marks = readMarks(src.marks, ctx.expected?.marks, repairs)

  const id = suggestQuestionId(ctx.bankPath, questionType, taken)
  taken.add(id)
  const claimedId = asString(src.id)
  if (claimedId !== undefined) {
    repairs.push(`Replaced the id "${claimedId}" with ${id}, which nothing in your folder uses.`)
  }

  const question: Question = { id, questionType, questionText, marks }

  const difficulty = readDifficulty(src.difficulty, repairs)
  if (difficulty !== undefined) question.difficulty = difficulty

  const syllabus = readSyllabus(src, ctx, repairs)
  if (syllabus) question.syllabus = syllabus

  const outcomes = readOutcomes(src.outcomes, ctx, repairs)
  if (outcomes.length > 0) question.outcomes = outcomes

  question.tags = readTags(src.tags, ctx)

  const stimulus = readStimulus(src.stimulus, repairs)
  if (stimulus.length > 0) question.stimulus = stimulus

  const guide = readGuide(src.markingGuide, repairs)
  if (guide) question.markingGuide = guide

  if (src.source !== undefined) {
    repairs.push(
      'Dropped the source it gave. Where a question came from is yours to record, ' +
        'and a model cannot know it.',
    )
  }

  const { config: configSource, lifted } = liftConfig(questionType, src, repairs)
  question.config = readConfig(questionType, configSource, repairs)
  // Off on a transcribed paper, as `adopt.ts` sets it on a read one: the option
  // order of a printed paper is part of the record, and the paper an import now
  // makes (#249) should reprint with the letters the students saw.
  const cfg = question.config
  if (ctx.paper && cfg.shuffle === undefined && (cfg.choices || cfg.options)) cfg.shuffle = false

  const provenance = readPaperSource(src, ctx, repairs)
  if (provenance) question.source = provenance

  // `number` is consumed as provenance, but only when the caller said these came
  // off a paper. Anywhere else it is a field nobody asked for and is reported.
  const consumed = ctx.paper ? new Set([...lifted, 'number']) : lifted
  const ignored = Object.keys(src).filter((k) => !KNOWN_FIELDS.has(k) && !consumed.has(k))
  if (ignored.length > 0) {
    repairs.push(
      `Ignored ${ignored.length === 1 ? 'a field' : 'fields'} Klunk does not store: ${ignored.join(', ')}.`,
    )
  }

  const faults = validateQuestion(question, {
    inBank: ctx.inBank,
    inFolder: taken,
    // Its own id is already in `taken`, and matching itself is not a collision.
    originalId: id,
  })
  faults.push(...transcriptionNotes(src))

  const choicePictures = holdsChoices(questionType)
    ? readChoiceList(asRecord(configSource)).pictures
    : []
  faults.push(
    ...choicePictures.map(({ choice, note }) => ({
      severity: 'warning' as const,
      message: choicePictureWarning(choice, note),
    })),
  )

  const pictureNote = asString(src.stimulusNote)
  return {
    question,
    repairs,
    faults,
    ...(pictureNote === undefined ? {} : { pictureNote }),
    ...(choicePictures.length === 0 ? {} : { choicePictures }),
  }
}

function holdsChoices(type: QuestionType): boolean {
  return type === 'multiple_choice' || type === 'multiple_response'
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/* ----------------------------------------------------------------- the stem */

const TYPE_ALIASES: Record<string, QuestionType> = {
  mc: 'multiple_choice',
  mcq: 'multiple_choice',
  multiplechoice: 'multiple_choice',
  choice: 'multiple_choice',
  truefalse: 'true_false',
  tf: 'true_false',
  short: 'short_answer',
  shortanswer: 'short_answer',
  shortresponse: 'short_answer',
  extended: 'extended_response',
  extendedresponse: 'extended_response',
  extendedwriting: 'extended_response',
  longanswer: 'extended_response',
  longresponse: 'extended_response',
  essay: 'extended_response',
  sketch: 'drawing',
  diagram: 'drawing',
  matrix: 'table',
  grid: 'table',
}

function readType(value: unknown, fallback: QuestionType, repairs: string[]): QuestionType {
  const raw = asString(value)
  const named = QUESTION_TYPE_LABELS[fallback].toLowerCase()

  if (raw === undefined) {
    repairs.push(`No question type given, so it was read as ${named}.`)
    return fallback
  }

  const key = raw
    .toLowerCase()
    .replace(/[\s\-/]+/g, '_')
    .replace(/[^a-z_]/g, '')
  if ((QUESTION_TYPES as readonly string[]).includes(key)) return key as QuestionType

  const alias = TYPE_ALIASES[key.replace(/_/g, '')]
  if (alias) {
    repairs.push(`Read the type "${raw}" as ${QUESTION_TYPE_LABELS[alias].toLowerCase()}.`)
    return alias
  }

  repairs.push(`"${raw}" is not a question type Klunk has, so it was read as ${named}.`)
  return fallback
}

function readMarks(value: unknown, expected: number | undefined, repairs: string[]): number {
  const n = asNumber(value)
  if (n === undefined) {
    if (expected === undefined) {
      // Nothing to fall back on, so this is left at zero for `validateQuestion`
      // to refuse. Guessing a mark off a paper is the one repair that cannot be
      // checked against anything.
      repairs.push('No marks given, and there is nothing to work them out from.')
      return 0
    }
    repairs.push(`No marks given, so it was set to the ${expected} the prompt asked for.`)
    return expected
  }
  if (typeof value === 'string') repairs.push(`Read the marks "${value}" as the number ${n}.`)
  if (expected !== undefined && n !== expected) {
    repairs.push(`This came back worth ${n} marks, not the ${expected} that were asked for.`)
  }
  return n
}

function readDifficulty(value: unknown, repairs: string[]): number | undefined {
  const n = asNumber(value)
  if (n === undefined) return undefined
  const rounded = Math.round(n)
  if (rounded < 1 || rounded > 5) {
    repairs.push(`Dropped a difficulty of ${n}; difficulty runs from 1 to 5.`)
    return undefined
  }
  return rounded
}

/* -------------------------------------------------------------- what it assesses */

function readSyllabus(
  src: Record<string, unknown>,
  ctx: IngestContext,
  repairs: string[],
): Question['syllabus'] | undefined {
  const nested =
    typeof src.syllabus === 'object' && src.syllabus !== null && !Array.isArray(src.syllabus)
      ? (src.syllabus as Record<string, unknown>)
      : {}

  const offeredPoints = new Map(ctx.points.map((p) => [p.id, p.topicId]))
  const offeredTopics = new Set(ctx.topicIds)

  const givenPoints = strings(nested.pointIds ?? src.pointIds)
  const givenTopics = strings(nested.topicIds ?? src.topicIds)

  const points = givenPoints.filter((id) => offeredPoints.has(id))
  reportDropped(givenPoints, points, 'content point id', repairs)

  const topics = new Set(givenTopics.filter((id) => offeredTopics.has(id)))
  reportDropped(givenTopics, [...topics], 'topic id', repairs)

  // A content point belongs to a topic, so naming the point tags the topic too.
  for (const id of points) {
    const topicId = offeredPoints.get(id)
    if (topicId) topics.add(topicId)
  }

  const onlyPoint = ctx.points.length === 1 ? ctx.points[0] : undefined
  if (points.length === 0 && onlyPoint) {
    points.push(onlyPoint.id)
    topics.add(onlyPoint.topicId)
    repairs.push('Tagged it against the only content point the prompt offered.')
  }

  const onlyTopic = ctx.topicIds.length === 1 ? ctx.topicIds[0] : undefined
  if (topics.size === 0 && onlyTopic) topics.add(onlyTopic)

  // A question is untagged when it names neither a point nor a topic, which is
  // exactly what the library's "Only untagged" filter asks (`app.tsx`). Keying
  // this on the point alone was written when drafting was the only caller and
  // its prompt always offers points; `paperprompt.ts` offers topics and no
  // points at all, deliberately, so a transcribed paper got this note on every
  // question — saying it was untagged with its topic chip printed beside it,
  // and burying the notes that meant something under thirty that did not.
  if (points.length === 0 && topics.size === 0) {
    repairs.push(
      'Named no syllabus topic or content point Klunk recognised, so it is untagged. ' +
        'It will show under "Only untagged" in the library until you fix that.',
    )
  }

  const out: NonNullable<Question['syllabus']> = {}
  if (ctx.syllabusId) out.syllabusId = ctx.syllabusId
  if (ctx.courseId) out.courseId = ctx.courseId
  if (topics.size > 0) out.topicIds = [...topics]
  if (points.length > 0) out.pointIds = points
  return Object.keys(out).length > 0 ? out : undefined
}

function readOutcomes(value: unknown, ctx: IngestContext, repairs: string[]): string[] {
  const given = strings(value)
  if (ctx.outcomes.length === 0) return given
  const kept = given.filter((code) => ctx.outcomes.includes(code))
  reportDropped(given, kept, 'outcome code', repairs)
  return kept
}

function reportDropped(given: string[], kept: string[], what: string, repairs: string[]): void {
  const dropped = given.filter((id) => !kept.includes(id))
  if (dropped.length === 0) return
  const article = /^[aeiou]/i.test(what) ? 'an' : 'a'
  repairs.push(
    `Dropped ${dropped.length === 1 ? `${article} ${what}` : `${dropped.length} ${what}s`} the ` +
      `prompt did not offer: ${dropped.join(', ')}.`,
  )
}

/**
 * The model's own tags, plus the one Klunk knows to be true.
 *
 * Which one that is depends on what was asked for, not on what came back:
 * `ctx.paper` is set only by the extraction path and is the same signal that
 * turns a question number into provenance. Any tag of Klunk's own that the
 * model wrote itself is dropped first, for the reason ids are never taken from
 * a reply either. A transcription that arrives claiming to be drafted is
 * claiming something Klunk is in a position to know is false, and the same goes
 * for a draft claiming to be finished.
 */
function readTags(value: unknown, ctx: IngestContext): string[] {
  const mine = ctx.paper ? AI_TRANSCRIBED_TAG : AI_TAG
  const tags = strings(value)
    .map((t) => t.slice(0, 50))
    .filter((t) => !KLUNK_TAGS.includes(t))
  const out = [...new Set(tags)]
  out.push(mine)
  return out.slice(0, 20)
}

/* --------------------------------------------------------------------- extras */

function readStimulus(
  value: unknown,
  repairs: string[],
  noun: [string, string] = ['an image stimulus', 'image stimulus entries'],
): Stimulus[] {
  const out: Stimulus[] = []
  let images = 0

  for (const entry of asArray(value)) {
    if (typeof entry === 'string') {
      const text = asString(entry)
      if (text) out.push({ kind: 'text', text })
      continue
    }
    if (typeof entry !== 'object' || entry === null) continue

    const s = entry as Record<string, unknown>
    if (s.kind === 'code') {
      // Not `asString`, which trims the indentation off the first line.
      const code = cleanCode(typeof s.text === 'string' ? s.text : undefined)
      if (code === undefined) continue
      const item: Stimulus = { kind: 'code', text: code }
      if (s.lineNumbers === false) item.lineNumbers = false
      const caption = asString(s.caption)
      if (caption) item.caption = caption
      out.push(item)
      continue
    }

    const text = asString(s.text)
    if (s.kind === 'image' || (text === undefined && asString(s.file) !== undefined)) {
      images += 1
      continue
    }
    if (text === undefined) continue

    const item: Stimulus = { kind: 'text', text }
    const caption = asString(s.caption)
    if (caption) item.caption = caption
    out.push(item)
  }

  if (images > 0) {
    repairs.push(
      `Dropped ${images === 1 ? noun[0] : `${images} ${noun[1]}`}. ` +
        'Klunk cannot fetch a picture a model names; attach one in the editor instead.',
    )
  }
  return out
}

/**
 * A model answer's code out of a reply, with the words in it moved to where words go.
 *
 * Shared with `guideingest.ts`, so a drafted question, a transcription and a
 * marking guide read back the same field the same way. Code survives with its
 * indentation (#141). An image is dropped with `readStimulus`'s note, since a
 * model can describe a flowchart and cannot hand one over: a model drawing
 * arrives through the editor (#142). A text entry is a sample answer written in
 * the wrong field, so it is appended to `sampleAnswer` rather than lost.
 */
export function readSampleStimulus(
  value: unknown,
  sample: string | undefined,
  repairs: string[],
): { sampleAnswer?: string; sampleStimulus?: Stimulus[] } {
  const items = readStimulus(value, repairs, ['a model drawing', 'model drawings'])
  const words = items.filter((s) => s.kind === 'text').map((s) => s.text ?? '')
  const kept = items.filter((s) => s.kind !== 'text')
  if (words.length > 0) {
    repairs.push('Moved words from the model answer into the sample answer.')
  }
  const joined = [sample, ...words].filter(Boolean).join('\n\n')
  return {
    ...(joined ? { sampleAnswer: joined } : {}),
    ...(kept.length > 0 ? { sampleStimulus: kept } : {}),
  }
}

/**
 * A worked solution out of a reply, however its lines came back (#224).
 *
 * Shared with `guideingest.ts`. The asked-for shape is a list of methods, each
 * a list of `{ "text", "marks" }` steps, and a model does not always nest that
 * deep: a single method, a bare list of steps and a bare list of strings each
 * mean one method and are read as one. A step with no words is dropped, and
 * marks that are not a positive number are left off the line rather than
 * guessed, since a mark Klunk invented is worse than one missing.
 */
export function readWorking(value: unknown, repairs: string[]): WorkingMethod[] | undefined {
  if (value === undefined || value === null) return undefined
  const list = asArray(value)
  const isMethod = (v: unknown) =>
    typeof v === 'object' && v !== null && !Array.isArray(v) && 'steps' in v
  // A list whose entries are steps, not methods, is one method.
  const methods =
    list.length > 0 && list.every(isMethod) ? list : isMethod(value) ? [value] : [{ steps: list }]

  let unreadMarks = 0
  const out: WorkingMethod[] = []
  for (const raw of methods) {
    const m = raw as Record<string, unknown>
    const steps: WorkingStep[] = []
    for (const entry of asArray(m.steps)) {
      const s =
        typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>) : {}
      const text = typeof entry === 'string' ? entry.trim() : asString(s.text ?? s.line ?? s.step)
      if (!text) continue
      const marks = asNumber(s.marks ?? s.mark)
      if (marks !== undefined && marks > 0) steps.push({ text, marks })
      else {
        if ((s.marks ?? s.mark) !== undefined && marks !== 0) unreadMarks += 1
        steps.push({ text })
      }
    }
    const label = asString(m.label ?? m.method ?? m.name)
    if (steps.length > 0) out.push({ ...(label ? { label } : {}), steps })
  }
  if (unreadMarks > 0) {
    repairs.push(
      `Left the marks off ${unreadMarks === 1 ? 'a line' : `${unreadMarks} lines`} of working, ` +
        'because they were not a number.',
    )
  }
  return out.length > 0 ? out : undefined
}

function readGuide(value: unknown, repairs: string[]): Question['markingGuide'] | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const g = value as Record<string, unknown>

  const out: NonNullable<Question['markingGuide']> = readSampleStimulus(
    g.sampleStimulus,
    asString(g.sampleAnswer) ?? asString(g.answer) ?? asString(g.modelAnswer),
    repairs,
  )

  const criteria = readCriteria(g.criteria ?? g.bands, repairs)
  if (criteria.length > 0) out.criteria = criteria

  const working = readWorking(g.working, repairs)
  if (working) out.working = working

  const notes = asString(g.notes)
  if (notes) out.notes = notes

  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * The rows of a criteria table, however they were written.
 *
 * Shared with `guideingest.ts`, which reads the same rows off a marking guide
 * rather than out of a draft. **`marksTo` was being dropped here**, and silently:
 * `prompt.ts` asks an extended response for bands, `looksBanded` then sees marks
 * that descend and validation passes, so a band arrived as its bottom number
 * alone and printed `13` where the examination prints `13–15`. It is asked for
 * in both prompts now and kept here.
 */
export function readCriteria(value: unknown, repairs: string[]): MarkCriterion[] {
  const criteria: MarkCriterion[] = []
  let malformed = 0
  for (const entry of asArray(value)) {
    if (typeof entry !== 'object' || entry === null) {
      malformed += 1
      continue
    }
    const c = entry as Record<string, unknown>
    const marks = asNumber(c.marks ?? c.mark)
    const description = asString(c.description) ?? asString(c.text) ?? asString(c.criterion)
    if (marks === undefined || description === undefined) {
      malformed += 1
      continue
    }
    const to = asNumber(c.marksTo ?? c.marksUpTo)
    // A band written the wrong way round is a band, so the pair is ordered
    // rather than refused; one written as a single mark repeated is not a band.
    if (to !== undefined && to !== marks) {
      criteria.push({ marks: Math.min(marks, to), marksTo: Math.max(marks, to), description })
    } else {
      criteria.push({ marks, description })
    }
  }
  if (malformed > 0) {
    repairs.push(
      `Dropped ${malformed === 1 ? 'a marking criterion' : `${malformed} marking criteria`} ` +
        'with no marks or no description.',
    )
  }
  return criteria
}

/**
 * Take config fields the model left at the top level and put them where they go.
 *
 * Both real extraction runs returned `choices` beside `config` rather than
 * inside it, in all nine multiple-choice questions each time, and it was then
 * dropped as a field Klunk does not store: every one of those questions arrived
 * with no options at all and an error saying so. The prompt shows the nesting
 * now rather than describing it, and this is the other half of that fix, because
 * a reply is a model's and not a contract (#89).
 *
 * Only fields belonging to this question's own type are lifted, so a stray
 * `answer` on a drawing question is still reported rather than swallowed. A
 * field already nested wins, since that is the one the reply meant.
 */
function liftConfig(
  type: QuestionType,
  src: Record<string, unknown>,
  repairs: string[],
): { config: unknown; lifted: Set<string> } {
  const nested =
    typeof src.config === 'object' && src.config !== null && !Array.isArray(src.config)
      ? (src.config as Record<string, unknown>)
      : undefined

  const lifted = new Set<string>()
  const merged: Record<string, unknown> = { ...(nested ?? {}) }
  for (const field of CONFIG_FIELDS[type]) {
    if (!(field in src) || field in merged) continue
    merged[field] = src[field]
    lifted.add(field)
  }
  if (lifted.size === 0) return { config: src.config, lifted }

  repairs.push(
    `Moved ${[...lifted].join(', ')} into the question's settings, where Klunk keeps ` +
      `${lifted.size === 1 ? 'it' : 'them'}.`,
  )
  return { config: merged, lifted }
}

/**
 * The question number the model read off the page, as provenance.
 *
 * A `source` in the reply is dropped, because where a question came from is not
 * something a model can know. A transcribed question number is the exception:
 * it is printed on the page it was read from, it is what lets a teacher find the
 * question again, and it is what the reuse warning rests on. So it is taken only
 * when the caller has said these came off a named paper.
 */
function readPaperSource(
  src: Record<string, unknown>,
  ctx: IngestContext,
  repairs: string[],
): Question['source'] | undefined {
  if (!ctx.paper) return undefined

  const source: NonNullable<Question['source']> = {
    origin: 'extracted',
    paper: ctx.paper.examination,
  }
  if (ctx.paper.year !== undefined) source.year = ctx.paper.year

  const n = asNumber(src.number)
  const number = n !== undefined ? String(n) : asString(src.number)
  if (number === undefined) {
    repairs.push('No question number came back, so this cannot be matched to the paper again.')
  } else {
    source.questionNumber = number
  }
  // Kept, because a paper that numbers each section from 1 has five questions
  // called 1, and the number alone then finds none of them again (#208).
  const section = asString(src.section)?.trim()
  if (section) source.section = section
  return source
}

/**
 * What the model said about reading this question, which is not a repair.
 *
 * Two fields exist on the extraction side and nowhere to keep either: a question
 * has no place for a description of a picture, and none at all for a note about
 * what could not be read. Dropping them as unknown fields is the one thing that
 * must not happen. `unreadable` is the whole of a transcription's honesty: on
 * the 2025 paper it is what said the routers in a network diagram could not be
 * made out, instead of inventing them.
 *
 * Warnings rather than errors. Both describe something the teacher has to look
 * at on the page, and neither makes the question unsaveable once they have.
 */
function transcriptionNotes(src: Record<string, unknown>): Check[] {
  const notes: Check[] = []

  const unreadable = asString(src.unreadable)
  if (unreadable !== undefined) {
    notes.push({
      severity: 'warning',
      message: `Some of this could not be read: ${unreadable} Check it against the paper.`,
    })
  }

  const stimulus = asString(src.stimulusNote)
  if (stimulus !== undefined) notes.push({ severity: 'warning', message: pictureWarning(stimulus) })

  return notes
}

/**
 * The warning an option the reply says is a picture becomes (#238).
 *
 * Exported for `pictureWarning`'s reason: a Word paper's own file can supply
 * the picture, and then takes this back.
 */
export function choicePictureWarning(choice: number, note: string): string {
  return (
    `Option ${letter(choice)} is a picture on the paper: ${note} Attach it in the editor and ` +
    `set Belongs to Option ${letter(choice)}.`
  )
}

/**
 * The warning a described picture becomes.
 *
 * Exported so the one route that does find the picture, a Word paper's own
 * file (#207), can take back the warning that says nobody will.
 */
export function pictureWarning(note: string): string {
  // Not "a scan": a Word paper and a mathematics PDF arrive here too, and
  // neither is one (#201). No transcribed paper has positions to cut from.
  return (
    `The paper prints a picture here: ${note} Add it yourself or reword the ` +
    'question. Klunk cannot cut pictures out of a paper an AI transcribed.'
  )
}

/* --------------------------------------------------------------------- config */

const DRAWING_SUBTYPES = ['sketch', 'diagram', 'flowchart', 'orthographic', 'freehand']

/** Everything each type's config accepts, tolerated aliases included. */
const CONFIG_FIELDS: Record<QuestionType, string[]> = {
  multiple_choice: [
    'choices',
    'options',
    'answers',
    'correctAnswer',
    'correct',
    'answer',
    'shuffle',
  ],
  multiple_response: [
    'choices',
    'options',
    'correctAnswers',
    'answers',
    'correct',
    'answer',
    'shuffle',
  ],
  matching: [
    'items',
    'left',
    'pairs',
    'options',
    'right',
    'matches',
    'links',
    'matchIndexes',
    'shuffle',
  ],
  true_false: ['correctAnswer', 'correct', 'answer', 'feedbackTrue', 'feedbackFalse'],
  short_answer: ['answerLines', 'lines', 'parts', 'subQuestions'],
  extended_response: ['answerLines', 'lines', 'parts', 'subQuestions'],
  table: ['columns', 'headings', 'headers', 'rows', 'blankCells'],
  drawing: ['subtype', 'kind', 'instructions', 'spaceMm', 'space', 'grid'],
}

function readConfig(type: QuestionType, value: unknown, repairs: string[]): QuestionConfig {
  const cfg =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}

  const ignored = Object.keys(cfg).filter((k) => !CONFIG_FIELDS[type].includes(k))
  if (ignored.length > 0) {
    repairs.push(
      `Ignored ${ignored.length === 1 ? 'a setting' : 'settings'} a ` +
        `${QUESTION_TYPE_LABELS[type].toLowerCase()} question does not have: ${ignored.join(', ')}.`,
    )
  }

  switch (type) {
    case 'multiple_choice':
      return readChoices(cfg, repairs)
    case 'multiple_response':
      return readResponses(cfg, repairs)
    case 'matching':
      return readMatching(cfg, repairs)
    case 'true_false':
      return readTrueFalse(cfg, repairs)
    case 'table':
      return readTable(cfg, repairs)
    case 'drawing':
      return readDrawing(cfg, repairs)
    case 'short_answer':
    case 'extended_response':
      return readWritten(cfg, repairs)
  }
}

/**
 * The options, however the model listed them, and which of them it flagged.
 *
 * Shared because multiple choice and multiple response take the same list and
 * differ only in how many flags they expect. A model asked for a multiple
 * response question very often marks each option `"correct": true` rather than
 * listing indices, so the flags are the ordinary route there rather than the
 * fallback they are for multiple choice.
 */
function readChoiceList(cfg: Record<string, unknown>): {
  choices: { text: string; feedback?: string }[]
  flagged: number[]
  /** The options the reply said are pictures, with what each one shows (#238). */
  pictures: { choice: number; note: string }[]
} {
  const choices: { text: string; feedback?: string }[] = []
  const flagged: number[] = []
  const pictures: { choice: number; note: string }[] = []

  asArray(cfg.choices ?? cfg.options ?? cfg.answers).forEach((entry) => {
    if (typeof entry === 'string') {
      const text = asString(entry)
      if (text) choices.push({ text })
      return
    }
    if (typeof entry !== 'object' || entry === null) return

    const c = entry as Record<string, unknown>
    // An option that is a picture has no words of its own, and is kept with
    // none rather than with its description, which is not what the paper says.
    const picture = asString(c.picture)
    const text =
      asString(c.text) ??
      asString(c.option) ??
      asString(c.label) ??
      asString(c.answer) ??
      (picture === undefined ? undefined : '')
    if (text === undefined) return
    if (picture !== undefined) pictures.push({ choice: choices.length, note: picture })

    const feedback = asString(c.feedback) ?? asString(c.why) ?? asString(c.explanation)
    if (c.correct === true || c.isCorrect === true) flagged.push(choices.length)
    choices.push(feedback === undefined ? { text } : { text, feedback })
  })

  return { choices, flagged, pictures }
}

function readChoices(cfg: Record<string, unknown>, repairs: string[]): QuestionConfig {
  const { choices, flagged: allFlagged } = readChoiceList(cfg)
  const flagged = allFlagged[0]

  const out: QuestionConfig = { choices }
  const correct = readCorrectIndex(cfg.correctAnswer ?? cfg.correct ?? cfg.answer, choices, repairs)

  if (correct !== undefined) {
    out.correctAnswer = correct
  } else if (flagged !== undefined) {
    out.correctAnswer = flagged
    repairs.push(
      `Took the correct option from the "correct" flag on option ${letter(flagged)}, ` +
        'because no correctAnswer was given.',
    )
  }

  if (typeof cfg.shuffle === 'boolean') out.shuffle = cfg.shuffle
  return out
}

/**
 * Work out which option is the right one, whatever form the model said it in.
 *
 * A letter and the text of the option are both unambiguous and are converted. A
 * bare number is taken at face value, because that is what the prompt asked
 * for, but a one-based list would look identical, so it is called out.
 */
function readCorrectIndex(
  value: unknown,
  choices: { text: string }[],
  repairs: string[],
): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value)) return value

  const raw = asString(value)
  if (raw === undefined) return undefined

  if (/^[A-Za-z]$/.test(raw)) {
    const index = raw.toUpperCase().charCodeAt(0) - 65
    repairs.push(`Read the correct answer "${raw}" as ${name(index, choices)}.`)
    return index
  }

  const matched = choices.findIndex((c) => c.text.toLowerCase() === raw.toLowerCase())
  if (matched >= 0) {
    repairs.push(`Matched the correct answer to ${name(matched, choices)} by its wording.`)
    return matched
  }

  const n = asNumber(raw)
  if (n !== undefined && Number.isInteger(n)) {
    repairs.push(
      `Read the correct answer "${raw}" as ${name(n, choices)}, counting from zero as ` +
        'the prompt asked. Check that is the one it meant.',
    )
    return n
  }

  repairs.push(`Could not tell which option "${raw}" means, so no answer is marked.`)
  return undefined
}

function readResponses(cfg: Record<string, unknown>, repairs: string[]): QuestionConfig {
  const { choices, flagged } = readChoiceList(cfg)
  const out: QuestionConfig = { choices }

  const stated = cfg.correctAnswers ?? cfg.correct ?? cfg.answers ?? cfg.answer
  const listed = Array.isArray(stated)
    ? stated
        .map((v) => readCorrectIndex(v, choices, repairs))
        .filter((i): i is number => i !== undefined)
    : undefined

  if (listed?.length) {
    out.correctAnswers = [...new Set(listed)].sort((a, b) => a - b)
  } else if (flagged.length > 0) {
    out.correctAnswers = flagged
    repairs.push(
      `Took the answers from the "correct" flag on option${flagged.length === 1 ? '' : 's'} ` +
        `${flagged.map(letter).join(', ')}, because no correctAnswers list was given.`,
    )
  }
  // Nothing else. An unreadable answer leaves `correctAnswers` absent, which is
  // "not recorded" rather than "none", and both the guide and the checker say
  // so. Filling in an empty array here would assert that no option is an
  // answer, which is the failure #64 was about wearing different clothes.

  if (typeof cfg.shuffle === 'boolean') out.shuffle = cfg.shuffle
  return out
}

/**
 * Two columns, and the links between them.
 *
 * The links arrive in every shape a model can invent, so `matches` is read from
 * the item, from a `pairs` list of two texts, and from a `1: "C"` style map.
 * What none of them may do is invent a link that was not given: an unmatched
 * item stays unmatched.
 */
function readMatching(cfg: Record<string, unknown>, repairs: string[]): QuestionConfig {
  const options: { text: string }[] = []
  asArray(cfg.options ?? cfg.right ?? cfg.matches).forEach((entry) => {
    const text =
      typeof entry === 'string'
        ? asString(entry)
        : typeof entry === 'object' && entry !== null
          ? (asString((entry as Record<string, unknown>).text) ??
            asString((entry as Record<string, unknown>).option) ??
            asString((entry as Record<string, unknown>).label))
          : undefined
    if (text !== undefined) options.push({ text })
  })

  const items: MatchItem[] = []
  asArray(cfg.items ?? cfg.left ?? cfg.pairs).forEach((entry) => {
    if (typeof entry === 'string') {
      const text = asString(entry)
      if (text) items.push({ text })
      return
    }
    if (typeof entry !== 'object' || entry === null) return

    const e = entry as Record<string, unknown>
    const text = asString(e.text) ?? asString(e.item) ?? asString(e.left) ?? asString(e.label)
    if (text === undefined) return

    // A `pairs` entry names its partner's wording rather than its position, and
    // that wording may not be in `options` yet — a model that answers with
    // pairs alone often gives no separate option list at all.
    const partner = asString(e.right) ?? asString(e.match) ?? asString(e.answer)
    if (partner !== undefined) {
      let at = options.findIndex((o) => o.text.toLowerCase() === partner.toLowerCase())
      if (at < 0) {
        at = options.length
        options.push({ text: partner })
        repairs.push(
          `Added "${partner}" to the lettered column, from the pair given for "${text}".`,
        )
      }
      items.push({ text, matches: [at] })
      return
    }

    const raw = e.matches ?? e.links ?? e.matchIndexes
    if (raw === undefined) {
      items.push({ text })
      return
    }
    const matched = asArray(raw)
      .map((v) => readCorrectIndex(v, options, repairs))
      .filter((i): i is number => i !== undefined && i >= 0 && i < options.length)
    items.push(matched.length ? { text, matches: [...new Set(matched)] } : { text })
  })

  const out: QuestionConfig = { items, options }
  if (typeof cfg.shuffle === 'boolean') out.shuffle = cfg.shuffle
  return out
}

function readTrueFalse(cfg: Record<string, unknown>, repairs: string[]): QuestionConfig {
  const out: QuestionConfig = {}
  const raw = cfg.correctAnswer ?? cfg.correct ?? cfg.answer

  if (typeof raw === 'boolean') {
    out.correctAnswer = raw
  } else {
    const word = asString(raw)?.toLowerCase()
    if (word === 'true' || word === 't' || word === 'yes' || raw === 1) {
      out.correctAnswer = true
      repairs.push(`Read the answer "${String(raw)}" as true.`)
    } else if (word === 'false' || word === 'f' || word === 'no' || raw === 0) {
      out.correctAnswer = false
      repairs.push(`Read the answer "${String(raw)}" as false.`)
    }
  }

  const yes = asString(cfg.feedbackTrue)
  const no = asString(cfg.feedbackFalse)
  if (yes) out.feedbackTrue = yes
  if (no) out.feedbackFalse = no
  return out
}

function readWritten(cfg: Record<string, unknown>, repairs: string[]): QuestionConfig {
  const out: QuestionConfig = {}

  const lines = asNumber(cfg.answerLines ?? cfg.lines)
  if (lines !== undefined && lines >= 0) out.answerLines = Math.round(lines)

  const parts: QuestionPart[] = []
  let unlabelled = 0
  asArray(cfg.parts ?? cfg.subQuestions).forEach((entry, i) => {
    if (typeof entry !== 'object' || entry === null) return
    const p = entry as Record<string, unknown>
    const text = asString(p.text) ?? asString(p.question) ?? asString(p.prompt)
    if (text === undefined) return

    let label = asString(p.label) ?? asString(p.part)
    if (label === undefined) {
      label = `(${String.fromCharCode(97 + i)})`
      unlabelled += 1
    }

    const part: QuestionPart = { label, text, marks: asNumber(p.marks) ?? 0 }
    const partLines = asNumber(p.answerLines)
    if (partLines !== undefined && partLines >= 0) part.answerLines = Math.round(partLines)
    Object.assign(
      part,
      readSampleStimulus(p.sampleStimulus, asString(p.sampleAnswer) ?? asString(p.answer), repairs),
    )
    const working = readWorking(p.working, repairs)
    if (working) part.working = working
    // Read rather than dropped without a word, which is what happened before
    // #136: a paper printing code inside part (b) alone lost it.
    const stimulus = readStimulus(p.stimulus, repairs)
    if (stimulus.length > 0) part.stimulus = stimulus
    parts.push(part)
  })

  if (unlabelled > 0) {
    repairs.push(
      `Labelled ${unlabelled === 1 ? 'a part' : `${unlabelled} parts`} (a), (b), (c) in the ` +
        'order they came back, because none was given.',
    )
  }
  if (parts.length > 0) out.parts = parts
  return out
}

function readTable(cfg: Record<string, unknown>, repairs: string[]): QuestionConfig {
  const columns = strings(cfg.columns ?? cfg.headings ?? cfg.headers)

  // Counted across the whole table so the repair is reported once, not per row.
  const flat = { count: 0 }
  const rows: TableRow[] = []
  for (const entry of asArray(cfg.rows)) {
    if (typeof entry === 'string') {
      const label = asString(entry)
      if (label) rows.push({ label })
      continue
    }
    if (typeof entry !== 'object' || entry === null) continue

    const r = entry as Record<string, unknown>
    const label = asString(r.label) ?? asString(r.prompt) ?? asString(r.item) ?? asString(r.cell)
    if (label === undefined) continue

    const row: TableRow = { label }
    const cells = readCells(r, flat)
    if (cells.length > 0) row.cells = cells
    const marks = asNumber(r.marks)
    if (marks !== undefined) row.marks = marks
    rows.push(row)
  }

  if (flat.count > 0) {
    repairs.push(
      `${flat.count} row${flat.count === 1 ? '' : 's'} gave one flat list of answers ` +
        'for the whole row rather than one list per column, so it was read as the ' +
        'answers for the second column. Check the later columns before printing.',
    )
  }

  return { columns, rows }
}

/**
 * A row's answers, one list per answer column.
 *
 * A model asked for `cells` will sometimes still send the flat `answers` the
 * shape used to have. That is unambiguous for a two-column table and a guess
 * beyond it, so it is read into the first answer column and reported rather
 * than spread across all of them, which is the bug this shape replaced.
 */
function readCells(r: Record<string, unknown>, flat: { count: number }): TableCell[] {
  const given = asArray(r.cells)
  if (given.length > 0) {
    return given.map((c) => {
      if (typeof c === 'string') {
        const one = asString(c)
        return one ? { answers: [one] } : {}
      }
      if (typeof c !== 'object' || c === null) return {}
      const answers = strings(
        (c as Record<string, unknown>).answers ?? (c as Record<string, unknown>).answer,
      )
      return answers.length > 0 ? { answers } : {}
    })
  }

  const answers = strings(r.answers ?? r.answer)
  if (answers.length === 0) return []
  flat.count += 1
  return [{ answers }]
}

function readDrawing(cfg: Record<string, unknown>, repairs: string[]): QuestionConfig {
  const out: QuestionConfig = {}

  const subtype = asString(cfg.subtype ?? cfg.kind)?.toLowerCase()
  if (subtype !== undefined) {
    if (DRAWING_SUBTYPES.includes(subtype)) out.subtype = subtype
    else repairs.push(`Dropped the drawing kind "${subtype}", which Klunk cannot print.`)
  }

  const instructions = asString(cfg.instructions)
  if (instructions) out.instructions = instructions

  const space = readSpace(cfg.spaceMm ?? cfg.space)
  if (space) out.spaceMm = space
  if (cfg.grid === true) out.grid = true

  return out
}

function readSpace(value: unknown): [number, number] | undefined {
  if (Array.isArray(value) && value.length >= 2) {
    const w = asNumber(value[0])
    const h = asNumber(value[1])
    if (w !== undefined && h !== undefined) return [w, h]
    return undefined
  }
  if (typeof value === 'object' && value !== null) {
    const o = value as Record<string, unknown>
    const w = asNumber(o.width ?? o.widthMm)
    const h = asNumber(o.height ?? o.heightMm)
    if (w !== undefined && h !== undefined) return [w, h]
  }
  return undefined
}

/* ---------------------------------------------------------------- coercions */

/**
 * Whether a raw reply entry has a part with something to ask, wherever the
 * reply put its parts. Read before the config is, so that a question with
 * neither a stem nor parts is turned away before it is given an id.
 */
function partsAsk(src: Record<string, unknown>): boolean {
  const cfg =
    typeof src.config === 'object' && src.config !== null && !Array.isArray(src.config)
      ? (src.config as Record<string, unknown>)
      : {}
  return asArray(cfg.parts ?? cfg.subQuestions ?? src.parts ?? src.subQuestions).some((entry) => {
    if (typeof entry !== 'object' || entry === null) return false
    const p = entry as Record<string, unknown>
    return (asString(p.text) ?? asString(p.question) ?? asString(p.prompt)) !== undefined
  })
}

export function asString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed ? trimmed : undefined
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

export function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string') return undefined
  // "3 marks" is a number with a word after it, not a number.
  const match = /^-?\d+(\.\d+)?/.exec(value.trim())
  if (!match) return undefined
  const n = Number(match[0])
  return Number.isFinite(n) ? n : undefined
}

export function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  return value === undefined || value === null ? [] : [value]
}

export function strings(value: unknown): string[] {
  const out: string[] = []
  for (const entry of asArray(value)) {
    const text = asString(entry)
    if (text !== undefined) out.push(text)
  }
  return out
}

function letter(i: number): string {
  return String.fromCharCode(65 + i)
}

/** An option named the way a teacher checking the repair would look for it. */
function name(index: number, choices: { text: string }[]): string {
  const text = choices[index]?.text
  return text === undefined
    ? `option ${index + 1}, which is not one of the options given`
    : `option ${letter(index)}, "${text}"`
}
