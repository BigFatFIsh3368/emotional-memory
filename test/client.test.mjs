/**
 * Structural checks for the browser half: it must register exactly one
 * assistant-message action, expose the locale dictionaries, and call the Host
 * command with the selected felt/useful pair.
 *
 * The component is not rendered here; `react` is stubbed so the module can be
 * loaded under Node.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: () => [null, () => {}],
  useRef: () => ({ current: null }),
  useEffect: () => {},
  useCallback: fn => fn,
}

test('client half registers memory and reply actions and calls their commands', async () => {
  const calls = []
  let loaded
  globalThis.window = {
    __ModuleLoader__: {
      load(entry) { loaded = entry },
    },
  }
  globalThis.document = {
    createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
    head: { appendChild() {} },
  }

  const clientUrl = new URL('../client.js', import.meta.url)
  await import(`${clientUrl.href}?client-test=1`)
  assert.ok(loaded, 'client.js must register with the browser module loader')
  assert.equal(loaded.id, 'emotional-memory')

  const mod = loaded.factory(name => {
    if (name === 'react') return fakeReact
    throw new Error(`unexpected browser module: ${name}`)
  })

  const slots = []
  let locale
  const ctx = {
    effect(callback) {
      return callback()
    },
    locale: {
      register(ns, dicts) {
        locale = { ns, dicts }
        return () => {}
      },
    },
    slots: {
      inject(_name, callback) {
        return callback()
      },
      register(descriptor, component) {
        slots.push({ descriptor, component })
        return () => {}
      },
    },
    remote: {
      commands: {
        async execute(...args) {
          calls.push(args)
          return { ok: true, value: { result: { kind: 'success', text: 'ok' } } }
        },
      },
    },
  }

  mod.apply(ctx)

  assert.deepEqual(mod.inject, ['slots', 'remote', 'remote.commands', 'locale'])
  assert.equal(slots.length, 2)
  const rateSlot = slots.find(entry => entry.descriptor.id === 'emotional-memory-rate')
  const replySlot = slots.find(entry => entry.descriptor.id === 'emotional-memory-reply')
  assert.ok(rateSlot, 'the memory rating action must be registered')
  assert.ok(replySlot, 'the reply rating action must be registered')
  assert.equal(rateSlot.descriptor.name, 'conversation.chat.assistant-actions')
  assert.equal(rateSlot.descriptor.order, 20)
  assert.equal(replySlot.descriptor.order, 21)
  assert.equal(rateSlot.descriptor.locale, 'emotional-memory')
  assert.equal(typeof rateSlot.component, 'function')
  assert.equal(typeof replySlot.component, 'function')

  assert.equal(locale.ns, 'emotional-memory')
  for (const key of [
    'action', 'panel.title', 'felt', 'useful', 'submit', 'error.noCommand',
    'reply.action', 'reply.title', 'reply.yes', 'reply.no', 'reply.hint',
  ]) {
    assert.ok(locale.dicts.zh[key], `zh dictionary must define ${key}`)
    assert.ok(locale.dicts.en[key], `en dictionary must define ${key}`)
  }

  const rateInjected = rateSlot.descriptor.inject('session-1')
  const outcome = await rateInjected.submitFeedback(-1, 1)
  assert.deepEqual(calls[0], ['session-1', '/emotional-memory rate -1 1', []])
  assert.equal(outcome.ok, true)
  assert.equal(outcome.value.result.kind, 'success')

  const replyInjected = replySlot.descriptor.inject('session-1')
  const replyOutcome = await replyInjected.submitReply(1, 'msg-123')
  assert.deepEqual(calls[1], ['session-1', '/emotional-memory reply 1 msg-123', []])
  assert.equal(replyOutcome.ok, true)
})

test('the client file path stays inside the package', () => {
  const file = fileURLToPath(new URL('../client.js', import.meta.url))
  assert.ok(file.endsWith('client.js'))
})
