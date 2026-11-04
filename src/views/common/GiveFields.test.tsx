import type { ComponentProps } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { apple36, cpu16 } from './fixtures'
import { GiveFields } from './GiveFields'

type Props = ComponentProps<typeof GiveFields>

const qwen = { name: 'Qwen3.8 27B', memoryGB: 22.2 }
const ministral = { name: 'Ministral 3 14B', memoryGB: 10.6 }
const gptOss = { name: 'gpt-oss 20B', memoryGB: 13.6 }
const pc12: Props['machine'] = { ...cpu16, ramGB: 12, usableModelMemoryGB: 9.6 }

const WARN = '.hint--warn'
const TICK = 'span[aria-hidden="true"]'

const setup = (over: Partial<Props> = {}) => {
  const onMemory = vi.fn<(v: number) => void>()
  const onCompute = vi.fn<(v: number) => void>()
  const { container, unmount } = render(
    <GiveFields
      layout="split" model={qwen} machine={apple36} limitGB={27} otherLoomsGB={23.3}
      memoryGB={2.5} computePct={80} suggestion={null} thread={3} hintQ="Your choice, before you join."
      onMemory={onMemory} onCompute={onCompute} {...over}
    />,
  )
  return { container, unmount, onMemory, onCompute }
}

const memory = () => screen.getByRole('slider', { name: 'Memory to give' })
const noMemorySlider = () => expect(screen.queryByRole('slider', { name: 'Memory to give' })).toBeNull()
// The "?" sits inside the label, as on the artboard, so its name and tooltip are part of the slider's name.
const compute = (name: 'GPU' | 'CPU' = 'GPU') => screen.getByRole('slider', { name: new RegExp(`^${name} to give`) })
const warnings = (c: HTMLElement) => [...c.querySelectorAll(WARN)].map((w) => w.textContent)

describe('the head', () => {
  it('says what it is, the machine and the q', () => {
    setup()
    expect(screen.getByRole('heading', { name: 'What you give' })).toBeInTheDocument()
    expect(screen.getByText('Mira’s MacBook Pro · Apple M3 Pro, 36 GB')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'About what you give' })).toHaveAccessibleDescription('Your choice, before you join.')
  })

  it('thread becomes the card’s tN class, 0 included', () => {
    const zero = setup({ thread: 0 })
    expect(zero.container.querySelector('section.card')).toHaveClass('t0')
    zero.unmount()
    expect(setup({ thread: 3 }).container.querySelector('section.card')).toHaveClass('t3')
  })

  it('no thread, no tN class', () => {
    const { container } = setup({ thread: null })
    expect(container.querySelector('section.card')!.className).not.toMatch(/\bt\d\b/)
  })
})

describe('split', () => {
  it('split slider walks memoryBounds stops, 22.2 reachable', () => {
    const { onMemory } = setup({ memoryGB: 22 })
    const slider = memory()
    expect(slider).toHaveAttribute('min', '0')
    expect(slider).toHaveAttribute('max', '43')
    expect(slider).toHaveAttribute('step', '1')
    expect(slider).toHaveValue('42')
    expect(slider).toHaveAttribute('aria-valuetext', '22 GB')
    fireEvent.keyDown(slider, { key: 'ArrowRight' })
    expect(onMemory).toHaveBeenLastCalledWith(22.2)
    fireEvent.change(slider, { target: { value: '0' } })
    expect(onMemory).toHaveBeenLastCalledWith(1)
    fireEvent.change(slider, { target: { value: '43' } })
    expect(onMemory).toHaveBeenLastCalledWith(22.2)
  })

  it('at the top the slider reads 22.2 GB', () => {
    setup({ memoryGB: 22.2 })
    expect(memory()).toHaveValue('43')
    expect(memory()).toHaveAttribute('aria-valuetext', '22.2 GB')
  })

  it.each([
    ['between stops, the stop under it', 3.7, '5', '3.7 GB'],
    ['under the first stop, the first', 0.5, '0', '0.5 GB'],
    ['past the top, the last', 30, '43', '30 GB'],
  ])('an amount %s', (_name, memoryGB, index, text) => {
    setup({ memoryGB })
    expect(memory()).toHaveValue(index)
    expect(memory()).toHaveAttribute('aria-valuetext', text)
  })

  it('a limit of exactly 1 GB is one stop', () => {
    const { onMemory } = setup({ limitGB: 1, otherLoomsGB: 0, memoryGB: 1 })
    expect(memory()).toHaveAttribute('min', '0')
    expect(memory()).toHaveAttribute('max', '0')
    fireEvent.keyDown(memory(), { key: 'ArrowRight' })
    expect(onMemory).toHaveBeenLastCalledWith(1)
  })

  it('tick at free, hidden when free is past the top', () => {
    const at = setup()
    const tick = at.container.querySelector<HTMLElement>(TICK)!
    // 3.7 is 0.4 of the way from stop 5 (3.5) to stop 6 (4), of 43.
    expect(parseFloat(tick.style.left)).toBeCloseTo((5.4 / 43) * 100, 3)
    at.unmount()
    expect(setup({ otherLoomsGB: 0 }).container.querySelector(TICK)).toBeNull()
  })

  it('tick on a stop sits on it', () => {
    const { container } = setup({ otherLoomsGB: 23 })
    expect(parseFloat(container.querySelector<HTMLElement>(TICK)!.style.left)).toBeCloseTo((6 / 43) * 100, 3)
  })

  it('tick between the last two stops counts their real gap', () => {
    const { container } = setup({ otherLoomsGB: 4.9 })
    // 22.1 is half way from stop 42 (22) to stop 43 (22.2).
    expect(parseFloat(container.querySelector<HTMLElement>(TICK)!.style.left)).toBeCloseTo((42.5 / 43) * 100, 3)
  })

  it('tick at the top is drawn at the end', () => {
    const { container } = setup({ otherLoomsGB: 4.8 })
    expect(container.querySelector<HTMLElement>(TICK)!.style.left).toBe('100%')
  })

  it('no tick when free is under the first stop', () => {
    expect(setup({ otherLoomsGB: 26.5 }).container.querySelector(TICK)).toBeNull()
  })

  it('shows "That’s 11% of what Qwen3.8 27B needs."', () => {
    setup()
    expect(screen.getByText('That’s 11% of what Qwen3.8 27B needs.')).toBeInTheDocument()
  })

  it('under free: "3.7 GB is free now. Other looms take 23.3 of 27 GB."', () => {
    const { container } = setup()
    expect(screen.getByText('3.7 GB is free now. Other looms take 23.3 of 27 GB.')).toBeInTheDocument()
    expect(warnings(container)).toEqual([])
  })

  it('exactly at free is still under it', () => {
    const { container } = setup({ memoryGB: 3.7 })
    expect(screen.getByText('3.7 GB is free now. Other looms take 23.3 of 27 GB.')).toBeInTheDocument()
    expect(warnings(container)).toEqual([])
  })

  it('with no other looms, only what’s free', () => {
    setup({ otherLoomsGB: 0 })
    expect(screen.getByText('27 GB is free now.')).toBeInTheDocument()
    expect(screen.queryByText(/Other looms take/)).toBeNull()
  })

  it('over free warns "Past 3.7 GB this loom waits until you pause one." and doesn’t block', () => {
    const { container, onMemory } = setup({ memoryGB: 4 })
    expect(warnings(container)).toEqual(['Other looms take 23.3 of 27 GB. Past 3.7 GB this loom waits until you pause one.'])
    expect(screen.queryByText(/is free now/)).toBeNull()
    expect(memory()).toBeEnabled()
    fireEvent.keyDown(memory(), { key: 'ArrowRight' })
    expect(onMemory).toHaveBeenLastCalledWith(4.5)
  })

  it('with under 1 GB free, every amount waits', () => {
    const { container } = setup({ otherLoomsGB: 26.5, memoryGB: 1 })
    expect(warnings(container)).toEqual(['Other looms take 26.5 of 27 GB. This loom waits until you pause one.'])
  })

  it('Use sets the suggestion and hides when equal', async () => {
    const suggestion = { gb: 3.5, text: 'Suggested: 3.5 GB, what’s free here' }
    const { unmount, onMemory } = setup({ suggestion })
    expect(screen.getByText(suggestion.text)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Use' }))
    expect(onMemory).toHaveBeenCalledTimes(1)
    expect(onMemory).toHaveBeenCalledWith(3.5)
    unmount()
    setup({ suggestion, memoryGB: 3.5 })
    expect(screen.queryByRole('button', { name: 'Use' })).toBeNull()
    expect(screen.queryByText(suggestion.text)).toBeNull()
  })

  it('Use doesn’t submit the form around it', () => {
    setup({ suggestion: { gb: 3.5, text: 'An equal share is 3.5 GB' } })
    expect(screen.getByRole('button', { name: 'Use' })).toHaveAttribute('type', 'button')
  })

  it('no suggestion, no Use', () => {
    setup({ suggestion: null })
    expect(screen.queryByRole('button', { name: 'Use' })).toBeNull()
  })
})

describe('a limit under 1 GB', () => {
  it('has nothing to pick', () => {
    const { container } = setup({ limitGB: 0.5, otherLoomsGB: 0, memoryGB: 1, suggestion: { gb: 1, text: 'Suggested: 1 GB, the least you can give' } })
    noMemorySlider()
    expect(warnings(container)).toEqual(['This machine can’t give 1 GB'])
    expect(screen.queryByRole('button', { name: 'Use' })).toBeNull()
    expect(screen.queryByText(/of what Qwen3.8 27B needs/)).toBeNull()
    expect(compute()).toBeInTheDocument()
  })
})

describe('copies', () => {
  it('copies: no memory slider, "A full copy always takes 10.6 GB."', () => {
    const { container } = setup({ layout: 'copies', model: ministral, otherLoomsGB: 0, suggestion: { gb: 3, text: 'Suggested: 3 GB' } })
    noMemorySlider()
    expect(screen.getByText('Memory to give')).toBeInTheDocument()
    expect(screen.getByText('10.6 GB')).toBeInTheDocument()
    expect(screen.getByText('A full copy always takes 10.6 GB.')).toBeInTheDocument()
    expect(warnings(container)).toEqual([])
    expect(screen.queryByRole('button', { name: 'Use' })).toBeNull()
    expect(screen.queryByText(/is free now/)).toBeNull()
    expect(compute()).toBeInTheDocument()
  })

  it('copies past free warns "Other looms take 23.3 of 27 GB. This loom waits until you pause one."', () => {
    const { container } = setup({ layout: 'copies', model: ministral })
    expect(warnings(container)).toEqual(['Other looms take 23.3 of 27 GB. This loom waits until you pause one.'])
  })

  it('a copy that fits exactly what’s free doesn’t warn', () => {
    const { container } = setup({ layout: 'copies', model: ministral, otherLoomsGB: 16.4 })
    expect(warnings(container)).toEqual([])
  })

  it('too big says use Split, and not that it waits', () => {
    const { container } = setup({ layout: 'copies', model: { name: 'Qwen3 32B', memoryGB: 38 } })
    expect(warnings(container)).toEqual(['A full copy takes 38 GB and this machine can use 27 GB. Use Split.'])
  })
})

describe('compute', () => {
  it('compute slider 10..100 step 5', () => {
    const { onCompute } = setup()
    const slider = compute()
    expect(slider).toHaveAttribute('min', '10')
    expect(slider).toHaveAttribute('max', '100')
    expect(slider).toHaveAttribute('step', '5')
    expect(slider).toHaveValue('80')
    expect(slider).toHaveAttribute('aria-valuetext', '80%')
    fireEvent.keyDown(slider, { key: 'ArrowRight' })
    expect(onCompute).toHaveBeenLastCalledWith(85)
    fireEvent.change(slider, { target: { value: '10' } })
    expect(onCompute).toHaveBeenLastCalledWith(10)
  })

  it('a GPU names itself, with the q', () => {
    setup({ machine: { ...apple36, gpuModel: 'Apple M3 Pro' } })
    expect(screen.getByText('Apple M3 Pro. Lower is easier on this machine, slower for the loom.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'About the GPU you give' })).toHaveAccessibleDescription(
      'Shareloom never uses more of the GPU than this. On a machine with no GPU this is the CPU.',
    )
  })

  it('no GPU: "CPU to give", "Of 8 cores."', () => {
    setup({ machine: pc12, limitGB: 9.6, otherLoomsGB: 0, model: gptOss, memoryGB: 5 })
    expect(compute('CPU')).toBeInTheDocument()
    expect(screen.queryByRole('slider', { name: /^GPU to give/ })).toBeNull()
    expect(screen.getByText('Of 8 cores. Lower is easier on this machine, slower for the loom.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'About the CPU you give' })).toBeInTheDocument()
  })
})

describe('feeling slow', () => {
  const noGpu = { machine: pc12, limitGB: 9.6, otherLoomsGB: 0, model: gptOss }
  const NOTE = 'Up to 9.6 GB, 80% of its RAM. Above 7.2 GB this machine may feel slow.'

  it('no GPU above 60% RAM: "Above 7.2 GB this machine may feel slow."', () => {
    const { container } = setup({ ...noGpu, memoryGB: 8 })
    expect(warnings(container)).toEqual(['Above 7.2 GB this machine may feel slow.'])
    expect(screen.queryByText(NOTE)).toBeNull()
  })

  it.each([5, 7.2])('no GPU at %d GB only says where it starts', (memoryGB) => {
    const { container } = setup({ ...noGpu, memoryGB })
    expect(screen.getByText(NOTE)).not.toHaveClass('hint--warn')
    expect(warnings(container)).toEqual([])
  })

  it('a slider that can’t reach 60% says nothing about it', () => {
    setup({ ...noGpu, model: { name: 'Small', memoryGB: 5 }, memoryGB: 3 })
    expect(screen.queryByText(/may feel slow/)).toBeNull()
  })

  it('a machine with a GPU never hears it', () => {
    setup({ machine: { ...apple36, ramGB: 12 }, limitGB: 9.6, otherLoomsGB: 0, model: gptOss, memoryGB: 8 })
    expect(screen.queryByText(/may feel slow/)).toBeNull()
  })

  it('a full copy past 60% on no GPU warns too', () => {
    const { container } = setup({ ...noGpu, layout: 'copies', model: { name: 'Qwen3 8B', memoryGB: 7.3 } })
    expect(warnings(container)).toEqual(['Above 7.2 GB this machine may feel slow.'])
  })

  it('a copy too big for no GPU only says use Split', () => {
    const { container } = setup({ ...noGpu, layout: 'copies', model: { name: 'Qwen3 32B', memoryGB: 38 } })
    expect(warnings(container)).toEqual(['A full copy takes 38 GB and this machine can use 9.6 GB. Use Split.'])
  })

  it('a full copy under 60% on no GPU doesn’t', () => {
    setup({ ...noGpu, layout: 'copies', model: { name: 'Small', memoryGB: 5 } })
    expect(screen.queryByText(/may feel slow/)).toBeNull()
  })
})
