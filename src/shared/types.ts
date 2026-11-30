/**
 * TypeScript mirrors of the JSON formats in schemas/.
 *
 * The schemas are the contract; these are the reading of it the app compiles
 * against. When the two disagree the schema wins, because it is what validates
 * a teacher's file.
 *
 * Everything optional here is optional in the schema too. A file written by
 * hand, or by an AI a teacher pasted into, will be missing fields, and the app
 * has to survive that rather than assume its own generator produced it.
 */

import { oneLine, plainText } from './richtext'

/**
 * A closed list, grown by evidence.
 *
 * The alternative — a profile declaring its own types — was considered and
 * refused (#32). It buys a label and nothing else: `render.tsx` would fall to
 * its default and rule blank lines under a question headed *Matching*, and
 * every exhaustive switch here would stop meaning anything. A type is four
 * things at once — a schema, a validation, a printing and a way to write one —
 * and a faculty that cannot have all four is better served by an honest
 * `short_answer` than by a word that prints wrongly.
 *
 * So the rule for adding one is the rule every reader in this repository
 * follows: a real examination prints it, and Klunk can print it back.
 * `profile.questionTypes` hides the rest, which is why a closed list costs a
 * Mathematics teacher nothing.
 */
export type QuestionType =
  | 'multiple_choice'
  | 'multiple_response'
  | 'matching'
  | 'true_false'
  | 'short_answer'
  | 'extended_response'
  | 'table'
  | 'drawing'

export const QUESTION_TYPES: readonly QuestionType[] = [
  'multiple_choice',
  'multiple_response',
  'matching',
  'true_false',
  'short_answer',
  'extended_response',
  'table',
  'drawing',
] as const

export const QUESTION_TYPE_LABELS: Record<QuestionType, string> = {
  multiple_choice: 'Multiple choice',
  multiple_response: 'Multiple response',
  matching: 'Matching',
  true_false: 'True or false',
  short_answer: 'Short answer',
  extended_response: 'Extended response',
  table: 'Table',
  drawing: 'Drawing',
}

/**
 * The types an examination numbers inline, `10  Which of the following …`,
 * rather than heading `Question 10 (1 mark)`.
 *
 * Read off the Enterprise Computing papers, where questions 1 to 15 are one
 * run of three types under three rubrics and print identically apart from the
 * options beneath them; and off eleven years of Design and Technology, whose
 * Section I is ten of the first kind.
 */
export function printsInline(type: QuestionType): boolean {
  return (
    type === 'multiple_choice' ||
    type === 'multiple_response' ||
    type === 'matching' ||
    type === 'true_false'
  )
}

/* ------------------------------------------------------------------ syllabus */

export interface SyllabusPoint {
  id: string
  text: string
  ownedBy?: string
  /**
   * The point this one sits under, where the syllabus nests its content.
   * Flat array, stated relation: a reader that does not care about depth is
   * unaffected, and an id never moves because it gained or lost a parent.
   */
  parent?: string
  /** General capabilities the syllabus prints against this point. */
  capabilities?: string[]
}

export interface SyllabusTopic {
  id: string
  name: string
  text?: string
  /** Section or focus area. Textiles and Industrial Technology both use these. */
  group?: string
  outcomes?: string[]
  /** The question the syllabus frames this topic with, where it prints one. */
  inquiryQuestion?: string
  /** Capabilities printed against the topic rather than against one of its points. */
  capabilities?: string[]
  points?: SyllabusPoint[]
  skills?: string[]
}

export interface SyllabusOutcome {
  code: string
  text: string
}

export interface SyllabusCourse {
  id: string
  name: string
  indicativeHours?: number
  outcomes?: SyllabusOutcome[]
  topics: SyllabusTopic[]
}

export interface Syllabus {
  formatVersion: string
  type: 'klunk_syllabus'
  id: string
  name: string
  framework: string
  authority?: string
  syllabusVersion?: string
  /**
   * What this syllabus calls the division a topic's `group` names. Recorded
   * from the document rather than derived from the framework, because NESA
   * itself uses two words for it and the IB uses a third.
   */
  groupLabel?: string
  source?: {
    title?: string
    url?: string
    retrieved?: string
    licence?: string
    redistributable?: boolean
  }
  courses: SyllabusCourse[]
}

/* -------------------------------------------------------------------- school */

/**
 * One place a student writes who they are.
 *
 * Two shapes, taken from the two real covers rather than invented: a label with
 * writing space under it, which is what an internal exam prints for `Name` and
 * `Class`, and a grid of single-character cells, which is what a student number
 * is printed as.
 */
export interface IdentificationField {
  label: string
  kind: 'write' | 'boxes'
  /** Cells, for `boxes`. Eight is what the 2025 Visual Arts trial prints. */
  boxes?: number
  /**
   * Repeat at the top of every page rather than on the cover alone.
   *
   * A paper is split into piles for marking, so every sheet has to say whose it
   * is. That is why the Visual Arts grid is page furniture and its General
   * Instructions are not.
   */
  onEveryPage?: boolean
}

/**
 * The branding shared by every paper in one folder.
 *
 * A logo is one file and a school is one school, so this is folder-level rather
 * than per profile: a teacher across four year groups has four profiles and
 * would otherwise attach the same logo four times.
 */
export interface School {
  formatVersion: string
  type: 'klunk_school'
  name: string
  /** Relative to this file, so a folder copied elsewhere carries its logo. */
  logoFile?: string
  logoWidthMm?: number
  identification?: IdentificationField[]
}

/* ------------------------------------------------------------------ settings */

/** One folder's own choices. `schemas/settings.schema.json` has the reasons. */
export interface Settings {
  formatVersion: string
  type: 'klunk_settings'
  name?: string
  /** From the folder root, unlike a logo, because it is a place in the folder and not beside a file. */
  defaultBank?: string
}

/* ------------------------------------------------------------------- profile */

export interface ProfileSection {
  id: string
  name: string
  marks: number
  suggestedMinutes?: number
  instructions?: string
  questionTypes?: QuestionType[]
  /** How many questions the section prints. In a choice section, how many are offered. */
  questionCount?: number
  minQuestions?: number
  maxQuestions?: number
  marksPerQuestion?: number
  /**
   * How many of this section's questions a student answers, where they are
   * alternatives.
   *
   * Absent means every one, which is what every section written before this
   * field meant and has to keep meaning. `Attempt ONE question from Questions
   * 4–9` is `chooseCount: 1` over six offered.
   *
   * Every alternative must be worth the same, or the marks a student can earn
   * would depend on which one they picked. `checkPaper` enforces it rather than
   * assuming it.
   */
  chooseCount?: number
}

export interface Profile {
  formatVersion: string
  type: 'klunk_profile'
  id: string
  name: string
  syllabusId?: string
  /**
   * Which course of that syllabus, where the paper is for one of them.
   *
   * A subject runs across several years and each year sets its own papers, so a
   * profile that names only the subject cannot tell a Year 9 question from a
   * Year 10 one. Absent means the whole model, which is what every profile
   * written before this field meant and must keep meaning.
   */
  courseId?: string
  paper: {
    totalMarks: number
    readingMinutes?: number
    workingMinutes?: number
    instructions?: string[]
    /**
     * How this kind of paper's cover differs from the folder's `school.json`.
     *
     * The two covers this was built from share a skeleton and differ in exactly
     * these two ways, so everything else stays in one place rather than being
     * repeated per profile.
     */
    cover?: {
      identification?: IdentificationField[]
      marksAwardedColumn?: boolean
      answerSheet?: boolean
    }
    /**
     * Whether numbers start again at 1 in each section. The faculty's banded
     * mathematics tasks do, and a NESA paper's run on (#225).
     */
    numbering?: 'continuous' | 'bySection'
    /**
     * How many sections a student sits, where they sit a few of the bands
     * printed. Absent means every section, as before (#225).
     */
    sectionsSat?: number
    sections: ProfileSection[]
  }
  questionTypes?: QuestionType[]
  marks?: {
    wholeNumberTotals?: boolean
    partMarkGranularity?: number
  }
  print?: {
    paperSize?: string
    marginsMm?: [number, number, number, number]
    answerLineSpacingMm?: number
    linesPerMark?: number
  }
}

/* ---------------------------------------------------------------------- bank */

/**
 * Where an image sits across the text column.
 *
 * Australian English, because this is Klunk's own schema and not CSS. Absent
 * means `centre`: it is what the examinations print, so it is the value nobody
 * has to write down, and a bank written before the field existed takes it.
 */
export type StimulusAlign = 'left' | 'centre' | 'right'

export const STIMULUS_ALIGNS: readonly StimulusAlign[] = ['left', 'centre', 'right'] as const

export const STIMULUS_ALIGN_LABELS: Record<StimulusAlign, string> = {
  left: 'Left',
  centre: 'Centre',
  right: 'Right',
}

export interface Stimulus {
  kind: 'image' | 'text' | 'code'
  file?: string
  /** A text stimulus's prose, or a code stimulus's program with its indentation. */
  text?: string
  caption?: string
  alt?: string
  /** Images only. A text stimulus prints as a block quote with a rule down it. */
  align?: StimulusAlign
  maxHeightMm?: number
  /**
   * Code only. Absent means numbered, because "line 2" is why a question prints
   * code at all, so only `false` is ever written down.
   */
  lineNumbers?: boolean
}

/**
 * Where this image prints, resolved.
 *
 * The default lives here rather than in each of the three places that render an
 * image, so the printed paper, the printed marking guide and the preview cannot
 * come to different answers about a field none of them wrote.
 */
export function alignOf(stimulus: Stimulus): StimulusAlign {
  return stimulus.align ?? 'centre'
}

export interface MarkCriterion {
  /** The mark, or the bottom of the band where `marksTo` is present. */
  marks: number
  /**
   * What a response in this band does.
   *
   * A NESA band is two or three separate points rather than one sentence, so a
   * newline separates them and the guide prints the list the guidelines print.
   */
  description: string
  /**
   * The top of a band, so `13–15` is 13 and 15.
   *
   * Every HSC extended response is banded and from 2018 a six-mark short answer
   * is too, so this is ordinary rather than exotic. Collapsing a band to one
   * number prints a marking guide that disagrees with the examination on the
   * page a marker actually reads.
   */
  marksTo?: number
}

/** One line of a worked solution, and the marks a marker gives on it (#224). */
export interface WorkingStep {
  text: string
  /** 0.5 for a half mark. Absent on a line that earns nothing by itself. */
  marks?: number
}

/**
 * One complete way to the answer.
 *
 * A list rather than a paragraph because that is how a mathematics solution is
 * written and marked: line by line, with the mark beside the line that earns
 * it. Mimir reveals it a line at a time, so a student checks their own line
 * before seeing the next. Shaped as Mimir's `release.schema.json` shapes it,
 * so a release copies it as it stands.
 */
export interface WorkingMethod {
  /** Names a method where there are several: `Using Pythagoras`. */
  label?: string
  steps: WorkingStep[]
}

/** Where to practise, as a faculty paper prints it beside the question: `Std/Sup Ex 2E`. */
export interface TextbookRef {
  course?: string
  exercise: string
}

export interface QuestionPart {
  label: string
  text: string
  marks: number
  answerLines?: number
  sampleAnswer?: string
  /** This part's worked solution. See `markingGuide.working`. */
  working?: WorkingMethod[]
  /** A marking guide marks part by part, under its own `Question 11 (a)` heading. */
  criteria?: MarkCriterion[]
  /**
   * What this part alone refers to, printed between what it asks and its lines.
   *
   * The 2025 HSC Biology paper prints Question 28 with one picture before part
   * (a), one inside (a) and one inside (b), on three pages; a question-level list
   * cannot say that, and prints all three above the stem. On the part for the
   * reason `criteria` are on it — a pointer from a stimulus to a part label can
   * dangle, and a part deleted would leave one behind.
   */
  stimulus?: Stimulus[]
  /** The model drawing or program for this part's guide. See `markingGuide.sampleStimulus`. */
  sampleStimulus?: Stimulus[]
}

/** Every wording a marker should accept in one cell of a table. */
export interface TableCell {
  answers?: string[]
}

export interface TableRow {
  label: string
  /**
   * One entry per answer column, in order.
   *
   * The first column holds the label, so a three-column table carries two
   * cells. A row used to hold one flat list of answers for the whole row, which
   * printed the same thing in every answer column once there were more than
   * two; the marking guide was wrong and nothing said so.
   */
  cells?: TableCell[]
  marks?: number
}

/** One row of a matching question's numbered column. */
export interface MatchItem {
  text: string
  /**
   * Indices into `options`. An array because the 2024 Enterprise Computing
   * paper's rubric permits it — "Multiple lines can start and end from any
   * item" — even though every question printed in 2024 and 2025 is one-to-one.
   *
   * Absent means the answer was never recorded, which is what a paper
   * transcribed without its markscheme gives. It never stands for "links to
   * nothing".
   */
  matches?: number[]
}

/**
 * One lettered option of a multiple-choice or multiple-response question.
 *
 * `image` is a choice that is a picture, or has one (#238): a mathematics paper
 * asks which of four drawn shapes is a cross-section, lettered with no words.
 * `text` is then allowed to be empty, and stays a string so that nothing which
 * reads a choice's words has to ask first whether there are any.
 */
export interface Choice {
  text: string
  image?: Stimulus
  feedback?: string
}

export interface QuestionConfig {
  /** multiple_choice */
  choices?: Choice[]
  correctAnswer?: number | boolean
  shuffle?: boolean
  /** multiple_response, alongside `choices` and `shuffle` */
  correctAnswers?: number[]
  /** matching */
  items?: MatchItem[]
  options?: { text: string }[]
  /** true_false */
  feedbackTrue?: string
  feedbackFalse?: string
  /** written */
  answerLines?: number
  parts?: QuestionPart[]
  /** drawing */
  subtype?: string
  instructions?: string
  spaceMm?: [number, number]
  grid?: boolean
  /** table */
  columns?: string[]
  rows?: TableRow[]
  blankCells?: boolean
}

export interface Question {
  id: string
  questionType: QuestionType
  questionText: string
  marks: number
  difficulty?: number
  syllabus?: {
    syllabusId?: string
    courseId?: string
    topicIds?: string[]
    pointIds?: string[]
  }
  outcomes?: string[]
  tags?: string[]
  stimulus?: Stimulus[]
  markingGuide?: {
    sampleAnswer?: string
    /**
     * A model answer that words cannot carry: a flowchart, a wireframe, a
     * program whose indentation is its meaning (#141, #142). Printed on the
     * guide only, after `sampleAnswer`, by the same renderer as the paper's
     * stimulus. Image and code only: words belong in `sampleAnswer`.
     */
    sampleStimulus?: Stimulus[]
    criteria?: MarkCriterion[]
    /**
     * What a marker should accept, one point per entry.
     *
     * Every question in a NESA marking guideline ends with an `Answers could
     * include:` list and it is the longest part of it. Apart from `notes`, which
     * is an aside about how to mark: this is the substance being marked against.
     */
    answersCouldInclude?: string[]
    /** The worked solution, one line per step; more than one method where a paper accepts several. */
    working?: WorkingMethod[]
    notes?: string
  }
  textbookRefs?: TextbookRef[]
  source?: {
    origin?: 'authored' | 'extracted' | 'adapted'
    paper?: string
    year?: number
    questionNumber?: string
    /**
     * The section the question sits in, where the paper numbers each from 1
     * (#208). Absent where the number alone finds the question, as on a NESA
     * paper.
     */
    section?: string
    copyright?: string
  }
  config?: QuestionConfig
}

export interface Bank {
  formatVersion: string
  type: 'klunk_bank'
  name?: string
  syllabusId?: string
  questions: Question[]
}

/* --------------------------------------------------------------------- paper */

export interface PaperRefObject {
  file: string
  questionId: string
  marksOverride?: number
  /**
   * A heading printed above this question, and above every one after it until
   * another group is named.
   *
   * On the paper rather than on the question, because the same question can sit
   * under a different heading on another paper. The Visual Arts trial heads its
   * alternatives `Practice`, `Conceptual Framework` and `Frames`.
   */
  group?: string
  /**
   * Where this question's pictures print on this paper. Absent means under the
   * question, as always.
   *
   * `back` moves every image stimulus, the question's and its parts', to a page
   * after the last question, and leaves a line saying where to find it. Text and
   * code stay. On the paper rather than the question because it is a layout
   * decision: the same picture may fit on the page in another paper (#146). A
   * name rather than a boolean so the Plates Booklet (#55) can be a second value.
   */
  stimulusAt?: 'back'
  note?: string
}

export type PaperRef = string | PaperRefObject

export interface PaperSection {
  profileSectionId?: string
  title?: string
  subtitle?: string
  instructions?: string
  refs: PaperRef[]
}

export interface Paper {
  formatVersion: string
  type: 'klunk_paper'
  id: string
  title: string
  subtitle?: string
  profileId?: string
  /**
   * The per-paper half of the cover.
   *
   * `name` and `logoFile` override the folder's `school.json` for this paper
   * alone; the rest is only ever a fact about this paper. `logoFile` is relative
   * to the paper file rather than to `school.json`, because that is where it
   * sits.
   */
  school?: {
    name?: string
    course?: string
    yearGroup?: string
    date?: string
    logoFile?: string
  }
  readingMinutes?: number
  workingMinutes?: number
  instructions?: string[]
  status?: 'draft' | 'final' | 'used'
  /**
   * Which shuffle orders its options (#143). Absent is the first, which every
   * paper made before it was printed with; see `ShuffleVersion` in papers/paper.ts.
   */
  shuffleVersion?: 1 | 2
  sections: PaperSection[]
  notes?: string
  /**
   * The past paper this one was read in from (#249). Absent on a paper built
   * in Klunk. Its questions carry the same examination and year, which is what
   * the release screen offers them under, so a paper holding this is not
   * offered for release as well.
   */
  source?: {
    paper: string
    year?: number
    /** Folder-relative, the document it was read from. */
    document?: string
  }
}

/* ------------------------------------------------------------------ manifest */

/**
 * What a document turned out to be.
 *
 * Deliberately the three things a teacher hands Klunk, and not a taxonomy of
 * documents. `marking guide` covers a NESA marking guide and a grid-of-answers
 * markscheme alike, because the two are one slot on screen.
 */
export type DocumentPurpose = 'syllabus' | 'paper' | 'marking guide'

/** One document Klunk has opened, and what came of it. */
export interface DocumentEntry {
  /** Folder-relative, as the scan reports it. */
  path: string
  /** What a reader made of it. Set only on success. */
  readAs?: DocumentPurpose
  /** The slots that have refused it, which is knowledge too. */
  refusedAs?: DocumentPurpose[]
  /** The bank or model its content ended up in, most recent only. */
  into?: string
  /** ISO date, local, of the last thing that happened to it. */
  when?: string
}

/**
 * A cache of what each document in the folder is, and nothing more.
 *
 * It holds no content, decides nothing, and every fact in it can be worked out
 * again by opening the document. Deleting it costs a stale sort order until it
 * refills. That is what licenses the loose handling everywhere else in this
 * file's neighbourhood: a manifest that will not parse is ignored rather than
 * reported, and an entry whose file has gone is dropped rather than mourned.
 */
export interface Manifest {
  formatVersion: string
  type: 'klunk_manifest'
  documents: DocumentEntry[]
}

/* ------------------------------------------------------------------- release */

/**
 * One imported exam as it was last released to students (#150).
 *
 * Kept so the release screen opens where the last visit left it, and so the
 * date sat is on record: it is what decided the questions could go.
 */
export interface LedgerExam {
  /**
   * `source.paper|source.year`, which is how an imported exam is found again,
   * or `paper:` and the id of a paper built in Klunk.
   */
  key: string
  /** ISO date, entered by the teacher: the day the last class sat it. */
  dateSat?: string
  title?: string
  subject?: string
  yearLevel?: number
  /** The release file, relative to the student folder. */
  file?: string
  releasedOn?: string
  /** Whether a built paper's sections went to students as bands, so the next release offers the same. */
  sectionsAreBands?: boolean
}

/** One question a teacher approved for students, and what they approved. */
export interface LedgerQuestion {
  id: string
  /** The `LedgerExam.key` it was released under. */
  exam: string
  /** A name the teacher typed. Klunk has no accounts: a record, not a control. */
  approvedBy: string
  approvedOn: string
  /**
   * Of what students were given, not of the bank question, so editing a
   * marker's note does not flag a question students never saw the note of.
   */
  hash: string
  /**
   * The marker's comment to students on this question in this exam (#224),
   * such as the mistake most of them made.
   *
   * Here rather than on the bank question because it is about one cohort: the
   * same question on next year's paper is marked again and earns its own
   * comment, and must not carry this one to students who never sat this exam.
   */
  markerComment?: string
}

/**
 * What has been released to students, in the faculty folder.
 *
 * Found by its fixed path, as the manifest is, and never in the student
 * folder: who approved what is for teachers.
 */
export interface ReleaseLedger {
  formatVersion: string
  type: 'klunk_release_ledger'
  exams: LedgerExam[]
  questions: LedgerQuestion[]
}

/* ------------------------------------------------------------------ in-memory */

/** A loaded file, kept with its path so it can be written back to the same place. */
export interface Loaded<T> {
  path: string
  data: T
}

/** A question plus where it came from, which is what a paper ref needs. */
export interface QuestionRef {
  question: Question
  /** Path of the bank file, relative to the content folder. */
  file: string
  /**
   * Explicitly `| undefined` rather than plain optional: a bank need not be
   * named, and under exactOptionalPropertyTypes "absent" and "present but
   * undefined" are different things.
   */
  bankName?: string | undefined
  /**
   * Which syllabus this question belongs to: its own if it says, otherwise its
   * bank's default. Undefined when neither says, which is a real state — the
   * two untagged questions in the development bank are in it.
   *
   * Needed because a topic id is only unique inside its own model. Design and
   * Technology and Textiles both number their HSC topics `HSC-01` upwards, so
   * `topicIds.includes('HSC-01')` alone matches questions from either subject.
   */
  syllabusId?: string | undefined
}

/**
 * What to call a question in a list.
 *
 * Normally its own text. A question that is entirely its parts has none — the
 * 2016, 2018 and 2019 HSC papers each print one that way — and every list in the
 * app would otherwise show a blank row for it. Falling back to the parts is what
 * the paper itself does: the reader's first sight of the question is `(a)`.
 */
export function questionLabel(q: Question): string {
  // Every list that shows this clamps it to two lines, so a table in the stem
  // has to arrive as its cells rather than as rows of pipes (#88).
  const own = plainText(q.questionText)
  if (own) return own
  const parts = (q.config?.parts ?? []).filter((p) => p.text.trim())
  if (parts.length === 0) return '(no question text)'
  return parts.map((p) => `(${p.label}) ${plainText(p.text)}`).join('  ')
}

/**
 * `questionLabel` with its marks and formulas kept, for a list to draw with
 * `Inline` (#273). `questionLabel` stays the plain string, for a tooltip, a
 * search or anywhere else markup would print as typed.
 */
export function questionLabelSource(q: Question): string {
  const own = oneLine(q.questionText)
  if (own) return own
  const parts = (q.config?.parts ?? []).filter((p) => p.text.trim())
  if (parts.length === 0) return '(no question text)'
  return parts.map((p) => `(${p.label}) ${oneLine(p.text)}`).join('  ')
}

/** Everything a search over question text should look at, parts included. */
export function questionHaystack(q: Question): string {
  return [q.questionText, ...(q.config?.parts ?? []).map((p) => p.text)]
    .map(plainText)
    .join(' ')
    .toLowerCase()
}

/**
 * Every stimulus a question carries, its parts' included, and the model drawings
 * on its marking guide, whose files have to be loaded just the same.
 *
 * One place knows that a picture can hang off a part, so the next thing that has
 * to find them all cannot quietly miss half. That is not hypothetical: an image
 * `scanFolder` does not load prints as a grey box naming a file that is sitting
 * right there in the folder, which is a fault with nothing on screen to explain
 * it. Where an entry belongs matters to the renderer and to nothing else, so this
 * flattens.
 */
export function everyStimulus(q: Question): Stimulus[] {
  return stimulusList(q).map((s) => s.item)
}

/**
 * Whether a guide, or one part of one, holds a model answer of any kind.
 *
 * Four places asked this separately and each counted only the text, so a guide
 * carrying a drawn model answer still said "No sample answer recorded" (#142).
 */
export function hasSample(g?: {
  sampleAnswer?: string
  sampleStimulus?: Stimulus[]
  working?: WorkingMethod[]
}): boolean {
  return Boolean(
    g?.sampleAnswer?.trim() ||
    g?.sampleStimulus?.length ||
    g?.working?.some((m) => m.steps.some((s) => s.text.trim())),
  )
}

/**
 * The part an owner names, or null where nothing answers to it.
 *
 * A picture is attached to a part by index rather than by label, because a label
 * is a field the teacher is editing at the same moment. An index can go stale —
 * the type changes away from a written one and the parts go with it — and the
 * answer then is the question rather than nothing, so a picture is never lost by
 * a change made somewhere else on the form.
 */
export function stimulusOwner(at: number | null, parts: number): number | null {
  return at !== null && at >= 0 && at < parts ? at : null
}

/**
 * Where one stimulus prints: the question or a part, on the paper or, with
 * `guide`, as that one's model answer on the marking guide only.
 *
 * `guide` is a flag beside `at` rather than a third kind of owner, so a model
 * drawing is moved between the question and a part by the same select as any
 * other picture, and the save path copies its file without knowing the
 * difference.
 *
 * `choice` is the third place a picture can hang: one lettered option of a
 * multiple-choice or multiple-response question (#238). It is an index into the
 * choices, and wins over `at` and `guide` where it names a choice that exists.
 */
export interface PlacedStimulus {
  item: Stimulus
  at: number | null
  guide?: boolean
  choice?: number
}

/** One entry per stimulus, each saying what it hangs off. `placeStimulus` undoes it. */
export function stimulusList(q: Question): PlacedStimulus[] {
  const parts = q.config?.parts ?? []
  return [
    ...(q.stimulus ?? []).map((item) => ({ item, at: null })),
    ...parts.flatMap((p, at) => (p.stimulus ?? []).map((item) => ({ item, at }))),
    ...(q.markingGuide?.sampleStimulus ?? []).map((item) => ({ item, at: null, guide: true })),
    ...parts.flatMap((p, at) =>
      (p.sampleStimulus ?? []).map((item) => ({ item, at, guide: true })),
    ),
    ...(q.config?.choices ?? []).flatMap((c, choice) =>
      c.image ? [{ item: c.image, at: null, choice }] : [],
    ),
  ]
}

/**
 * Put each stimulus where it belongs: on the question, or on one of its parts.
 *
 * Both routes into a bank come through here, the question editor's list and the
 * extractor's crops, so a picture cannot sit in one place on screen and another
 * in the file. A part is rewritten either way, since a picture moved *off* a part
 * has to come off it as well as land somewhere else.
 */
export function placeStimulus(question: Question, items: PlacedStimulus[]): Question {
  const parts = question.config?.parts ?? []
  const choices = question.config?.choices ?? []
  // A choice holds one picture. A second, or one naming a choice that has gone,
  // falls to the question rather than out of the file.
  const onChoice = new Map<number, Stimulus>()
  const rest: PlacedStimulus[] = []
  for (const s of items) {
    const c = s.choice
    if (
      c !== undefined &&
      c >= 0 &&
      c < choices.length &&
      s.item.kind === 'image' &&
      !onChoice.has(c)
    ) {
      onChoice.set(c, s.item)
    } else if (c !== undefined) {
      rest.push({ item: s.item, at: null })
    } else {
      rest.push(s)
    }
  }
  const of = (owner: number | null, guide: boolean) =>
    rest
      .filter((s) => Boolean(s.guide) === guide && stimulusOwner(s.at, parts.length) === owner)
      .map((s) => s.item)
  const out = { ...question }
  if (choices.length > 0) {
    out.config = {
      ...(out.config ?? {}),
      choices: choices.map((choice, i) => {
        const next: Choice = { ...choice }
        const image = onChoice.get(i)
        if (image) next.image = image
        else delete next.image
        return next
      }),
    }
  }
  const own = of(null, false)
  if (own.length > 0) out.stimulus = own
  else delete out.stimulus

  const model = of(null, true)
  const guide = { ...(out.markingGuide ?? {}) }
  if (model.length > 0) guide.sampleStimulus = model
  else delete guide.sampleStimulus
  // No empty guide left behind by a model drawing taken off it.
  if (Object.keys(guide).length > 0) out.markingGuide = guide
  else delete out.markingGuide

  if (parts.length === 0) return out
  out.config = {
    ...(out.config ?? {}),
    parts: parts.map((part, i) => {
      const next: QuestionPart = { ...part }
      const mine = of(i, false)
      if (mine.length > 0) next.stimulus = mine
      else delete next.stimulus
      const sample = of(i, true)
      if (sample.length > 0) next.sampleStimulus = sample
      else delete next.sampleStimulus
      return next
    }),
  }
  return out
}

export function refKey(ref: PaperRef): string {
  return typeof ref === 'string' ? ref : `${ref.file}#${ref.questionId}`
}

/**
 * Whether two instruction lists would print identically.
 *
 * Blank lines are what a textarea leaves behind and `cover.ts` drops them before
 * printing, so they cannot count as a difference. Here rather than in `paper.ts`
 * because `validate.ts` needs it too, and `paper.ts` already imports from
 * `validate.ts` at runtime.
 */
export function sameLines(a?: string[], b?: string[]): boolean {
  const tidy = (list?: string[]) => (list ?? []).map((line) => line.trim()).filter(Boolean)
  const left = tidy(a)
  const right = tidy(b)
  return left.length === right.length && left.every((line, i) => line === right[i])
}

/**
 * What a student can earn from sections worth these marks, sitting `sat` of them.
 *
 * The best `sat` rather than the first, as with a section's alternatives. Every
 * section is meant to be worth the same and the checker says so where they are
 * not, but a total worked out from the wrong ones would add a second error.
 */
export function sittableMarks(marks: number[], sat?: number): number {
  const kept = sat === undefined ? marks : [...marks].sort((a, b) => b - a).slice(0, sat)
  return kept.reduce((sum, m) => sum + m, 0)
}

export function parseRef(ref: PaperRef): { file: string; questionId: string } | null {
  if (typeof ref !== 'string') return { file: ref.file, questionId: ref.questionId }
  const hash = ref.lastIndexOf('#')
  if (hash < 1 || hash === ref.length - 1) return null
  return { file: ref.slice(0, hash), questionId: ref.slice(hash + 1) }
}
