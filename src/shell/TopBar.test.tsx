import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { parseHash } from './router'
import { TopBar } from './TopBar'

// The account menu has its own tests; here it would only need a session.
vi.mock('./AccountMenu', () => ({ AccountMenu: () => null }))

const navLinks = () => within(screen.getByRole('navigation', { name: 'Main' })).getAllByRole('link')
const bar = () => document.querySelector('header.topbar')

describe('TopBar', () => {
  it('lists the four destinations in order with their hashes', () => {
    render(<TopBar route={parseHash('#discover')} />)
    expect(screen.getByRole('link', { name: 'Shareloom' })).toHaveAttribute('href', '#discover')
    expect(screen.getByText('Shareloom')).toBeInTheDocument()
    expect(navLinks().map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Discover', '#discover'],
      ['My looms', '#my-looms'],
      ['Create loom', '#create'],
      ['This machine', '#machine'],
    ])
  })

  it('renders the sheet’s .bar with no .app root of its own', () => {
    render(<TopBar route={parseHash('#discover')} />)
    expect(bar()!.closest('.app')).toBeNull()
    expect(bar()!.querySelector(':scope > .bar > .brand')).not.toBeNull()
    expect(bar()!.querySelector(':scope > .bar > .bar__end')).not.toBeNull()
  })

  it('nav marks the current route with aria-current', () => {
    const { rerender } = render(<TopBar route={parseHash('#loom/LM-7K3Q-92XD')} />)
    expect(screen.getByRole('link', { name: 'My looms' })).toHaveAttribute('aria-current', 'true')
    expect(navLinks().filter((a) => a.hasAttribute('aria-current'))).toHaveLength(1)

    rerender(<TopBar route={parseHash('#my-looms')} />)
    expect(screen.getByRole('link', { name: 'My looms' })).toHaveAttribute('aria-current', 'page')

    rerender(<TopBar route={parseHash('#join-check/LM-7K3Q-92XD')} />)
    expect(screen.getByRole('link', { name: 'Discover' })).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('link', { name: 'My looms' })).not.toHaveAttribute('aria-current')
  })

  it('My looms shows count and "2 join requests waiting"', () => {
    const { rerender } = render(<TopBar route={parseHash('#discover')} pendingRequests={0} />)
    expect(document.querySelector('.nav__n')).toBeNull()
    expect(document.querySelector('.badge')).toBeNull()

    rerender(<TopBar route={parseHash('#discover')} myLoomsCount={0} pendingRequests={0} />)
    expect(document.querySelector('.nav__n')).toHaveTextContent('0')
    expect(document.querySelector('.badge')).toBeNull()

    rerender(<TopBar route={parseHash('#discover')} myLoomsCount={4} pendingRequests={2} />)
    const link = screen.getByRole('link', { name: /^My looms/ })
    expect(link.querySelector('.nav__n')).toHaveTextContent('4')
    const badge = screen.getByLabelText('2 join requests waiting')
    expect(badge).toHaveTextContent('2')
    expect(badge).toHaveClass('badge')
    expect(within(link).getByText('2')).toBe(badge)
  })

  it('has no mline until the machine is known', () => {
    render(<TopBar route={parseHash('#discover')} />)
    expect(document.querySelector('.mline')).toBeNull()
  })

  it('mline shows machine and Online', () => {
    render(<TopBar route={parseHash('#discover')} machine={{ name: 'Mira’s MacBook Pro', online: true }} />)
    const line = screen.getByRole('link', { name: 'Mira’s MacBook Pro · Online' })
    expect(line).toHaveAttribute('href', '#machine')
    expect(line).toHaveClass('mline')
    expect(line).toHaveTextContent('Mira’s MacBook Pro · Online')
    expect(line.querySelector('.online')).not.toHaveClass('online--off')
  })

  it('online--off when offline', () => {
    render(<TopBar route={parseHash('#discover')} machine={{ name: 'Mira’s MacBook Pro', online: false }} />)
    expect(screen.getByRole('link', { name: 'Mira’s MacBook Pro · Offline' }).querySelector('.online')).toHaveClass('online--off')
  })

  it('puts its children in a row under the bar', () => {
    render(<TopBar route={parseHash('#discover')}><p>Under the bar</p></TopBar>)
    expect(bar()).toContainElement(screen.getByText('Under the bar'))
    expect(document.querySelector('.bar')).not.toContainElement(screen.getByText('Under the bar'))
  })

  describe('solid ground', () => {
    afterEach(() => {
      // The instance's own property, over jsdom's: deleting it leaves jsdom's as it was.
      delete (document as unknown as { scrollingElement?: unknown }).scrollingElement
    })

    it('bar turns solid once main scrolls', () => {
      render(
        <>
          <TopBar route={parseHash('#discover')} />
          <main id="main" />
        </>,
      )
      const main = document.getElementById('main')!
      expect(bar()).not.toHaveClass('topbar--solid')

      main.scrollTop = 40
      fireEvent.scroll(main)
      expect(bar()).toHaveClass('topbar--solid')

      main.scrollTop = 0
      fireEvent.scroll(main)
      expect(bar()).not.toHaveClass('topbar--solid')
    })

    it('bar turns solid once the page scrolls, as it does in a narrow window', () => {
      const page = { scrollTop: 0 }
      Object.defineProperty(document, 'scrollingElement', { configurable: true, value: page })
      render(
        <>
          <TopBar route={parseHash('#discover')} />
          <main id="main" />
        </>,
      )
      page.scrollTop = 40
      fireEvent.scroll(document)
      expect(bar()).toHaveClass('topbar--solid')

      page.scrollTop = 0
      fireEvent.scroll(document)
      expect(bar()).not.toHaveClass('topbar--solid')
    })

    it('stays clear while main bounces past its top', () => {
      render(
        <>
          <TopBar route={parseHash('#discover')} />
          <main id="main" />
        </>,
      )
      const main = document.getElementById('main')!
      main.scrollTop = -12
      fireEvent.scroll(main)
      expect(bar()).not.toHaveClass('topbar--solid')
    })

    it('stops listening when it unmounts', () => {
      const remove = vi.spyOn(window, 'removeEventListener')
      const { unmount } = render(<TopBar route={parseHash('#discover')} />)
      unmount()
      expect(remove).toHaveBeenCalledWith('scroll', expect.any(Function), { capture: true })
      remove.mockRestore()
    })
  })
})
