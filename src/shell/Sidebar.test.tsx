import { describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { parseHash } from './router'
import { Sidebar } from './Sidebar'

// The account menu has its own tests; here it would only need a session.
vi.mock('./AccountMenu', () => ({ AccountMenu: () => null }))

const navLinks = () => within(screen.getByRole('list')).getAllByRole('link')

describe('Sidebar', () => {
  it('lists the four destinations in order with their hashes', () => {
    render(<Sidebar route={parseHash('#discover')} />)
    expect(screen.getByText('Shareloom')).toBeInTheDocument()
    expect(navLinks().map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Discover', '#discover'],
      ['My looms', '#my-looms'],
      ['Create loom', '#create'],
      ['This machine', '#machine'],
    ])
  })

  it('marks My looms as parent on a loom route', () => {
    const { rerender } = render(<Sidebar route={parseHash('#loom/LM-7K3Q-92XD')} />)
    expect(screen.getByRole('link', { name: 'My looms' })).toHaveAttribute('aria-current', 'true')
    expect(navLinks().filter((a) => a.hasAttribute('aria-current'))).toHaveLength(1)

    rerender(<Sidebar route={parseHash('#my-looms')} />)
    expect(screen.getByRole('link', { name: 'My looms' })).toHaveAttribute('aria-current', 'page')

    rerender(<Sidebar route={parseHash('#join-check/LM-7K3Q-92XD')} />)
    expect(screen.getByRole('link', { name: 'Discover' })).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('link', { name: 'My looms' })).not.toHaveAttribute('aria-current')
  })

  it('shows the count when defined', () => {
    const { rerender } = render(<Sidebar route={parseHash('#discover')} />)
    expect(document.querySelector('.nav__count')).toBeNull()
    rerender(<Sidebar route={parseHash('#discover')} myLoomsCount={0} />)
    expect(document.querySelector('.nav__count')).toHaveTextContent('0')
  })

  it('hides the badge at 0 and labels it otherwise', () => {
    const { rerender } = render(<Sidebar route={parseHash('#discover')} pendingRequests={0} />)
    expect(document.querySelector('.nav__badge')).toBeNull()

    rerender(<Sidebar route={parseHash('#discover')} pendingRequests={3} />)
    const badge = screen.getByLabelText('3 join requests waiting')
    expect(badge).toHaveTextContent('3')
    expect(badge).toHaveClass('badge', 'nav__badge')
    expect(within(screen.getByRole('link', { name: /My looms/ })).getByText('3')).toBe(badge)
  })

  it('shows the machine line only when given', () => {
    const { rerender } = render(<Sidebar route={parseHash('#discover')} />)
    expect(document.querySelector('.machine-line')).toBeNull()

    rerender(<Sidebar route={parseHash('#discover')} machine={{ name: 'Mira’s MacBook Pro', online: true }} />)
    const line = screen.getByRole('link', { name: 'Mira’s MacBook Pro · Online' })
    expect(line).toHaveAttribute('href', '#machine')
    expect(line).toHaveClass('machine-line')
    expect(line.querySelector('.online')).not.toHaveClass('is-offline')

    rerender(<Sidebar route={parseHash('#discover')} machine={{ name: 'Mira’s MacBook Pro', online: false }} />)
    expect(screen.getByRole('link', { name: 'Mira’s MacBook Pro · Offline' }).querySelector('.online')).toHaveClass('is-offline')
  })
})
