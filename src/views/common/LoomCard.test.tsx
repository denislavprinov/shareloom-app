import { expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { CardKind, CardState } from '../../checks/evaluate'
import { internetPublic, models } from './fixtures'
import { LoomCard } from './LoomCard'

const TEXT: Record<CardKind, string> = {
  qualify: 'You qualify', unknown: 'Speed not tested', requested: 'Requested', member: 'You’re a member',
  below: 'Below minimum: RAM', full: 'Full',
}
const state = (kind: CardKind): CardState => ({ kind, text: TEXT[kind], shortGroups: kind === 'below' ? ['ram'] : [] })

it.each([['qualify', 'Join'], ['unknown', 'Join'], ['requested', 'View'], ['member', 'Open'], ['below', null], ['full', null]] as const)(
  '%s shows %s',
  async (kind, action) => {
    const onAction = vi.fn()
    render(<LoomCard loom={internetPublic} model={models[0]} state={state(kind)} onAction={onAction} />)
    expect(screen.getByRole('heading', { name: 'Translators’ Guild' })).toBeInTheDocument()
    expect(screen.getByText(TEXT[kind])).toBeInTheDocument()
    if (action === null) {
      expect(screen.queryByRole('button')).toBeNull()
      return
    }
    const button = screen.getByRole('button', { name: new RegExp(`^${action} `) })
    expect(button).toHaveClass(action === 'Join' ? 'btn--dark' : 'btn--glass')
    await userEvent.click(button)
    expect(onAction).toHaveBeenCalledOnce()
  },
)

it('below marks its short groups', () => {
  render(<LoomCard loom={internetPublic} model={models[0]} state={state('below')} />)
  expect(screen.getByText('RAM').closest('li')).toHaveClass('is-short')
  expect(screen.getByText('CPU').closest('li')).not.toHaveClass('is-short')
})

it('preview shows placeholders and a static Join', () => {
  const draft = { ...internetPublic, name: '', description: '', memberCount: 1 }
  render(<LoomCard loom={draft} model={models[0]} state={state('below')} preview />)
  expect(screen.getByText('Name your loom')).toHaveClass('placeholder')
  expect(screen.getByText('One line on what it’s for')).toHaveClass('placeholder')
  expect(screen.getByText('You qualify')).toBeInTheDocument()
  expect(screen.queryByRole('button')).toBeNull()
  expect(screen.getByText('Join')).toHaveClass('btn', 'btn--dark', 'is-static')
  expect(screen.getByText('Join')).toHaveAttribute('aria-hidden', 'true')
})
