import { afterEach, expect, it, vi } from 'vitest'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Announcer } from './announce'
import { CopyButton } from './CopyButton'
import { internetPublic, lanPublic } from './fixtures'
import { Hint, HintLayer } from './Hint'
import { netLabel, ReqList } from './parts'

afterEach(() => vi.useRealTimers())

it('Hint is a button named "About X" described by its text', () => {
  render(<Hint about="X">Looms to join. Owners approve each request.</Hint>)
  const button = screen.getByRole('button', { name: 'About X' })
  expect(button).toHaveTextContent('?')
  expect(button).toHaveAccessibleDescription('Looms to join. Owners approve each request.')
})

it('HintLayer shows a hint on focus and hides it on Escape', async () => {
  const user = userEvent.setup()
  const { container } = render(<><HintLayer /><Hint about="X">The text</Hint></>)
  const tip = container.querySelector<HTMLElement>('.floating-tip')!
  expect(tip).not.toBeVisible()
  await user.tab()
  expect(tip).toBeVisible()
  expect(tip).toHaveTextContent('The text')
  await user.keyboard('{Escape}')
  expect(tip).not.toBeVisible()
})

it('CopyButton writes to the clipboard and shows Copied', async () => {
  // shouldAdvanceTime: Testing Library's asyncWrapper ends every user-event call with a setTimeout(0)
  // that it advances only for `jest` fake timers; without it, `user.click` never resolves.
  vi.useFakeTimers({ shouldAdvanceTime: true })
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
  const write = vi.spyOn(navigator.clipboard, 'writeText')
  const { container } = render(<><Announcer /><CopyButton text="LM-7K3Q-92XD" what="loom ID" size="xs" /></>)
  await user.click(screen.getByRole('button', { name: 'Copy loom ID' }))
  expect(write).toHaveBeenCalledWith('LM-7K3Q-92XD')
  expect(screen.getByRole('button', { name: 'Copied loom ID' })).toHaveClass('btn', 'btn--glass', 'btn--xs')
  act(() => vi.advanceTimersByTime(100))
  expect(container.querySelector('#announcer')).toHaveTextContent('Copied')
  act(() => vi.advanceTimersByTime(1500))
  expect(screen.getByRole('button', { name: 'Copy loom ID' })).toBeInTheDocument()
})

it('NetChip and NetTag say Internet · Split only for split internet looms', () => {
  expect(netLabel({ network: 'internet', layout: 'copies' }, false)).toBe('Internet')
  expect(netLabel({ network: 'internet', layout: 'split' }, false)).toBe('Internet · Split')
  expect(netLabel({ network: 'lan', layout: 'split' }, false)).toBe('Local')
  expect(netLabel({ network: 'lan', layout: 'split' }, true)).toBe('Local network')
  expect(netLabel({ network: 'internet', layout: 'split' }, true)).toBe('Internet · Split')
})

it('ReqList marks short groups with is-short and hides Net on lan', () => {
  const { unmount } = render(<ReqList minimums={internetPublic.minimums} network="internet" shortGroups={['ram', 'net']} />)
  const list = screen.getByRole('list', { name: 'Minimum requirements' })
  const items = within(list).getAllByRole('listitem')
  expect(items.map((li) => li.textContent)).toEqual([
    'CPU8 cores', 'GPU16 GB', 'RAM32 GB', 'OSmacOS / Windows / Linux', 'Net100 ↓ / 20 ↑ Mbps · 100 ms',
  ])
  expect(items.map((li) => li.classList.contains('is-short'))).toEqual([false, false, true, false, true])
  unmount()

  render(<ReqList minimums={lanPublic.minimums} network="lan" shortGroups={[]} />)
  expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
    'CPU4 cores', 'GPUnot needed', 'RAM16 GB', 'OSmacOS / Windows / Linux',
  ])
  expect(document.querySelector('.is-short')).toBeNull()
})
