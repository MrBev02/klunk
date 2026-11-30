/**
 * The prompt factory: everything either side of the AI, and none of the AI.
 *
 * Klunk holds no API key and makes no request. It writes the prompt, the
 * teacher takes it to whatever their school licenses, and it reads back what
 * that returned. Both halves are on this one screen because the teacher leaves
 * the app between them and comes back; hiding the second step behind a "next"
 * button would be friction for nothing.
 *
 * The screen is deliberately unhurried about the second half. Anything the
 * model got wrong is shown against the question it belongs to, and a question a
 * bank file could not hold goes to the question editor to be fixed, which is
 * what the editor was built for. Since #105 that is narrower than every error:
 * a draft that is merely unfinished saves and says so.
 */

import type { ComponentChildren } from 'preact'
import { useEffect, useMemo, useState } from 'preact/hooks'
import type { Editing } from '../questions/editor'
import {
  bankPathFault,
  CheckList,
  CopyButton,
  DraftJumps,
  draftAnchor,
  Field,
  normaliseBankPath,
  startingBank,
  NumField,
  TopicChipLabel,
  TopicOptions,
} from '../shared/fields'
import { ingestQuestions, AI_TAG, type Draft, type Ingest, type IngestContext } from './ingest'
import { buildPrompt, outcomesFor, pickExample } from './prompt'
import { QuestionDetail, useChosenImages } from '../questions/question'
import { hasMarkup } from '../shared/richtext'
import { ProfileInstaller } from '../profiles/setup'
import {
  allQuestions,
  inCourse,
  inSyllabus,
  questionIds,
  saveQuestion,
  writeChosenPictures,
  type ChosenPictures,
  type ContentIndex,
} from '../folder/storage'
import {
  QUESTION_TYPES,
  QUESTION_TYPE_LABELS,
  questionLabelSource,
  type Profile,
  type Question,
  type QuestionType,
  type Syllabus,
  type SyllabusCourse,
} from '../shared/types'
import { Inline } from '../shared/richtextview'
import { blocksSaving, cleanQuestion, recheckQuestion } from '../shared/validate'

/** How many questions one prompt asks for, before quality starts to slide. */
const MAX_COUNT = 10

export interface CourseChoice {
  key: string
  syllabus: Syllabus
  course: SyllabusCourse
  label: string
}

export function Factory({
  index,
  folder,
  onEdit,
  onSaved,
}: {
  index: ContentIndex
  folder: FileSystemDirectoryHandle
  /** Hand a draft to the question editor, which is where errors get fixed. */
  onEdit: (editing: Editing) => void
  /** Something was written to the folder, so it needs rescanning. */
  onSaved: () => void
}) {
  const courses = useMemo(() => courseChoices(index), [index])

  const [courseKey, setCourseKey] = useState(() => courses[0]?.key ?? '')
  const chosen = courses.find((c) => c.key === courseKey) ?? courses[0]

  const [topicIds, setTopicIds] = useState<string[]>([])
  const [pointIds, setPointIds] = useState<string[]>([])
  const [questionType, setQuestionType] = useState<QuestionType>('short_answer')
  const [marks, setMarks] = useState(4)
  const [count, setCount] = useState(3)
  const [extra, setExtra] = useState('')
  const [includeExisting, setIncludeExisting] = useState(false)
  // Ticked, where the one below is not. A teacher reads the whole prompt before
  // it is copied and can see exactly which question of theirs is in it, and an
  // example from the wrong subject is not a neutral placeholder — it is the
  // strongest instruction in the prompt, pointing somewhere else.
  const [useOwnExample, setUseOwnExample] = useState(true)

  const [start] = useState(() =>
    startingBank(
      index.banks.map((b) => b.path),
      index.settings?.defaultBank,
    ),
  )
  const [bank, setBank] = useState<string | null>(start.bank)
  const [newBankPath, setNewBankPath] = useState(start.newPath)
  const [pasted, setPasted] = useState('')
  const [read, setRead] = useState<Ingest | null>(null)
  /** Drafts thrown away by hand, by the id Klunk gave them. */
  const [discarded, setDiscarded] = useState<string[]>([])
  /** Drafts that went in under a different id, because somebody took theirs. */
  const [renamed, setRenamed] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState('')

  const bankPath = bank === null ? normaliseBankPath(newBankPath) : bank
  const pathFault = bank === null ? bankPathFault(newBankPath) : null

  const profile = useMemo(
    () => profileFor(index, chosen?.syllabus, chosen?.course.id),
    [index, chosen],
  )
  const topics = (chosen?.course.topics ?? []).filter((t) => topicIds.includes(t.id))
  const points = topics.flatMap((t) => (t.points ?? []).map((p) => ({ ...p, topicId: t.id })))

  // A point belongs to a topic, so dropping the topic has to drop its points.
  const chosenPoints = points.filter((p) => pointIds.includes(p.id))

  // Counted whether or not it is sent, because the number is what the decision
  // turns on: a teacher who cannot see there are twelve until after ticking the
  // box has been told after the fact.
  const onTopics = useMemo(
    () => (chosen ? questionsOn(index, chosen.syllabus.id, topicIds, pointIds) : []),
    [index, chosen, topicIds, pointIds],
  )
  // Memoised rather than a bare conditional, because a fresh `[]` on every
  // render rebuilds the whole prompt on every keystroke in the paste box below.
  const existing = useMemo(() => (includeExisting ? onTopics : []), [onTopics, includeExisting])

  // Not narrowed to the chosen topics, unlike `onTopics`: an example is wanted
  // for its shape and its pitch, and a good one from the next topic along beats
  // no example at all. It is narrowed to the course, because a Year 9 question
  // is not the model for a Year 12 paper — the reasoning `inCourse` already
  // carries.
  const example = useMemo(() => {
    if (!useOwnExample || !chosen) return undefined
    const pool = allQuestions(index)
      .filter((r) => inSyllabus(r, chosen.syllabus.id) && inCourse(r, chosen.course.id))
      .map((r) => r.question)
    return pickExample(pool, { questionType, marks, pointIds, topicIds })
  }, [index, chosen, questionType, marks, pointIds, topicIds, useOwnExample])

  const prompt = useMemo(() => {
    if (!chosen || chosenPoints.length === 0) return ''
    return buildPrompt({
      syllabus: chosen.syllabus,
      course: chosen.course,
      topics,
      pointIds: chosenPoints.map((p) => p.id),
      questionType,
      marks,
      count,
      profile,
      extra,
      avoid: existing,
      example,
    })
    // `topics` and `chosenPoints` are derived from these on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chosen, topicIds, pointIds, questionType, marks, count, profile, extra, existing, example])

  const clearPaste = () => {
    setRead(null)
    setPasted('')
    setDiscarded([])
    setRenamed({})
  }

  const ingest = () => {
    if (!chosen) return
    const context: IngestContext = {
      bankPath,
      inFolder: questionIds(index),
      inBank: new Set(
        (index.banks.find((b) => b.path === bankPath)?.data.questions ?? []).map((q) => q.id),
      ),
      syllabusId: chosen.syllabus.id,
      courseId: chosen.course.id,
      topicIds,
      points: chosenPoints.map((p) => ({ id: p.id, topicId: p.topicId })),
      outcomes: outcomesFor({ course: chosen.course, topics }).map((o) => o.code),
      expected: { questionType, marks },
    }
    setDiscarded([])
    setRenamed({})
    setFailed('')
    setRead(ingestQuestions(pasted, context))
  }

  // What has been written is worked out from the folder rather than remembered.
  // A draft sent to the editor used to be saved there; it comes back here now
  // (#212), and only `saveReady` writes.
  const alreadySaved = useMemo(() => questionIds(index), [index])
  // A draft whose id was taken by another teacher went in under a different one,
  // so it has to be looked for under that or it never shows as saved.
  const savedAs = (d: Draft) => renamed[d.question.id] ?? d.question.id
  const live = (read?.drafts ?? []).filter((d) => !discarded.includes(d.question.id))
  const unsaved = live.filter((d) => !alreadySaved.has(savedAs(d)))
  // Only what a bank file could not hold is held back (#105).
  const ready = unsaved.filter((d) => !blocksSaving(d.faults))
  const stuck = unsaved.length - ready.length
  const owed = ready.filter((d) => d.faults.some((f) => f.unfinished)).length
  // The card numbers behind those two counts, so the sentences can link to them (#257).
  const cardsWhere = (keep: (d: Draft) => boolean) =>
    live.flatMap((d, at) => (unsaved.includes(d) && keep(d) ? [{ at, id: d.question.id }] : []))
  const owedCards = cardsWhere((d) => !blocksSaving(d.faults) && d.faults.some((f) => f.unfinished))
  const stuckCards = cardsWhere((d) => blocksSaving(d.faults))

  /** Put a draft edited in the editor back in the list, to be saved with the rest (#212). */
  const takeEdit = (id: string, question: Question, chosen: ChosenPictures) => {
    const ids = {
      inBank: new Set(
        (index.banks.find((b) => b.path === bankPath)?.data.questions ?? []).map((q) => q.id),
      ),
      inFolder: questionIds(index),
    }
    setRead((r) =>
      r === null
        ? r
        : {
            ...r,
            drafts: r.drafts.map((d) =>
              d.question.id !== id
                ? d
                : {
                    ...d,
                    question,
                    chosen,
                    faults: recheckQuestion(d.question, d.faults, question, ids),
                  },
            ),
          },
    )
  }

  const saveReady = async () => {
    setSaving(true)
    setFailed('')
    try {
      // No `replacing`: every draft here is new, so an id that turns out to be
      // taken belongs to somebody else and the draft gets a free one instead.
      const moved: Record<string, string> = {}
      for (const draft of ready) {
        const question = await writeChosenPictures(folder, bankPath, draft.question, draft.chosen)
        const written = await saveQuestion(folder, bankPath, cleanQuestion(question), {
          syllabusId: chosen?.syllabus.id,
        })
        if (written.reassignedFrom !== undefined) moved[written.reassignedFrom] = written.id
      }
      setRenamed((r) => ({ ...r, ...moved }))
      onSaved()
    } catch (err) {
      setFailed((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  if (courses.length === 0) {
    return (
      <section class="panel">
        <p class="panel__title">No syllabus model in this folder</p>
        <p>
          This tab writes a prompt with your syllabus already in it, so it needs a syllabus model
          first. Build one from your own copy of the syllabus <span class="mono">.docx</span> on the
          <strong> Syllabus</strong> tab.
        </p>
      </section>
    )
  }

  return (
    <div class="factory">
      <section class="panel">
        <p class="panel__title">
          <span class="step">1</span> Choose what to ask for
        </p>
        <p class="hint">
          Klunk has no AI in it. It writes the prompt, you take it to whatever your school pays for,
          and you bring the answer back.
        </p>

        <div class="fieldrow">
          <Field label="Course" for="pf-course">
            <select
              id="pf-course"
              class="input"
              value={chosen?.key ?? ''}
              onChange={(e) => {
                setCourseKey((e.target as HTMLSelectElement).value)
                // Topic and point ids belong to the course they came from.
                setTopicIds([])
                setPointIds([])
              }}
            >
              {courses.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.label}
                </option>
              ))}
            </select>
          </Field>

          <Field label="Type" for="pf-type">
            <select
              id="pf-type"
              class="input"
              value={questionType}
              onChange={(e) => {
                const next = (e.target as HTMLSelectElement).value as QuestionType
                setQuestionType(next)
                setMarks(defaultMarks(next, profile))
              }}
            >
              {QUESTION_TYPES.map((t) => (
                <option key={t} value={t}>
                  {QUESTION_TYPE_LABELS[t]}
                </option>
              ))}
            </select>
          </Field>

          <Field label="Marks each" for="pf-marks">
            <NumField id="pf-marks" value={marks} min={1} onChange={(n) => setMarks(n ?? 1)} />
          </Field>

          <Field label="How many" for="pf-count" hint={`Up to ${MAX_COUNT}`}>
            <NumField
              id="pf-count"
              value={count}
              min={1}
              max={MAX_COUNT}
              onChange={(n) => setCount(Math.min(Math.max(n ?? 1, 1), MAX_COUNT))}
            />
          </Field>
        </div>

        <Field label="Topics" for="pf-topic">
          <select
            id="pf-topic"
            class="input"
            value=""
            onChange={(e) => {
              const id = (e.target as HTMLSelectElement).value
              if (!id || topicIds.includes(id)) return
              setTopicIds([...topicIds, id])
              // A topic with none of its points ticked builds no prompt at all,
              // and a teacher who adds a topic means the topic. Narrowing it is
              // then unticking, which is a visible act, rather than a gate that
              // leaves the screen looking like it does nothing.
              const theirs = (chosen?.course.topics ?? []).find((t) => t.id === id)
              setPointIds([...pointIds, ...(theirs?.points ?? []).map((p) => p.id)])
            }}
          >
            <option value="">Add a topic…</option>
            <TopicOptions topics={chosen?.course.topics ?? []} omit={topicIds} />
          </select>
        </Field>

        {topics.length > 0 && (
          <div class="tagrow">
            {topics.map((t) => (
              <button
                key={t.id}
                class="chip chip--drop chip--topic"
                title="Remove this topic"
                onClick={() => {
                  setTopicIds(topicIds.filter((x) => x !== t.id))
                  const theirs = new Set((t.points ?? []).map((p) => p.id))
                  setPointIds(pointIds.filter((p) => !theirs.has(p)))
                }}
              >
                <TopicChipLabel topic={t} /> ✕
              </button>
            ))}
          </div>
        )}

        {points.length > 0 && (
          <>
            <div class="editor__sub rowbtns">
              <span class="rail__label">Content points to draw on</span>
              <button
                class="btn btn--small"
                onClick={() =>
                  setPointIds(chosenPoints.length === points.length ? [] : points.map((p) => p.id))
                }
              >
                {chosenPoints.length === points.length ? 'None' : 'All'}
              </button>
            </div>
            <ul class="plain checklist">
              {points.map((p) => (
                <li key={p.id} class={p.parent ? 'checklist__sub' : ''}>
                  <label class="checkline">
                    <input
                      type="checkbox"
                      checked={pointIds.includes(p.id)}
                      onChange={(e) =>
                        setPointIds(
                          (e.target as HTMLInputElement).checked
                            ? [...pointIds, p.id]
                            : pointIds.filter((x) => x !== p.id),
                        )
                      }
                    />
                    <span>
                      <span class="mono muted">{p.id}</span> {p.text}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </>
        )}

        <Field
          label="Anything else you want asked for"
          for="pf-extra"
          hint="Goes into the prompt word for word"
        >
          <textarea
            id="pf-extra"
            class="input"
            rows={2}
            value={extra}
            placeholder="Set every question in a school workshop rather than industry."
            onInput={(e) => setExtra((e.target as HTMLTextAreaElement).value)}
          />
        </Field>

        <label class="checkline">
          <input
            type="checkbox"
            checked={useOwnExample}
            onChange={(e) => setUseOwnExample((e.target as HTMLInputElement).checked)}
          />
          <span>
            Use one of my own questions as the example
            {example ? ` (${example.id})` : ''}
          </span>
        </label>
        {useOwnExample && !example ? (
          <p class="hint">
            Your bank has no {QUESTION_TYPE_LABELS[questionType].toLowerCase()} questions for this
            course yet, so the prompt uses a built-in example instead.
          </p>
        ) : null}

        <label class="checkline">
          <input
            type="checkbox"
            checked={includeExisting}
            onChange={(e) => setIncludeExisting((e.target as HTMLInputElement).checked)}
          />
          <span>
            Send my questions on these topics in full, marking guides included, so it does not
            repeat them
            {onTopics.length > 0 ? ` (${onTopics.length})` : ''}
          </span>
        </label>
      </section>

      <PromptStep
        prompt={prompt}
        points={chosenPoints.length}
        sent={existing.length}
        exampleId={example?.id}
        topics={topics.length}
        noProfile={
          chosen && !profile ? (
            <section class="panel panel--note">
              <p class="panel__title">
                No paper structure for {chosen.syllabus.name} in this folder
              </p>
              <p>
                The prompt cannot say where this kind of question sits on the real paper, and it
                asks for a general two ruled lines a mark instead of this exam's own spacing. The
                course, the topics and the content points all still go in. Klunk leaves the rest out
                rather than describing another subject's exam as though it were this one.
              </p>
              <ProfileInstaller
                index={index}
                folder={folder}
                syllabusId={chosen.syllabus.id}
                onInstalled={onSaved}
              />
            </section>
          ) : null
        }
      />

      <section class="panel">
        <p class="panel__title">
          <span class="step">3</span> Paste the answer back
        </p>
        <p class="hint">
          Paste the whole reply, including any chatter around it. Klunk finds the questions in it,
          checks them against the same rules the editor uses, and shows you everything it had to
          change before it writes anything.
        </p>

        <textarea
          class="input mono pastebox"
          rows={6}
          value={pasted}
          placeholder='[ { "questionType": "short_answer", … } ]'
          onInput={(e) => setPasted((e.target as HTMLTextAreaElement).value)}
        />

        <div class="rowbtns">
          <button class="btn btn--primary" disabled={!pasted.trim()} onClick={ingest}>
            Read it
          </button>
          {read && (
            <button class="btn" onClick={clearPaste}>
              Clear
            </button>
          )}
        </div>

        {read?.failure && (
          <section class="panel panel--alert">
            <p class="panel__title">Klunk could not read that</p>
            <p>{read.failure}</p>
          </section>
        )}

        {read && read.notes.length > 0 && <p class="hint">{read.notes.join(' ')}</p>}

        {read && read.rejected.length > 0 && (
          <section class="panel panel--alert">
            <p class="panel__title">
              {read.rejected.length} entr{read.rejected.length === 1 ? 'y was' : 'ies were'} not a
              question
            </p>
            <ul class="plain">
              {read.rejected.map((r) => (
                <li key={r.at}>
                  Number {r.at + 1}: {r.why}.
                </li>
              ))}
            </ul>
          </section>
        )}

        {live.length > 0 && (
          <>
            <div class="fieldrow">
              <Field label="Bank to save into" for="pf-bank">
                <select
                  id="pf-bank"
                  class="input"
                  value={bank ?? ''}
                  onChange={(e) => setBank((e.target as HTMLSelectElement).value || null)}
                >
                  {index.banks.map((b) => (
                    <option key={b.path} value={b.path}>
                      {b.data.name ? `${b.data.name} (${b.path})` : b.path}
                    </option>
                  ))}
                  <option value="">A new bank…</option>
                </select>
              </Field>
              {bank === null && (
                <Field label="File" for="pf-bankpath">
                  <input
                    id="pf-bankpath"
                    class="input mono"
                    value={newBankPath}
                    onInput={(e) => setNewBankPath((e.target as HTMLInputElement).value)}
                  />
                </Field>
              )}
            </div>
            {pathFault && <p class="missing">{pathFault}</p>}
            <p class="hint">
              The ids below were worked out against that bank. Every question here is tagged{' '}
              <span class="mono">{AI_TAG}</span>.
            </p>

            <ul class="plain drafts">
              {live.map((draft, i) => (
                <DraftCard
                  key={draft.question.id}
                  draft={draft}
                  at={i}
                  saved={alreadySaved.has(savedAs(draft))}
                  savedAs={renamed[draft.question.id]}
                  bankPath={bankPath}
                  onEdit={() =>
                    onEdit({
                      question: draft.question,
                      file: bankPath,
                      fresh: true,
                      chosen: draft.chosen,
                      update: {
                        label: 'Update the draft',
                        take: (question, chosen) => takeEdit(draft.question.id, question, chosen),
                      },
                    })
                  }
                  onDiscard={() => setDiscarded([...discarded, draft.question.id])}
                />
              ))}
            </ul>

            {failed && (
              <section class="panel panel--alert">
                <p class="panel__title">Nothing was saved</p>
                <p>{failed}</p>
              </section>
            )}

            {unsaved.length === 0 ? (
              // The button goes with the sentence. Naming the one at the top of
              // the panel meant hunting back past every draft card to find it.
              <div class="panel__act">
                <p class="hint">
                  All {live.length} written into <span class="mono">{bankPath}</span>. They are in
                  the Questions tab now.
                </p>
                <button class="btn" onClick={clearPaste}>
                  Clear this panel
                </button>
              </div>
            ) : (
              <>
                <div class="rowbtns">
                  <button
                    class="btn btn--primary"
                    disabled={ready.length === 0 || saving || pathFault !== null}
                    onClick={() => void saveReady()}
                  >
                    {saving
                      ? 'Saving…'
                      : `Save the ${ready.length} that ${ready.length === 1 ? 'is' : 'are'} ready`}
                  </button>
                </div>
                {owed > 0 && (
                  <p class="hint">
                    {owed === 1 ? 'Question' : 'Questions'} <DraftJumps cards={owedCards} />{' '}
                    {owed === 1 ? 'is' : 'are'} not finished. They save with a{' '}
                    <span class="mono">needs-finishing</span> mark, and the Questions tab lists
                    them.
                  </p>
                )}
                {stuck > 0 && (
                  <p class="hint">
                    {stuck === 1 ? 'Question' : 'Questions'} <DraftJumps cards={stuckCards} />{' '}
                    cannot go in a bank as {stuck === 1 ? 'it stands' : 'they stand'}. Open one in
                    the editor to fix it, or discard it.
                  </p>
                )}
              </>
            )}
          </>
        )}
      </section>
    </div>
  )
}

/* ------------------------------------------------------------------ the prompt */

/**
 * The prompt, as a step of its own.
 *
 * It was the tail of the form above, under the free text box and the checkbox,
 * and appeared only once a content point was ticked. Both halves of that were
 * wrong: on a laptop the copy button sat below the fold, and before it appeared
 * the only sign of it was a grey line that read as the caption of the checkbox
 * above it. A teacher reported the app had no way to see the prompt at all.
 *
 * So the box is always here, saying what it is waiting for when it is waiting,
 * and the copy button is in the heading where it can be seen without reading
 * the prompt first.
 */
function PromptStep({
  prompt,
  points,
  sent,
  exampleId,
  topics,
  noProfile,
}: {
  prompt: string
  points: number
  /** How many of the teacher's own questions go out whole. */
  sent: number
  /** The question used as the example, when it is one of theirs rather than the built-in. */
  exampleId?: string | undefined
  topics: number
  /** Said above the prompt, because it is about what the prompt does not contain. */
  noProfile: ComponentChildren
}) {
  return (
    <section class="panel">
      <div class="panel__head">
        <p class="panel__title">
          <span class="step">2</span> Copy the prompt
        </p>
        {/* The confirmation belongs beside the button. Below the prompt it is
            26rem away from the thing that was just pressed, which is nowhere. */}
        <CopyButton text={prompt} />
      </div>

      <p class="hint">
        Read this, copy it, and paste it into whatever your school pays for. It is the whole of what
        leaves your computer.
      </p>

      {noProfile}

      {prompt ? (
        <>
          <pre class="promptbox">{prompt}</pre>
          {/* What of theirs is in there, counted. The example goes out by default,
              so a teacher who never ticked anything still has to be told. */}
          <p class="hint">{included(points, sent, exampleId)}</p>
        </>
      ) : (
        <div class="promptbox promptbox--empty">
          {topics === 0
            ? 'Add a topic above and the prompt appears here, with your syllabus in it.'
            : 'Every content point is unticked, so there is nothing to ask about. Tick at least one.'}
        </div>
      )}
    </section>
  )
}

/** What of the teacher's own is in the prompt, so it is not found out by reading it. */
function included(points: number, sent: number, exampleId: string | undefined): string {
  const parts = [`${points} content point${points === 1 ? '' : 's'} from your syllabus`]
  if (sent > 0) parts.push(`${sent} of your own question${sent === 1 ? '' : 's'} in full`)
  parts.push(exampleId ? `your question ${exampleId} as the example` : 'a built-in example')
  return `Includes ${parts.join(', ')}.`
}

/* ------------------------------------------------------------------- one draft */

function DraftCard({
  draft,
  at,
  saved,
  savedAs,
  bankPath,
  onEdit,
  onDiscard,
}: {
  draft: Draft
  at: number
  saved: boolean
  /** The id it actually went in under, when somebody else had taken this one. */
  savedAs?: string | undefined
  bankPath: string
  onEdit: () => void
  onDiscard: () => void
}) {
  const [open, setOpen] = useState(true)
  const q = draft.question
  const chosenImages = useChosenImages(bankPath, draft.chosen)
  const errors = draft.faults.filter((f) => f.severity === 'error' && !f.unfinished)
  const owed = draft.faults.filter((f) => f.unfinished).length
  const state = saved ? 'saved' : errors.length > 0 ? 'bad' : owed > 0 ? 'owed' : 'ready'

  return (
    <li id={draftAnchor(q.id)} tabIndex={-1} class={`draft draft--${state}`}>
      <div class="draft__head">
        <span class="draft__n">{at + 1}</span>
        {/* The label rather than the raw text, as in the extractor and the
            library, so markup is never printed as its source (#151). */}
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
        <span class="mono">{bankPath}</span> · <span class="mono">{savedAs ?? q.id}</span> ·{' '}
        {QUESTION_TYPE_LABELS[q.questionType]} · {q.marks} mark{q.marks === 1 ? '' : 's'}
      </p>

      {savedAs && (
        <div class="draft__note">
          <p>
            <span class="mono">{q.id}</span> had been taken by somebody else since you opened this
            folder, so this went in as <span class="mono">{savedAs}</span> rather than replacing
            theirs.
          </p>
        </div>
      )}

      {draft.repairs.length > 0 && (
        <div class="draft__note">
          <p class="det__label">What Klunk changed reading this in</p>
          <ul class="plain">
            {draft.repairs.map((r, i) => (
              <li key={i}>{r}</li>
            ))}
          </ul>
        </div>
      )}

      {draft.faults.length > 0 && (
        <div class={`draft__note ${errors.length > 0 ? 'draft__note--bad' : ''}`}>
          <p class="det__label">
            {errors.length > 0
              ? 'Cannot go in a bank until this is fixed'
              : owed > 0
                ? 'Saves now, and has to be finished'
                : 'Worth knowing'}
          </p>
          <CheckList checks={draft.faults} />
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
          {/* As in the extractor: the heading has said the stem already, unless
              the stem holds a table it cannot show (#88). */}
          <QuestionDetail
            question={q}
            showStem={hasMarkup(q.questionText)}
            bankFile={bankPath}
            images={chosenImages}
          />
        </div>
      )}
    </li>
  )
}

/* --------------------------------------------------------------------- lookups */

export function courseChoices(index: ContentIndex): CourseChoice[] {
  const out: CourseChoice[] = []
  for (const { data } of index.syllabuses) {
    for (const course of data.courses) {
      out.push({
        key: `${data.id}::${course.id}`,
        syllabus: data,
        course,
        label: `${data.name} · ${course.name}`,
      })
    }
  }
  return out
}

/**
 * The profile for this syllabus, and no other.
 *
 * It used to fall back to `index.profiles[0]` — any profile at all rather than
 * none — which is harmless in a folder holding one subject and indefensible in
 * one holding two. The profile supplies ruled lines per mark and where this type
 * of question sits on the real paper, so borrowing Design and Technology's for a
 * Textiles draft composes a prompt that states the wrong examination as fact,
 * with nothing on screen saying it substituted. A profile is the shape of a
 * *particular* public examination; there is no reading under which another
 * subject's describes this one. The prompt now simply says less.
 */
export function profileFor(
  index: ContentIndex,
  syllabus: Syllabus | undefined,
  courseId?: string | undefined,
): Profile | undefined {
  return profilesFor(index, syllabus, courseId)[0]
}

/**
 * Every profile that could be this course's, best first.
 *
 * More than one is ordinary since #225: a Year 8 course sets a term task and a
 * yearly examination, and they differ in every mark. Taking the first is right
 * for a hint and wrong for a paper being transcribed, whose prompt states the
 * totals as fact, so the importer lists these and lets the teacher pick.
 */
export function profilesFor(
  index: ContentIndex,
  syllabus: Syllabus | undefined,
  courseId?: string | undefined,
): Profile[] {
  if (!syllabus) return []
  const mine = index.profiles.filter((p) => p.data.syllabusId === syllabus.id)

  // A subject runs across several years and each sets its own papers (#49), so a
  // profile naming a different course of this syllabus describes a different
  // examination. Taking it is the same borrowing as taking another subject's,
  // one level down, and it matters more here than in a mark-per-question hint:
  // `paperprompt.ts` prints the totals as what the paper says.
  if (courseId !== undefined) {
    const exact = mine.filter((p) => p.data.courseId === courseId)
    if (exact.length > 0) return exact.map((p) => p.data)
  }
  return mine.filter((p) => p.data.courseId === undefined).map((p) => p.data)
}

/**
 * What a question of this type is normally worth here.
 *
 * Taken from the profile where it says, because a section that fixes a mark per
 * question is stating a fact about the real paper.
 */
function defaultMarks(type: QuestionType, profile: Profile | undefined): number {
  const section = profile?.paper.sections.find((s) => (s.questionTypes ?? []).includes(type))
  if (section?.marksPerQuestion !== undefined) return section.marksPerQuestion

  switch (type) {
    case 'multiple_choice':
    case 'multiple_response':
    case 'matching':
    case 'true_false':
      // One mark, whatever it asks. The Enterprise Computing papers give a
      // six-pair matching question and a seven-option multiple response the
      // same single mark as the multiple choice beside them.
      return 1
    case 'extended_response':
      return 15
    case 'table':
      return 4
    case 'short_answer':
    case 'drawing':
      return 4
  }
}

/**
 * Questions in this syllabus already tagged against any of these topics or points.
 *
 * The syllabus is not decoration here either. These stems go into the prompt as
 * the ones not to write again, and topic ids repeat across models, so matching
 * on the bare id sent Design and Technology's questions into a Textiles prompt —
 * the same borrowing as the profile fallback, in a different field.
 */
function questionsOn(
  index: ContentIndex,
  syllabusId: string,
  topicIds: string[],
  pointIds: string[],
): Question[] {
  const wanted = new Set([...topicIds, ...pointIds])
  return allQuestions(index)
    .filter((r) => inSyllabus(r, syllabusId))
    .map((r) => r.question)
    .filter((q) => {
      const tagged = [...(q.syllabus?.topicIds ?? []), ...(q.syllabus?.pointIds ?? [])]
      return tagged.some((id) => wanted.has(id))
    })
}
