// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CustomProviderModelFields } from './custom-provider-model-fields'
import { EMPTY_FORM, type DraftForm } from './custom-provider-utils'

const form: DraftForm = {
  ...EMPTY_FORM,
  id: 'proxy',
  baseUrl: 'https://proxy.example.com/v1',
  api: 'anthropic-messages',
  models: [{ id: 'm1', name: 'First model', reasoning: false }],
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find((button) => button.textContent?.trim() === text)
}

describe('CustomProviderModelFields', () => {
  let root: Root
  let container: HTMLDivElement
  const onModelChange = vi.fn()
  const onModelsChange = vi.fn()

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    onModelChange.mockReset()
    onModelsChange.mockReset()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it('edits manual model IDs, display names, and Reasoning', async () => {
    await act(async () => {
      root.render(
        createElement(CustomProviderModelFields, {
          form,
          busy: false,
          discoverable: false,
          onModelChange,
          onModelsChange,
        }),
      )
    })

    const idInput = container.querySelector('input[aria-label="Model 1 ID"]') as HTMLInputElement
    const nameInput = container.querySelector('input[aria-label="Model 1 display name"]') as HTMLInputElement
    expect(idInput.value).toBe('m1')
    expect(nameInput.value).toBe('First model')

    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    await act(async () => {
      setter?.call(idInput, 'm2')
      idInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(onModelChange).toHaveBeenCalledWith(0, { id: 'm2' })

    const reasoning = container.querySelector('input[type="checkbox"]') as HTMLInputElement
    expect(reasoning.checked).toBe(false)
    await act(async () => reasoning.click())
    expect(onModelChange).toHaveBeenCalledWith(0, { reasoning: true })
  })

  it('adds and removes models without leaving the structured form', async () => {
    await act(async () => {
      root.render(
        createElement(CustomProviderModelFields, {
          form,
          busy: false,
          discoverable: false,
          onModelChange,
          onModelsChange,
        }),
      )
    })

    await act(async () => buttonByText(container, 'Add model')?.click())
    expect(onModelsChange).toHaveBeenCalledWith([...form.models, { id: '', reasoning: true }])

    await act(async () => buttonByText(container, 'Remove model')?.click())
    expect(onModelsChange).toHaveBeenCalledWith([])
  })
})
