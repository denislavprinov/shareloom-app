import { describe, expect, it } from 'vitest'
import { render } from '@testing-library/react'
import { Icon, ICON_NAMES } from './Icon'

describe('Icon', () => {
  it.each(ICON_NAMES)('%s renders a decorative svg', (name) => {
    const { container } = render(<Icon name={name} size={16} />)
    const svg = container.querySelector('svg.icon')!
    expect(svg).toHaveAttribute('aria-hidden', 'true')
    expect(svg).toHaveAttribute('width', '16')
  })
})
