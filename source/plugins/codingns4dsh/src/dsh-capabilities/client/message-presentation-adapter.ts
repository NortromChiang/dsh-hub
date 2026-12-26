import type { ReactNode } from 'react'
import { followPresentationEntry, type PresentationSlots as ObservablePresentationSlots } from './slot-presentation-mirror.js'

type MessageNodeInject = (sessionId: string) => Record<string, unknown>
export interface MessagePresentation {
  mount(register: () => () => void): () => void
  mountAssistant(register: (inject?: MessageNodeInject) => () => void): () => void
  userContent(owner: any, content: Record<string, unknown>, facts: Record<string, unknown>): ReactNode
  images(owner: any, props: Record<string, unknown>): ReactNode
}

interface PresentationSlots {
  inject?(key: string, register: () => () => void): () => void
  register?: unknown
  registerFactory?: unknown
}

function slotsOf(context: unknown): PresentationSlots | undefined {
  return (context as { slots?: PresentationSlots })?.slots
}

export function supportsFactoryMessagePresentation(context: unknown): boolean {
  const slots = slotsOf(context)
  return typeof slots?.inject === 'function' && typeof slots.register === 'function'
    && typeof slots.registerFactory === 'function'
}

/** Native factories preserve the host's text transforms, reference actions and image authorization. */
export function createFactoryMessagePresentation(context: unknown): MessagePresentation {
  const slots = slotsOf(context)!
  return {
    // These public child declarations share the native factories' lifetime.
    // SlotRegistry exposes no factory subscription; the image outlet itself
    // reacts to image-factory registration, so it need not delay text rendering.
    mount: register => slots.inject!('conversation.user.text.node', () =>
      slots.inject!('conversation.chat.user.images', register)),
    // Preserve the native policy source; the overriding entry otherwise loses
    // usePresentation and cannot follow the folded-replies preference.
    mountAssistant: register => {
      const registry = slots as ObservablePresentationSlots
      if (typeof registry.entries !== 'function' || typeof registry.subscribe !== 'function') return register()
      return followPresentationEntry(registry, 'conversation.chat.node',
        entry => entry.options.key === 'assistant-step' && (entry.options.priority ?? 0) >= 0,
        entry => register(entry.inject as MessageNodeInject | undefined))
    },
    userContent: (owner, content, facts) => owner.renderFactorySlot('conversation.chat.user.content', {
      content, facts, loadImage: owner.loadImage, interactive: true,
    }),
    images: (owner, props) => owner.renderFactorySlot('conversation.images.content', { ...props, loadImage: owner.loadImage }),
  }
}
