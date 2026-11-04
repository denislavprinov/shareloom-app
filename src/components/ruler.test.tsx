import type { ComponentProps } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Ruler } from './Ruler'
import { Segs } from './Segs'

type RulerProps = ComponentProps<typeof Ruler>
type SegsItem = ComponentProps<typeof Segs>['items'][number]

const renderRuler = (over: Partial<RulerProps> = {}) =>
  render(<Ruler label="Memory to give" value={5} min={1} max={9} step={1} valueText="5 GB" {...over} />)

const slider = () => screen.getByRole('slider', { name: 'Memory to give' })
const part = (c: HTMLElement, selector: string) => c.querySelector<HTMLElement>(selector)!

describe('Ruler', () => {
  it('Ruler is a real range input named by its label', () => {
    renderRuler({ step: 0.5 })
    const input = slider()
    expect(input).toHaveAttribute('type', 'range')
    expect(input).toHaveAttribute('min', '1')
    expect(input).toHaveAttribute('max', '9')
    expect(input).toHaveAttribute('step', '0.5')
    expect(input).toHaveValue('5')
  })

  it('arrow key calls onChange', async () => {
    const onChange = vi.fn()
    renderRuler({ onChange })
    slider().focus()
    await userEvent.keyboard('{ArrowRight}')
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith(6)
  })

  it.each([
    ['ArrowLeft', 4.5],
    ['ArrowDown', 4.5],
    ['ArrowRight', 5.5],
    ['ArrowUp', 5.5],
  ])('%s moves one step and stops the browser stepping too', (key, next) => {
    const onChange = vi.fn()
    renderRuler({ step: 0.5, onChange })
    // fireEvent returns false once a handler has called preventDefault.
    expect(fireEvent.keyDown(slider(), { key })).toBe(false)
    expect(onChange).toHaveBeenCalledWith(next)
  })

  it('arrow keys stop at min and max', () => {
    const onChange = vi.fn()
    const { unmount } = renderRuler({ value: 1, onChange })
    fireEvent.keyDown(slider(), { key: 'ArrowLeft' })
    expect(onChange).toHaveBeenLastCalledWith(1)
    unmount()
    renderRuler({ value: 9, onChange })
    fireEvent.keyDown(slider(), { key: 'ArrowRight' })
    expect(onChange).toHaveBeenLastCalledWith(9)
  })

  it('other keys stay with the browser', () => {
    const onChange = vi.fn()
    renderRuler({ onChange })
    expect(fireEvent.keyDown(slider(), { key: 'Tab' })).toBe(true)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('an arrow key with no onChange does nothing', () => {
    renderRuler()
    expect(() => fireEvent.keyDown(slider(), { key: 'ArrowUp' })).not.toThrow()
  })

  it('dragging reports a number', () => {
    const onChange = vi.fn()
    renderRuler({ onChange })
    fireEvent.change(slider(), { target: { value: '7' } })
    expect(onChange).toHaveBeenCalledWith(7)
  })

  it('valueText reaches aria-valuetext and the output', () => {
    const { container } = renderRuler({ valueText: '9 GB' })
    const input = slider()
    expect(input).toHaveAttribute('aria-valuetext', '9 GB')
    const output = part(container, 'output')
    expect(output).toHaveTextContent('9 GB')
    expect(output).toHaveAttribute('for', input.id)
  })

  it('tick outside the range isn’t drawn', () => {
    const { container, unmount } = renderRuler({ tick: 0.5 })
    expect(container.querySelector('span[aria-hidden="true"]')).toBeNull()
    unmount()
    const above = renderRuler({ tick: 9.5 })
    expect(above.container.querySelector('span[aria-hidden="true"]')).toBeNull()
  })

  it('no tick draws no tick', () => {
    const { container } = renderRuler()
    expect(container.querySelector('span[aria-hidden="true"]')).toBeNull()
  })

  it.each([
    [1, '0%'],
    [3, '25%'],
    [9, '100%'],
  ])('tick %d of 1..9 is drawn at %s, ends included', (tick, left) => {
    const { container } = renderRuler({ tick })
    expect(part(container, 'span[aria-hidden="true"]').style.left).toBe(left)
  })

  it('fill width at value 5 of 1..9 is 50%', () => {
    const { container } = renderRuler()
    expect(part(container, '.ruler__fill').style.width).toBe('50%')
    expect(part(container, '.ruler__mark').style.left).toBe('50%')
  })

  it('fill at min==max is 0%', () => {
    const { container } = renderRuler({ value: 1, min: 1, max: 1 })
    expect(part(container, '.ruler__fill').style.width).toBe('0%')
    expect(part(container, '.ruler__mark').style.left).toBe('0%')
  })

  it('a tick at min==max is drawn at 0%', () => {
    const { container } = renderRuler({ value: 1, min: 1, max: 1, tick: 1 })
    expect(part(container, 'span[aria-hidden="true"]').style.left).toBe('0%')
  })

  it.each([
    [-1, '0%'],
    [12, '100%'],
  ])('value %d outside 1..9 draws where the input sits, %s', (value, width) => {
    const { container } = renderRuler({ value })
    expect(part(container, '.ruler__fill').style.width).toBe(width)
    expect(part(container, '.ruler__mark').style.left).toBe(width)
  })

  it('dark and disabled reach the ruler and the input', () => {
    const { container } = renderRuler({ dark: true, disabled: true })
    expect(part(container, '.ruler')).toHaveClass('ruler--dark')
    expect(slider()).toBeDisabled()
  })

  it('light is the default', () => {
    const { container } = renderRuler()
    expect(part(container, '.ruler')).not.toHaveClass('ruler--dark')
    expect(slider()).toBeEnabled()
  })

  it('hint shows under the ruler only when given', () => {
    const { container, unmount } = renderRuler()
    expect(container.querySelector('.hint')).toBeNull()
    unmount()
    const withHint = renderRuler({ hint: 'That’s 81% of what it needs.' })
    expect(part(withHint.container, '.hint')).toHaveTextContent('That’s 81% of what it needs.')
  })
})

describe('Segs', () => {
  const you: SegsItem = { key: 'me', label: 'You', gb: 18, kind: 'you' }
  const free: SegsItem = { key: 'left', label: 'Still needed', gb: 3.7, kind: 'free' }

  const renderSegs = (items: SegsItem[]) => render(<Segs items={items} ariaLabel="21 of 22.2 GB given" />)
  const seg = (c: HTMLElement, label: string) =>
    [...c.querySelectorAll<HTMLElement>('.segs__i')].find((i) => i.querySelector('b')?.textContent === label)

  it('Segs is role img with its label', () => {
    renderSegs([you])
    expect(screen.getByRole('img', { name: '21 of 22.2 GB given' })).toHaveClass('segs')
  })

  it('Segs free item gets segs__i--free', () => {
    const { container } = renderSegs([you, free])
    expect(seg(container, 'Still needed')).toHaveClass('segs__i--free')
    expect(seg(container, 'You')).not.toHaveClass('segs__i--free')
  })

  it('Segs item with thread 3 gets t3', () => {
    const { container } = renderSegs([{ ...you, thread: 3 }])
    expect(seg(container, 'You')).toHaveClass('segs__i', 't3')
  })

  it('Segs item with thread 0 gets t0', () => {
    const { container } = renderSegs([{ ...you, thread: 0 }])
    expect(seg(container, 'You')).toHaveClass('t0')
  })

  it('a 0 GB item doesn’t render', () => {
    const { container } = renderSegs([you, { ...free, gb: 0 }])
    expect(container.querySelectorAll('.segs__i')).toHaveLength(1)
    expect(seg(container, 'Still needed')).toBeUndefined()
  })

  it.each([
    ['below zero', -1.2],
    ['that rounds to 0 GB', 22.2 - (18 + 4.2)],
  ])('an amount %s doesn’t render either', (_name, gb) => {
    const { container } = renderSegs([you, { ...free, gb }])
    expect(seg(container, 'Still needed')).toBeUndefined()
  })

  it('an item takes its share of the bar and captions its amount in tenths', () => {
    const { container } = renderSegs([you, { ...free, gb: 27 - 23.3 }])
    const item = seg(container, 'You')!
    expect(item.style.flexGrow).toBe('18')
    expect(item.querySelector('.segs__cap')).toHaveTextContent('You18 GB')
    expect(seg(container, 'Still needed')!.querySelector('.segs__cap')).toHaveTextContent('Still needed3.7 GB')
  })

  it('dim halves only that item’s bar', () => {
    const { container } = renderSegs([you, { key: 'jonas', label: 'Jonas', gb: 1.5, kind: 'peer', dim: true }])
    expect(seg(container, 'Jonas')!.querySelector<HTMLElement>('.segs__bar')!.style.opacity).toBe('0.5')
    expect(seg(container, 'You')!.querySelector<HTMLElement>('.segs__bar')!.style.opacity).toBe('')
  })

  it('an item with no amount keeps its name at the narrowest width, with no GB', () => {
    const { container } = renderSegs([you, { key: 'jonas', label: 'Jonas', gb: null, kind: 'peer' }])
    const item = seg(container, 'Jonas')!
    expect(item.querySelector('.segs__cap')!.textContent).toBe('Jonas')
    expect(item.style.flexGrow).toBe('0')
    expect(item.style.flexShrink).toBe('0')
    expect(item.style.flexBasis).toBe('56px')
  })
})
