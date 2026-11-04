import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { StatusView } from '../views/common/status'
import { CopyButton } from '../views/common/CopyButton'
import { Hint } from '../views/common/Hint'
import { StatusPill } from '../views/common/StatusPill'
import { artFor, artUrl, threadOf, type ArtName } from './art'
import { Card } from './Card'
import { DotNumeral } from './DotNumeral'
import { DotProgress } from './DotProgress'
import { Go } from './Go'
import { Icon, ICON_NAMES } from './Icon'
import { Logo } from './Logo'
import { MChip } from './MChip'
import { Page } from './Page'
import { Pill, type PillKind } from './Pill'
import { Seats } from './Seats'
import { Segmented } from './Segmented'
import { Tile } from './Tile'
import { Who } from './Who'

const status = (over: Partial<StatusView>): StatusView => ({ kind: 'serving', label: 'Serving', sub: '', progress: null, ...over })

describe('Page', () => {
  it('Page renders one h1 with a real space between title lines', () => {
    render(<Page art="t5" title="Berlin Indie" titleSecond="Hackers"><p>Body</p></Page>)
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1)
    const h1 = screen.getByRole('heading', { name: 'Berlin Indie Hackers' })
    expect(h1.textContent).toBe('Berlin Indie Hackers')
    expect(h1).toHaveClass('display')
    expect(h1.querySelector('br')).not.toBeNull()
    expect(h1.querySelector('.dim')).toHaveTextContent('Hackers')
  })

  it("Page's h1 has tabIndex -1", () => {
    render(<Page art="all" title="Discover"><p>Body</p></Page>)
    expect(screen.getByRole('heading', { level: 1 })).toHaveAttribute('tabindex', '-1')
  })

  it('a medium title stays on one line, as the canvas draws it', () => {
    render(<Page art="t5" title="Berlin Indie" titleSecond="Hackers" titleSize="m"><p>Body</p></Page>)
    const h1 = screen.getByRole('heading', { name: 'Berlin Indie Hackers' })
    expect(h1).toHaveClass('display', 'display--m')
    expect(h1.querySelector('br')).toBeNull()
    expect(h1.textContent).toBe('Berlin Indie Hackers')
  })

  it('a title with no second line has no dim span', () => {
    render(<Page art="all" title="Discover"><p>Body</p></Page>)
    const h1 = screen.getByRole('heading', { name: 'Discover' })
    expect(h1.querySelector('.dim')).toBeNull()
    expect(h1.textContent).toBe('Discover')
  })

  it('places art, scrim, body and foot in the hero, then the sheet with the children', () => {
    const { container } = render(
      <Page art="signin" eyebrow="10 looms" title="Discover" side={<button type="button">Side</button>} foot={<span>Foot</span>}>
        <p>Body</p>
      </Page>,
    )
    const hero = container.querySelector('.hero')!
    expect([...hero.children].map((el) => el.className)).toEqual(['hero__art', 'hero__scrim', 'hero__body', 'hero__foot'])
    expect(hero.querySelector('img.hero__art')).toHaveAttribute('src', artUrl('signin'))
    expect(hero.querySelector('img.hero__art')).toHaveAttribute('alt', '')
    expect(hero.querySelector('.hero__main .eyebrow')).toHaveTextContent('10 looms')
    expect(hero.querySelector('.hero__side')).toHaveTextContent('Side')
    expect(hero.querySelector('.hero__foot')).toHaveTextContent('Foot')
    expect(hero.nextElementSibling).toHaveClass('sheet')
    expect(hero.nextElementSibling).toHaveTextContent('Body')
  })

  it('leaves out what it is not given', () => {
    const { container } = render(<Page art="all" title="Discover"><p>Body</p></Page>)
    for (const cls of ['.eyebrow', '.hero__side', '.hero__foot']) expect(container.querySelector(cls)).toBeNull()
  })

  it.each([
    [undefined, 'hero', 'sheet'],
    ['default', 'hero', 'sheet'],
    ['deep', 'hero hero--deep', 'sheet sheet--deep'],
    ['flush', 'hero hero--flush', 'sheet sheet--flat'],
  ] as const)('depth %s pairs the hero with the sheet', (depth, hero, sheet) => {
    const { container } = render(<Page art="all" depth={depth} title="Discover"><p>Body</p></Page>)
    expect(container.querySelector('.hero')!.className).toBe(hero)
    expect(container.querySelector('.sheet')!.className).toBe(sheet)
  })

  it("puts the model's thread on the hero and the sheet, thread 0 too", () => {
    const { container } = render(<Page art="t0" modelId="qwen3-8b-q4km" title="Loom"><p>Body</p></Page>)
    expect(container.querySelector('.hero')).toHaveClass('t0')
    expect(container.querySelector('.sheet')).toHaveClass('t0')
  })

  it('an unknown model adds no thread', () => {
    const { container } = render(<Page art="all" modelId="not-in-the-catalogue" title="Loom"><p>Body</p></Page>)
    expect(container.querySelector('.hero')!.className).toBe('hero')
    expect(container.querySelector('.sheet')!.className).toBe('sheet')
  })
})

describe('StatusPill', () => {
  it('StatusPill maps unknown to pill--waiting and shows progress dots', () => {
    const { container, rerender } = render(<StatusPill status={status({ kind: 'unknown', label: 'Unknown' })} />)
    expect(screen.getByText('Unknown')).toHaveClass('pill', 'pill--waiting')
    expect(container.querySelector('.dprog')).toBeNull()

    rerender(<StatusPill status={status({ kind: 'downloading', label: 'Downloading 50%', sub: '2.5 of 5 GB', progress: 50 })} />)
    expect(screen.getByText('Downloading 50%')).toHaveClass('pill', 'pill--downloading')
    expect(container.querySelector('.sblock .dprog--light')).not.toBeNull()
    expect(container.querySelectorAll('.dprog i')).toHaveLength(18)
    expect(container.querySelectorAll('.dprog i.on')).toHaveLength(9)
  })

  it('shows progress dots at 0%, and none without progress', () => {
    const { container, rerender } = render(<StatusPill status={status({ kind: 'downloading', label: 'Downloading 0%', progress: 0 })} />)
    expect(container.querySelectorAll('.dprog i')).toHaveLength(18)
    expect(container.querySelectorAll('.dprog i.on')).toHaveLength(0)
    rerender(<StatusPill status={status({})} />)
    expect(container.querySelector('.dprog')).toBeNull()
  })

  it('keeps every other kind as its own pill', () => {
    for (const kind of ['serving', 'downloading', 'loading', 'paused', 'waiting', 'offline', 'error'] as const) {
      const { unmount } = render(<StatusPill status={status({ kind, label: kind })} />)
      expect(screen.getByText(kind)).toHaveClass(`pill--${kind}`)
      unmount()
    }
  })

  it('shows the sub as a hint unless withSub is false', () => {
    const on = status({ sub: 'layers 0–15 of 64 · head' })
    const { container, rerender } = render(<StatusPill status={on} />)
    expect(container.querySelector('.sblock .hint')).toHaveTextContent('layers 0–15 of 64 · head')
    rerender(<StatusPill status={on} withSub={false} />)
    expect(container.querySelector('.hint')).toBeNull()
    rerender(<StatusPill status={status({ sub: '' })} />)
    expect(container.querySelector('.hint')).toBeNull()
  })
})

describe('Seats', () => {
  it('Seats says 8 of 10 seats taken', () => {
    const { container } = render(<Seats count={8} cap={10} />)
    const seats = screen.getByRole('img', { name: '8 of 10 seats taken' })
    expect(seats).toHaveClass('seats')
    expect(seats).not.toHaveClass('seats--dark')
    expect(container.querySelectorAll('.seats i')).toHaveLength(10)
    expect(container.querySelectorAll('.seats i.on')).toHaveLength(8)
  })

  it('never lights more dots than seats, and dark adds seats--dark', () => {
    const { container } = render(<Seats count={12} cap={10} dark />)
    expect(screen.getByRole('img', { name: '12 of 10 seats taken' })).toHaveClass('seats', 'seats--dark')
    expect(container.querySelectorAll('.seats i')).toHaveLength(10)
    expect(container.querySelectorAll('.seats i.on')).toHaveLength(10)
  })
})

describe('DotNumeral', () => {
  it('DotNumeral prints 57/38 GB', () => {
    const { container } = render(<DotNumeral value={57} of={38} unit="GB" size="m" />)
    const dn = container.querySelector('.dn')!
    expect(dn.textContent).toBe('57/38 GB')
    expect(dn.querySelector('small')!.textContent).toBe('/38 GB')
    expect(dn).toHaveClass('dn--m')
  })

  it.each([
    [{ value: 12, unit: 'cores' }, '12 cores', ' cores'],
    [{ value: 34.8, unit: 'GB' }, '34.8 GB', ' GB'],
    [{ value: 62, unit: '%' }, '62%', '%'],
    [{ value: 8, of: 10 }, '8/10', '/10'],
    [{ value: 0, of: 0 }, '0/0', '/0'],
    [{ value: '2,418' }, '2,418', null],
    [{ value: 0 }, '0', null],
  ])('%o prints %s', (props, text, small) => {
    const { container } = render(<DotNumeral {...props} />)
    const dn = container.querySelector('.dn')!
    expect(dn.textContent).toBe(text)
    expect(dn.querySelector('small')?.textContent ?? null).toBe(small)
    expect(dn.className).toBe('dn')
  })

  it.each(['xl', 'l', 'm', 's'] as const)('size %s adds its class', (size) => {
    const { container } = render(<DotNumeral value={1} size={size} />)
    expect(container.querySelector('.dn')).toHaveClass(`dn--${size}`)
  })
})

describe('DotProgress', () => {
  // Every count the canvas draws: Discover's 34 dots, My looms' 18, Foundations' 28.
  it.each([
    [14, 22.2, 34, 21],
    [18, 22.2, 34, 28],
    [11.5, 13.6, 34, 29],
    [3.1, 5, 18, 11],
    [59, 100, 28, 17],
  ])('%d of %d on %d dots lights %d', (value, max, dots, on) => {
    const { container } = render(<DotProgress value={value} max={max} dots={dots} />)
    expect(container.querySelectorAll('.dprog i')).toHaveLength(dots)
    expect(container.querySelectorAll('.dprog i.on')).toHaveLength(on)
  })

  it.each([
    ['over the max', 36, 22.2, 34],
    ['below zero', -1, 10, 0],
    ['a max of zero', 3, 0, 0],
  ])('stays on the ruler with %s', (_name, value, max, on) => {
    const { container } = render(<DotProgress value={value} max={max} dots={34} />)
    expect(container.querySelectorAll('.dprog i')).toHaveLength(34)
    expect(container.querySelectorAll('.dprog i.on')).toHaveLength(on)
  })

  it('is hidden from screen readers, and light adds dprog--light', () => {
    const { container, rerender } = render(<DotProgress value={1} max={2} dots={4} />)
    expect(container.querySelector('.dprog')).toHaveAttribute('aria-hidden', 'true')
    expect(container.querySelector('.dprog')).not.toHaveClass('dprog--light')
    rerender(<DotProgress value={1} max={2} dots={4} light />)
    expect(container.querySelector('.dprog')).toHaveClass('dprog--light')
  })
})

describe('art', () => {
  it('threadOf follows catalogue order: qwen3-8b-q4km → 0, qwen3-32b-q8 → 5, unknown → null', () => {
    expect(threadOf('qwen3-8b-q4km')).toBe(0)
    expect(threadOf('qwen3-32b-q8')).toBe(5)
    expect(threadOf('not-in-the-catalogue')).toBeNull()
  })

  it('artFor unknown model is all', () => {
    expect(artFor('not-in-the-catalogue')).toBe('all')
  })

  it('artFor a catalogue model is its thread, thread 0 too', () => {
    expect(artFor('qwen3-8b-q4km')).toBe('t0')
    expect(artFor('qwen3-32b-q8')).toBe('t5')
  })

  it('artUrl has a file for every name', () => {
    const names: ArtName[] = ['t0', 't1', 't2', 't3', 't4', 't5', 'all', 'signin', 'deck']
    for (const name of names) expect(artUrl(name)).toMatch(new RegExp(`${name}.*\\.jpg$`))
  })
})

describe('Pill', () => {
  it('Pill maps kind to pill--kind', () => {
    const kinds: PillKind[] = ['serving', 'ok', 'downloading', 'loading', 'waiting', 'paused', 'sent', 'offline', 'full', 'error', 'below', 'member']
    for (const kind of kinds) {
      const { unmount } = render(<Pill kind={kind}>{kind}</Pill>)
      expect(screen.getByText(kind).className).toBe(`pill pill--${kind}`)
      unmount()
    }
  })
})

describe('Card', () => {
  it('has no head when nothing goes in it', () => {
    const { container } = render(<Card><p>Body</p></Card>)
    expect(container.querySelector('.card')!.className).toBe('card')
    expect(container.querySelector('.chead')).toBeNull()
    expect(container.querySelector('.card')).toHaveTextContent('Body')
  })

  it('puts the title, q, hint and actions in the head', () => {
    const { container } = render(
      <Card title="Members" q="Who is in this loom." hint="11 of 12" actions={<button type="button">Add</button>}>
        <p>Body</p>
      </Card>,
    )
    const head = container.querySelector('.chead')!
    expect(screen.getByRole('heading', { level: 2, name: 'Members' })).toHaveClass('h')
    expect(head.querySelector('.chead__t')).toContainElement(screen.getByRole('button', { name: 'About Members' }))
    expect(head.querySelector('.hint')).toHaveTextContent('11 of 12')
    expect(head).toContainElement(screen.getByRole('button', { name: 'Add' }))
  })

  it('a head with only actions has no heading', () => {
    const { container } = render(<Card actions={<button type="button">Add</button>}><p>Body</p></Card>)
    expect(container.querySelector('.chead')).toContainElement(screen.getByRole('button', { name: 'Add' }))
    expect(screen.queryByRole('heading')).toBeNull()
  })

  it('adds night, the thread (0 too) and a class', () => {
    const { container } = render(<Card night thread={0} className="reqc"><p>Body</p></Card>)
    expect(container.querySelector('.card')!.className).toBe('card card--night t0 reqc')
  })
})

describe('Tile', () => {
  it('reads its two-line label with a space, and holds the numeral in the foot', () => {
    const { container } = render(<Tile label="Requests" sub="today"><span className="dn">2,418</span></Tile>)
    const h3 = screen.getByRole('heading', { level: 3, name: 'Requests today' })
    expect(h3).toHaveClass('two')
    expect(h3.textContent).toBe('Requests today')
    expect(container.querySelector('article.tile .tile__foot .dn')).toHaveTextContent('2,418')
    expect(container.querySelector('.itile')).toBeNull()
  })

  it('a label with no sub has one line', () => {
    render(<Tile label="Requests"><span>1</span></Tile>)
    expect(screen.getByRole('heading', { level: 3 }).textContent).toBe('Requests')
  })

  it('draws the icon bold at 24 on its tone, peach by default', () => {
    const { container, rerender } = render(<Tile label="Requests" icon="bars"><span>1</span></Tile>)
    expect(container.querySelector('.itile')).toHaveClass('itile--peach')
    expect(container.querySelector('.itile')).toHaveAttribute('aria-hidden', 'true')
    expect(container.querySelector('.tile__foot .itile svg')).toHaveClass('ic--bold')
    expect(container.querySelector('.itile svg')).toHaveAttribute('width', '24')
    rerender(<Tile label="Requests" icon="bars" tone="lilac"><span>1</span></Tile>)
    expect(container.querySelector('.itile')).toHaveClass('itile--lilac')
  })

  it('puts q beside the label', () => {
    const { container } = render(<Tile label="GPU" sub="Apple M3 Pro" q="What the GPU can use."><span>1</span></Tile>)
    const row = container.querySelector('.tile > .row')!
    expect(row).toContainElement(screen.getByRole('heading', { level: 3 }))
    expect(row).toContainElement(screen.getByRole('button', { name: 'About GPU' }))
  })
})

describe('MChip', () => {
  const model = { id: 'qwen3.8-27b-q4km', name: 'Qwen3.8 27B' }

  it('takes the thread of its model and shows its name', () => {
    const { container } = render(<MChip model={model} />)
    const chip = container.querySelector('.mchip')!
    expect(chip.className).toBe('mchip t3')
    expect(chip.querySelector('i')).not.toBeNull()
    expect(chip).toHaveTextContent('Qwen3.8 27B')
  })

  it('thread 0 counts, dark adds mchip--dark, an unknown model has no thread', () => {
    const { container, rerender } = render(<MChip model={{ id: 'qwen3-8b-q4km', name: 'Qwen3 8B' }} dark />)
    expect(container.querySelector('.mchip')!.className).toBe('mchip mchip--dark t0')
    rerender(<MChip model={{ id: 'not-in-the-catalogue', name: 'Old' }} />)
    expect(container.querySelector('.mchip')!.className).toBe('mchip')
  })
})

describe('Go', () => {
  it('is a link when it has an href', () => {
    render(<Go href="#discover">Looms this machine can join</Go>)
    const link = screen.getByRole('link', { name: 'Looms this machine can join' })
    expect(link).toHaveAttribute('href', '#discover')
    expect(link.className).toBe('go')
    const icon = link.querySelector('svg')!
    expect(icon).toHaveClass('ic', 'ic--bold')
    expect(icon).toHaveAttribute('width', '22')
  })

  it('is a button otherwise, and big draws the big chevron', async () => {
    const onClick = vi.fn()
    render(<Go big onClick={onClick}>Request to join</Go>)
    const button = screen.getByRole('button', { name: 'Request to join' })
    expect(button).toHaveAttribute('type', 'button')
    expect(button).toHaveClass('go', 'go--big')
    expect(button.querySelector('svg')).toHaveAttribute('width', '34')
    await userEvent.click(button)
    expect(onClick).toHaveBeenCalledOnce()
  })
})

describe('Who', () => {
  it('shows you on the ink avatar, with the You and Owner tags and the sub', () => {
    const { container } = render(<Who name="Mira Lindqvist" you owner sub="Berlin" />)
    const avatar = container.querySelector('.who .av')!
    expect(avatar).toHaveClass('av--0')
    expect(avatar).toHaveTextContent('ML')
    expect(avatar).toHaveAttribute('aria-hidden', 'true')
    expect(container.querySelector('.who__n')!.textContent).toBe('Mira Lindqvist You Owner')
    expect(container.querySelector('.who__n .you')).toHaveTextContent('You')
    expect(container.querySelector('.who__n .tag.tag--owner')).toHaveTextContent('Owner')
    expect(container.querySelector('.who__t .who__s')).toHaveTextContent('Berlin')
  })

  it('anyone else gets a steady tint and no tags', () => {
    const toneOf = (name: string) => {
      const { container, unmount } = render(<Who name={name} />)
      const av = container.querySelector('.av')!.className
      unmount()
      return av
    }
    const names = ['Jonas Weber', 'Lea Hoffmann', 'Priya Nair', 'Tomás Ruiz', 'Nadia Haddad', 'Felix Braun', 'Sofia Lang']
    for (const name of names) {
      expect(toneOf(name)).toMatch(/^av av--[1-6]$/)
      expect(toneOf(name)).toBe(toneOf(name))
    }
    expect(new Set(names.map(toneOf)).size).toBeGreaterThan(1)

    const { container } = render(<Who name="Jonas Weber" />)
    expect(container.querySelector('.who__n')!.textContent).toBe('Jonas Weber')
    for (const cls of ['.you', '.tag', '.who__s']) expect(container.querySelector(cls)).toBeNull()
  })
})

describe('what changed in the old components', () => {
  it('Logo draws the 16-dot mark beside the wordmark', () => {
    const { container } = render(<Logo />)
    const mark = container.querySelector('svg.mark')!
    expect(mark).toHaveAttribute('width', '22')
    expect(mark).toHaveAttribute('height', '22')
    expect(mark).toHaveAttribute('viewBox', '0 0 25 25')
    expect(mark).toHaveAttribute('fill', 'currentColor')
    expect(mark).toHaveAttribute('aria-hidden', 'true')
    const circles = [...mark.querySelectorAll('circle')].map((c) => `${c.getAttribute('cx')},${c.getAttribute('cy')},${c.getAttribute('r')}`)
    expect(circles).toEqual(
      ['7.5,2.5', '17.5,2.5', '2.5,7.5', '7.5,7.5', '12.5,7.5', '17.5,7.5', '22.5,7.5', '7.5,12.5', '17.5,12.5', '2.5,17.5', '7.5,17.5', '12.5,17.5', '17.5,17.5', '22.5,17.5', '7.5,22.5', '17.5,22.5'].map((at) => `${at},2.1`),
    )
    expect(screen.getByText('Shareloom')).toBeInTheDocument()
    expect(container.querySelector('.logo')).not.toBeNull()
  })

  it('Icon carries both class names, and bold adds ic--bold', () => {
    const { container, rerender } = render(<Icon name="check" />)
    expect(container.querySelector('svg')!.getAttribute('class')).toBe('icon ic')
    rerender(<Icon name="check" bold />)
    expect(container.querySelector('svg')!.getAttribute('class')).toBe('icon ic ic--bold')
  })

  it("Icon has the digest's icons", () => {
    expect(ICON_NAMES).toEqual(expect.arrayContaining(['chevron', 'bars', 'box', 'cpu', 'gpu', 'ram', 'disk', 'inbox']))
  })

  it('Segmented marks the pressed button is-on beside aria-pressed, and moves it', () => {
    const options = [{ value: 'lan', label: 'Local' }, { value: 'internet', label: 'Internet' }]
    const { rerender } = render(<Segmented label="Network" value="lan" options={options} onChange={() => {}} className="seg--dark" />)
    expect(screen.getByRole('group', { name: 'Network' })).toHaveClass('seg', 'seg--dark')
    expect(screen.getByRole('button', { name: 'Local' })).toHaveClass('is-on')
    expect(screen.getByRole('button', { name: 'Internet' })).not.toHaveClass('is-on')
    rerender(<Segmented label="Network" value="internet" options={options} onChange={() => {}} className="seg--dark" />)
    expect(screen.getByRole('button', { name: 'Local' })).not.toHaveClass('is-on')
    expect(screen.getByRole('button', { name: 'Internet' })).toHaveClass('is-on')
  })

  it("Segmented's thumb stays out of the flow, because nothing under .app styles it", () => {
    const { container } = render(<Segmented label="Network" value="lan" options={[{ value: 'lan', label: 'Local' }]} onChange={() => {}} />)
    expect(container.querySelector('.seg__thumb')).toHaveStyle({ position: 'absolute' })
  })

  it('Hint keeps tip__btn for HintLayer and adds the q class', () => {
    render(<Hint about="the split">Each machine holds a range of layers.</Hint>)
    expect(screen.getByRole('button', { name: 'About the split' })).toHaveClass('tip__btn', 'q')
  })

  it.each(['sm', 'xs'] as const)('CopyButton %s keeps its size class and adds btn--s', (size) => {
    render(<CopyButton text="LM-7K3Q-92XD" what="loom ID" size={size} />)
    expect(screen.getByRole('button', { name: 'Copy loom ID' })).toHaveClass('btn', 'btn--glass', `btn--${size}`, 'btn--s')
  })
})
