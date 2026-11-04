import { expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { modelById } from '../../catalogue/catalogue'
import type { CardKind, CardView } from '../../checks/fit'
import { internetPublic, models, splitPublic } from './fixtures'
import { LoomCard } from './LoomCard'

const TEXT: Record<CardKind, string> = {
  member: 'You’re a member', requested: 'Request sent', 'no-fit': 'A full copy won’t fit', 'no-disk': 'Not enough disk',
  full: 'Full', free: 'You have 3.7 GB free', 'little-free': 'Less than 1 GB free', fits: 'A full copy fits',
}
const ACTION: Record<CardKind, CardView['action']> = {
  member: 'open', requested: 'view', 'no-fit': 'why', 'no-disk': 'why', full: null, free: 'join', 'little-free': 'join', fits: 'join',
}
const state = (kind: CardKind): CardView => ({ kind, text: TEXT[kind], action: ACTION[kind] })

const qwen38 = modelById('qwen3.8-27b-q4km')!   // takes 22.2 GB
const split = (givenTotalTenths?: number) => ({ ...splitPublic, givenTotalTenths })

it.each([
  ['member', 'member', 'Open'], ['requested', 'sent', 'View'], ['no-fit', 'below', 'Why'], ['no-disk', 'below', 'Why'],
  ['full', 'full', null], ['little-free', 'full', 'Join'], ['free', 'ok', 'Join'], ['fits', 'ok', 'Join'],
] as const)(
  'each cardFor kind renders its pill and button: %s is pill--%s with %s',
  async (kind, pill, action) => {
    const onAction = vi.fn()
    render(<LoomCard loom={internetPublic} model={models[0]} state={state(kind)} onAction={onAction} />)
    expect(screen.getByRole('heading', { name: 'Translators’ Guild' })).toBeInTheDocument()
    expect(screen.getByText(TEXT[kind])).toHaveClass('pill', `pill--${pill}`)
    if (action === null) {
      expect(screen.queryByRole('button')).toBeNull()
      return
    }
    const button = screen.getByRole('button', { name: new RegExp(`^${action} `) })
    expect(button).toHaveClass(action === 'Join' ? 'btn--ink' : 'btn--line')
    await userEvent.click(button)
    expect(onAction).toHaveBeenCalledOnce()
  },
)

it.each([
  ['member', 'Open Translators’ Guild'], ['requested', 'View request to Translators’ Guild'], ['fits', 'Join Translators’ Guild'],
  ['no-fit', 'Why a copy of Qwen3 8B won’t fit'], ['no-disk', 'Why Qwen3 8B won’t fit on this disk'],
] as const)('%s names its button "%s"', (kind, name) => {
  render(<LoomCard loom={internetPublic} model={models[0]} state={state(kind)} />)
  expect(screen.getByRole('button', { name })).toBeInTheDocument()
})

it('only a full loom’s steel pill draws the seats: little-free claims nothing', () => {
  const { unmount } = render(<LoomCard loom={internetPublic} model={models[0]} state={state('full')} />)
  expect(screen.getByText('Full').querySelector('svg')).not.toBeNull()
  unmount()
  render(<LoomCard loom={internetPublic} model={models[0]} state={state('little-free')} />)
  expect(screen.getByText('Less than 1 GB free').querySelector('svg')).toBeNull()
})

it('split card shows "14 of 22.2 GB given" and "8.2 GB to go"', () => {
  const { container } = render(<LoomCard loom={split(140)} model={qwen38} state={state('free')} />)
  expect(screen.getByText('14 of 22.2 GB given')).toBeInTheDocument()
  expect(screen.getByText('8.2 GB to go')).toBeInTheDocument()
  expect(container.querySelector('.capacity .dprog--light')?.children).toHaveLength(34)
  expect(container.querySelectorAll('.dprog--light .on')).toHaveLength(21)
})

it('a split loom from before the total reads as nothing given', () => {
  render(<LoomCard loom={split()} model={qwen38} state={state('free')} />)
  expect(screen.getByText('0 of 22.2 GB given')).toBeInTheDocument()
  expect(screen.getByText('22.2 GB to go')).toBeInTheDocument()
})

it('"Has enough" past the model', () => {
  for (const [tenths, given] of [[360, '36 of 22.2 GB given'], [222, '22.2 of 22.2 GB given']] as const) {
    const { container, unmount } = render(<LoomCard loom={split(tenths)} model={qwen38} state={state('member')} />)
    expect(screen.getByText(given)).toBeInTheDocument()
    expect(screen.getByText('Has enough')).toBeInTheDocument()
    expect(screen.queryByText(/GB to go/)).toBeNull()
    expect(container.querySelectorAll('.dprog--light i:not(.on)')).toHaveLength(0)
    unmount()
  }
})

it('copies shows "A full copy on each machine", never a total', () => {
  const { container } = render(<LoomCard loom={{ ...internetPublic, givenTotalTenths: 140 }} model={models[0]} state={state('fits')} />)
  expect(screen.getByText('A full copy on each machine')).toBeInTheDocument()
  expect(screen.getByText('7.3 GB')).toBeInTheDocument()
  expect(screen.queryByText(/given/)).toBeNull()
  expect(screen.queryByText(/to go/)).toBeNull()
  expect(screen.queryByText('Has enough')).toBeNull()
  expect(container.querySelector('.dprog')).toBeNull()
})

it('shows its thread, tag, owner and seats', () => {
  const { container } = render(<LoomCard loom={internetPublic} model={models[0]} state={state('fits')} />)
  expect(container.querySelector('article')).toHaveClass('lc', 't0')
  expect(screen.getByText('Internet')).toHaveClass('tag')
  expect(screen.getByText('Qwen3 8B')).toHaveClass('mchip')
  expect(screen.getByText('Sofia Marchetti')).toBeInTheDocument()
  expect(screen.getByRole('img', { name: '2 of 12 seats taken' })).toBeInTheDocument()
  expect(screen.getByText('/12')).toBeInTheDocument()
})

it('a private loom says so beside its network', () => {
  render(<LoomCard loom={{ ...internetPublic, visibility: 'private' }} model={models[0]} state={state('fits')} />)
  expect(screen.getByText('Private')).toHaveClass('tag')
})

it('preview shows placeholders and a static Join', () => {
  const draft = { ...internetPublic, name: '', description: '', memberCount: 1 }
  const note: CardView = { kind: 'fits', text: 'Each machine sees what it can give', action: 'join' }
  const { container } = render(<LoomCard loom={draft} model={models[0]} state={note} preview />)
  expect(screen.getByText('Name your loom')).toHaveClass('placeholder')
  expect(screen.getByText('One line on what it’s for')).toHaveClass('placeholder')
  expect(screen.getByText('Each machine sees what it can give')).toHaveClass('hint')
  expect(container.querySelector('.pill')).toBeNull()
  expect(screen.queryByRole('button')).toBeNull()
  expect(screen.getByText('Join')).toHaveClass('btn', 'btn--ink', 'is-static')
  expect(screen.getByText('Join')).toHaveAttribute('aria-hidden', 'true')
})
