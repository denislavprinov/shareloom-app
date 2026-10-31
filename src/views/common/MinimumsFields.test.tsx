import { expect, it, vi } from 'vitest'
import { useState } from 'react'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { Minimums, NetworkMode } from '../../data/types'
import { CapField, clampMinimums, MinimumsFields } from './MinimumsFields'

const start: Minimums = {
  cpuCores: 8, gpu: 'any', vramGB: null, ramGB: 16, os: ['macos', 'windows', 'linux'], downMbps: 100, upMbps: 20, latencyMs: 100,
}

// The fields are controlled: the harness holds the value, as the forms do.
function Harness({ initial = start, network = 'internet', onChange }: { initial?: Minimums; network?: NetworkMode; onChange: (m: Minimums) => void }) {
  const [value, setValue] = useState(initial)
  return <MinimumsFields idPrefix="t" network={network} value={value} onChange={(m) => { setValue(m); onChange(m) }} />
}

const setup = (props: { initial?: Minimums; network?: NetworkMode } = {}) => {
  const onChange = vi.fn<(m: Minimums) => void>()
  const user = userEvent.setup()
  render(<Harness {...props} onChange={onChange} />)
  return { user, onChange, last: () => onChange.mock.lastCall?.[0] }
}

it('VRAM input is disabled unless Min. VRAM is pressed', async () => {
  const { user } = setup()
  const vram = screen.getByLabelText('Minimum VRAM in GB')
  expect(vram).toBeDisabled()
  await user.click(screen.getByRole('button', { name: 'Min. VRAM' }))
  expect(screen.getByRole('button', { name: 'Min. VRAM' })).toHaveAttribute('aria-pressed', 'true')
  expect(vram).toBeEnabled()
  await user.click(screen.getByRole('button', { name: 'None required' }))
  expect(vram).toBeDisabled()
})

it('lan hides Download, Upload and Latency', () => {
  const { unmount } = render(<MinimumsFields idPrefix="i" network="internet" value={start} onChange={() => {}} />)
  for (const label of ['Download', 'Upload', 'Latency']) expect(screen.getByLabelText(label)).toBeInTheDocument()
  unmount()
  render(<MinimumsFields idPrefix="l" network="lan" value={start} onChange={() => {}} />)
  for (const label of ['Download', 'Upload', 'Latency']) expect(screen.queryByLabelText(label)).toBeNull()
  expect(screen.getByLabelText('CPU')).toBeInTheDocument()
})

it('clamps CPU to 1..128 on blur', async () => {
  const { user, last } = setup()
  const cpu = screen.getByLabelText('CPU')
  await user.clear(cpu)
  await user.type(cpu, '500')
  await user.tab()
  expect(cpu).toHaveValue(128)
  expect(last()?.cpuCores).toBe(128)
  await user.clear(cpu)
  await user.type(cpu, '0')
  await user.tab()
  expect(cpu).toHaveValue(1)
  expect(last()?.cpuCores).toBe(1)
})

it('rounds to whole numbers: CPU 4.5 blurs to 5', async () => {
  const { user, last } = setup()
  const cpu = screen.getByLabelText('CPU')
  await user.clear(cpu)
  await user.type(cpu, '4.5')
  await user.tab()
  expect(cpu).toHaveValue(5)
  expect(last()?.cpuCores).toBe(5)
})

it('leaving Min. VRAM sends vramGB null; coming back restores the last value', async () => {
  const { user, last } = setup({ initial: { ...start, gpu: 'vram', vramGB: 12 } })
  const vram = screen.getByLabelText('Minimum VRAM in GB')
  expect(vram).toHaveValue(12)
  await user.clear(vram)
  await user.type(vram, '20')
  await user.tab()
  expect(last()).toMatchObject({ gpu: 'vram', vramGB: 20 })
  await user.click(screen.getByRole('button', { name: 'Any GPU' }))
  expect(last()).toMatchObject({ gpu: 'any', vramGB: null })
  await user.click(screen.getByRole('button', { name: 'Min. VRAM' }))
  expect(last()).toMatchObject({ gpu: 'vram', vramGB: 20 })
})

it('Min. VRAM starts at 8 when no VRAM was entered', async () => {
  const { user, last } = setup()
  await user.click(screen.getByRole('button', { name: 'Min. VRAM' }))
  expect(last()).toMatchObject({ gpu: 'vram', vramGB: 8 })
})

it('operating systems toggle in a fixed order', async () => {
  const { user, last } = setup({ initial: { ...start, os: ['linux'] } })
  await user.click(screen.getByLabelText('macOS'))
  expect(last()?.os).toEqual(['macos', 'linux'])
  await user.click(screen.getByLabelText('Linux'))
  expect(last()?.os).toEqual(['macos'])
})

it('clampMinimums makes rule-valid minimums', () => {
  const loose: Minimums = { cpuCores: 4.5, gpu: 'any', vramGB: 12, ramGB: 0, os: ['macos'], downMbps: 0.4, upMbps: 20000, latencyMs: 99.6 }
  expect(clampMinimums(loose, 'internet')).toEqual({
    cpuCores: 5, gpu: 'any', vramGB: null, ramGB: 2, os: ['macos'], downMbps: 1, upMbps: 10000, latencyMs: 100,
  })
  expect(clampMinimums(loose, 'lan')).toMatchObject({ downMbps: null, upMbps: null, latencyMs: null })
  expect(clampMinimums({ ...loose, gpu: 'vram', vramGB: 300 }, 'internet').vramGB).toBe(192)
  expect(clampMinimums({ ...loose, gpu: 'vram', vramGB: null }, 'internet').vramGB).toBe(8)
  expect(clampMinimums({ ...loose, latencyMs: null }, 'internet').latencyMs).toBeNull()
})

it('CapField clamps to min..64 on blur', async () => {
  const user = userEvent.setup()
  const onChange = vi.fn<(n: number) => void>()
  function Cap() {
    const [cap, setCap] = useState(8)
    return <CapField idPrefix="c" value={cap} min={5} onChange={(n) => { setCap(n); onChange(n) }} />
  }
  render(<Cap />)
  const number = screen.getByLabelText('Participant cap, number')
  await user.clear(number)
  await user.type(number, '2')
  await user.tab()
  expect(number).toHaveValue(5)
  expect(screen.getByLabelText('Participant cap')).toHaveValue('5')
  expect(onChange).toHaveBeenLastCalledWith(5)
  await user.clear(number)
  await user.type(number, '99')
  await user.tab()
  expect(number).toHaveValue(64)
  expect(onChange).toHaveBeenLastCalledWith(64)
})
