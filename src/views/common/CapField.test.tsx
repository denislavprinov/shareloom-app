import { expect, it, vi } from 'vitest'
import { useState } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { CapField } from './CapField'

const setup = (min: number, start: number) => {
  const onChange = vi.fn<(n: number) => void>()
  function Cap() {
    const [cap, setCap] = useState(start)
    return <CapField idPrefix="c" value={cap} min={min} onChange={(n) => { setCap(n); onChange(n) }} />
  }
  render(<Cap />)
  return { onChange, slider: screen.getByRole('slider', { name: 'Participant cap' }) }
}

it('CapField stays in min..64', () => {
  const { onChange, slider } = setup(5, 5)
  expect(slider).toHaveAttribute('min', '5')
  expect(slider).toHaveAttribute('max', '64')
  fireEvent.keyDown(slider, { key: 'ArrowLeft' })
  expect(slider).toHaveValue('5')
  fireEvent.keyDown(slider, { key: 'ArrowRight' })
  expect(onChange).toHaveBeenLastCalledWith(6)
  expect(slider).toHaveAttribute('aria-valuetext', '6 people')
})

it('the top is 64', () => {
  const { onChange, slider } = setup(2, 64)
  fireEvent.keyDown(slider, { key: 'ArrowRight' })
  expect(onChange).toHaveBeenLastCalledWith(64)
  expect(slider).toHaveAttribute('aria-valuetext', '64 people')
})

it('a value under the floor shows the floor', () => {
  const { slider } = setup(5, 3)
  expect(slider).toHaveValue('5')
  expect(slider).toHaveAttribute('aria-valuetext', '5 people')
})

it('the floor is never under 2', () => {
  expect(setup(1, 2).slider).toHaveAttribute('min', '2')
})
