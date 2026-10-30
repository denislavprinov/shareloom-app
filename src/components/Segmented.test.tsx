import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Segmented } from './Segmented'

describe('Segmented', () => {
  it('presses the selected option and reports clicks', async () => {
    const onChange = vi.fn()
    render(
      <Segmented
        label="Network"
        value="lan"
        options={[
          { value: 'lan', label: 'Local' },
          { value: 'internet', label: 'Internet' },
        ]}
        onChange={onChange}
      />,
    )
    expect(screen.getByRole('group', { name: 'Network' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Local' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Internet' })).toHaveAttribute('aria-pressed', 'false')
    await userEvent.click(screen.getByRole('button', { name: 'Internet' }))
    expect(onChange).toHaveBeenCalledWith('internet')
  })
})
