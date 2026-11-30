import { describe, expect, it } from 'vitest'
import { render } from 'preact-render-to-string'
import { oneLine } from '../shared/richtext'
import { questionLabel, questionLabelSource, type Question } from '../shared/types'
import { QuestionRow } from './question'

/**
 * A list row sets a formula rather than printing its TeX (#273). The row
 * printed `questionLabel`, which is plain text, so `Use A=\pi r^2` read as
 * source until the row was opened and the detail drew it.
 */

const circle: Question = {
  id: 'circle',
  questionType: 'short_answer',
  questionText: 'Use \\(A=\\pi r^2\\) to find the area of the **circle**.',
  marks: 2,
}

describe('a question in a list (#273)', () => {
  it('keeps its formula and its emphasis for the list to draw', () => {
    expect(questionLabelSource(circle)).toBe(circle.questionText)
  })

  it('is still plain text for a search or a tooltip', () => {
    expect(questionLabel(circle)).toBe('Use A=\\pi r^2 to find the area of the circle.')
  })

  it('flattens a table to its cells, each keeping its marks', () => {
    const text = 'Complete it.\n| x | \\(x^2\\) |\n| --- | --- |\n| **2** | 4 |'
    expect(oneLine(text)).toBe('Complete it. x \\(x^2\\) **2** 4')
  })

  it('falls back to the parts, with their formulas kept', () => {
    const parts: Question = {
      id: 'parts',
      questionType: 'short_answer',
      questionText: '',
      marks: 2,
      config: { parts: [{ label: 'a', text: 'Find \\(\\sqrt{16}\\).', marks: 1 }] },
    }
    expect(questionLabelSource(parts)).toBe('(a) Find \\(\\sqrt{16}\\).')
  })

  it('draws the row with the formula handed to KaTeX and no TeX showing', () => {
    // The formula is set by KaTeX in a layout effect, which a string render
    // does not run, so what is checked is that the row hands it to the
    // formula span rather than printing the source as text.
    const html = render(<QuestionRow item={{ file: 'bank/maths.json', question: circle }} />)
    const row = html.slice(html.indexOf('qrow__stem'), html.indexOf('qrow__tail'))
    expect(row).toContain('class="formula"')
    expect(row).toContain('<strong>circle</strong>')
    expect(row).not.toContain('\\pi')
  })

  it('takes a display formula in the line too', () => {
    const shown: Question = { ...circle, questionText: 'Evaluate \\[4.5\\times0.3\\]' }
    const html = render(<QuestionRow item={{ file: 'bank/maths.json', question: shown }} />)
    const row = html.slice(html.indexOf('qrow__stem'), html.indexOf('qrow__tail'))
    expect(row).toContain('class="formula"')
    expect(row).not.toContain('\\times')
  })
})
