/**
 * emotional-memory client half (browser artifact).
 *
 * Adds one "memory rating" action to the finalized assistant message's action
 * strip, beside the built-in Like/Dislike pair. The panel collects the two
 * feedback dimensions from the specification (felt / useful) and invokes the
 * Host command `/emotional-memory rate <felt> <useful>`, which writes the
 * feedback for the session's most recent recall round through the same code
 * path as the `rate_memory` tool.
 *
 * Plain browser module (no JSX/build step): `window.__ModuleLoader__` supplies
 * React, the slot registry, locale, and the `commands` Remote.
 */
window.__ModuleLoader__.load({
  id: 'emotional-memory',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const NS = 'emotional-memory'
    const SLOT = 'conversation.chat.assistant-actions'
    const ACTION_ID = 'emotional-memory-rate'

    const ZH = {
      action: '记忆评价',
      'panel.title': '评价本轮召回',
      felt: '感受 felt',
      'felt.negative': '不舒服',
      'felt.neutral': '一般',
      'felt.positive': '舒服',
      useful: '有用 useful',
      'useful.negative': '没帮助',
      'useful.neutral': '一般',
      'useful.positive': '有帮助',
      submit: '提交评价',
      cancel: '取消',
      pending: '提交中…',
      'panel.hint': '先在本会话 /emotional-memory on，并让大肥鱼记住一件事（比如你的称呼）；它召回后才能评价。',
      'error.generic': '提交失败',
      'error.noCommand': 'Host 未注册评价命令（插件可能未启用或需要重载）。',
      'reply.action': '回复评价',
      'reply.title': '这条回复有帮助吗？',
      'reply.yes': '有帮助',
      'reply.no': '没帮助',
      'reply.cancel': '取消',
      'reply.hint': '只记录本会话的人类反馈，用于调整之后的语气；不影响记忆重要性。',
      'reply.pending': '提交中…',
      'reply.thanks': '已记录',
      'reply.failed': '提交失败',
    }

    const EN = {
      action: 'Rate memory',
      'panel.title': 'Rate this recall',
      felt: 'Felt',
      'felt.negative': 'Unpleasant',
      'felt.neutral': 'Neutral',
      'felt.positive': 'Pleasant',
      useful: 'Useful',
      'useful.negative': 'Unhelpful',
      'useful.neutral': 'Neutral',
      'useful.positive': 'Useful',
      submit: 'Submit',
      cancel: 'Cancel',
      pending: 'Submitting…',
      'panel.hint': 'Enable /emotional-memory and let 大肥鱼 remember one thing (for example your name); rating needs a recall round.',
      'error.generic': 'Submit failed',
      'error.noCommand': 'The rating command is not registered on the Host (the plugin may need a reload).',
      'reply.action': 'Rate reply',
      'reply.title': 'Was this reply helpful?',
      'reply.yes': 'Helpful',
      'reply.no': 'Not helpful',
      'reply.cancel': 'Cancel',
      'reply.hint': 'Records human feedback for this session to adjust later tone; it does not change memory importance.',
      'reply.pending': 'Submitting…',
      'reply.thanks': 'Recorded',
      'reply.failed': 'Submit failed',
    }

    const STYLES = `
      .em-rate-action {
        display: inline-flex; align-items: center; justify-content: center;
        width: 28px; height: 28px; padding: 0; border: 0; border-radius: 6px;
        background: transparent; color: var(--dsw-alias-label-secondary);
        cursor: pointer;
      }
      .em-rate-action:hover, .em-rate-action[aria-expanded="true"] {
        background: var(--dsw-alias-bg-layer-2);
        color: var(--dsw-alias-brand-primary);
      }
      .em-rate-panel {
        position: fixed; z-index: 1000; box-sizing: border-box;
        padding: 12px; border: 1px solid var(--dsw-alias-border-l1);
        border-radius: 10px; background: var(--dsw-alias-bg-overlay);
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.16);
        color: var(--dsw-alias-label-primary);
        font-size: 13px; line-height: 1.4;
      }
      .em-rate-title { font-weight: 600; margin-bottom: 10px; }
      .em-rate-row { margin-bottom: 10px; }
      .em-rate-label {
        margin-bottom: 5px; font-size: 12px;
        color: var(--dsw-alias-label-secondary);
      }
      .em-rate-seg { display: flex; gap: 6px; }
      .em-rate-seg button {
        flex: 1; min-width: 0; padding: 6px 2px; border-radius: 6px;
        border: 1px solid var(--dsw-alias-border-l1); background: transparent;
        color: var(--dsw-alias-label-secondary); font-size: 12px; cursor: pointer;
      }
      .em-rate-seg button:hover { border-color: var(--dsw-alias-border-l2); }
      .em-rate-seg button[data-selected="true"] {
        border-color: var(--dsw-alias-brand-primary);
        color: var(--dsw-alias-brand-primary);
        background: var(--dsw-alias-bg-layer-2);
        font-weight: 600;
      }
      .em-rate-seg button:disabled { opacity: 0.6; cursor: default; }
      .em-rate-hint {
        margin-top: 8px; font-size: 11px; color: var(--dsw-alias-label-secondary);
      }
      .em-rate-status {
        margin-top: 8px; font-size: 12px; white-space: pre-wrap;
        color: var(--dsw-alias-state-success-primary);
        max-height: 76px; overflow: auto;
      }
      .em-rate-status[data-error="true"] { color: var(--dsw-alias-state-error-primary); }
      .em-rate-footer {
        display: flex; justify-content: flex-end; gap: 8px; margin-top: 10px;
      }
      .em-rate-footer button {
        padding: 6px 12px; border-radius: 6px; font-size: 12px; cursor: pointer;
        border: 1px solid var(--dsw-alias-border-l1);
        background: transparent; color: var(--dsw-alias-label-primary);
      }
      .em-rate-footer button.em-rate-submit {
        border-color: var(--dsw-alias-brand-primary);
        background: var(--dsw-alias-brand-primary);
        color: #fff;
      }
      .em-rate-footer button:disabled { opacity: 0.5; cursor: default; }
      .em-reply-choices { display: flex; gap: 8px; margin-top: 10px; }
      .em-reply-choices button {
        flex: 1; padding: 8px 6px; border-radius: 6px; font-size: 12px; cursor: pointer;
        border: 1px solid var(--dsw-alias-border-l1); background: transparent;
        color: var(--dsw-alias-label-primary);
      }
      .em-reply-choices button:hover { border-color: var(--dsw-alias-border-l2); }
      .em-reply-choices button[data-selected="true"] {
        border-color: var(--dsw-alias-brand-primary);
        color: var(--dsw-alias-brand-primary);
        background: var(--dsw-alias-bg-layer-2);
        font-weight: 600;
      }
      .em-reply-choices button:disabled { opacity: 0.6; cursor: default; }
    `

    function MemoryHeart() {
      return h('svg', {
        width: 16,
        height: 16,
        viewBox: '0 0 16 16',
        'aria-hidden': true,
        focusable: 'false',
      },
      h('path', {
        d: 'M8 13.5c-.25 0-.49-.09-.68-.26C4.2 10.95 2.2 9.1 2.2 6.75 2.2 4.9 3.62 3.5 5.35 3.5c.93 0 1.78.42 2.25 1.1.47-.68 1.32-1.1 2.25-1.1 1.73 0 3.15 1.4 3.15 3.25 0 2.35-2 4.2-5.12 6.49-.19.17-.43.26-.68.26Z',
        fill: 'currentColor',
      }))
    }

    function OptionButton({ label, value, selected, disabled, onSelect }) {
      return h('button', {
        type: 'button',
        'data-selected': selected ? 'true' : undefined,
        'aria-pressed': selected,
        disabled,
        onClick: () => onSelect(value),
      }, label)
    }

    function RateAction(props) {
      const t = typeof props.t === 'function' ? props.t : key => key
      const submitFeedback = props.submitFeedback
      const [open, setOpen] = useState(false)
      const [felt, setFelt] = useState(null)
      const [useful, setUseful] = useState(null)
      const [pending, setPending] = useState(false)
      const [status, setStatus] = useState(null)
      const [placement, setPlacement] = useState({ top: 0, left: 0, width: 300 })
      const rootRef = useRef(null)
      const aliveRef = useRef(true)

      useEffect(() => () => { aliveRef.current = false }, [])

      useEffect(() => {
        if (!open) return undefined
        const onPointerDown = event => {
          if (rootRef.current !== null && !rootRef.current.contains(event.target)) setOpen(false)
        }
        const onKeyDown = event => {
          if (event.key === 'Escape') setOpen(false)
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [open])

      const toggle = event => {
        if (open) {
          setOpen(false)
          return
        }
        const rect = event.currentTarget.getBoundingClientRect()
        const width = Math.min(312, Math.max(248, window.innerWidth - 16))
        const estimatedHeight = 268
        const below = rect.bottom + 8
        const top = below + estimatedHeight <= window.innerHeight
          ? below
          : Math.max(8, rect.top - 8 - estimatedHeight)
        const left = Math.min(
          Math.max(8, rect.right - width),
          Math.max(8, window.innerWidth - width - 8),
        )
        setPlacement({ top, left, width })
        setStatus(null)
        setOpen(true)
      }

      const onSubmit = useCallback(async () => {
        if (felt === null || useful === null || pending) return
        setPending(true)
        setStatus(null)
        try {
          if (typeof submitFeedback !== 'function') {
            setStatus({ error: true, text: t('error.noCommand') })
            return
          }
          const outcome = await submitFeedback(felt, useful)
          if (!aliveRef.current) return
          if (outcome === undefined || outcome === null || outcome.ok === false) {
            const message = outcome?.error?.message ?? outcome?.error?.code
            setStatus({ error: true, text: message ?? t('error.generic') })
            return
          }
          if (outcome.value === undefined) {
            setStatus({ error: true, text: t('error.noCommand') })
            return
          }
          const result = outcome.value.result
          if (result?.kind === 'error') {
            setStatus({ error: true, text: result.text ?? t('error.generic') })
            return
          }
          // The command row in the transcript shows the full Host result.
          setOpen(false)
          setFelt(null)
          setUseful(null)
        } catch (error) {
          if (aliveRef.current) {
            setStatus({ error: true, text: error?.message ?? t('error.generic') })
          }
        } finally {
          if (aliveRef.current) setPending(false)
        }
      }, [felt, useful, pending, submitFeedback, t])

      const label = t('action')
      const chooseFelt = value => { setFelt(value); setStatus(null) }
      const chooseUseful = value => { setUseful(value); setStatus(null) }

      return h('span', { ref: rootRef, style: { display: 'inline-flex' } },
        h('button', {
          type: 'button',
          className: 'em-rate-action',
          'aria-label': label,
          'aria-expanded': open,
          title: label,
          onClick: toggle,
        }, h(MemoryHeart)),
        open && h('div', {
          className: 'em-rate-panel',
          role: 'dialog',
          'aria-label': t('panel.title'),
          style: { top: placement.top, left: placement.left, width: placement.width },
        },
        h('div', { className: 'em-rate-title' }, t('panel.title')),
        h('div', { className: 'em-rate-row' },
          h('div', { className: 'em-rate-label' }, t('felt')),
          h('div', { className: 'em-rate-seg' },
            h(OptionButton, { label: t('felt.negative'), value: -1, selected: felt === -1, disabled: pending, onSelect: chooseFelt }),
            h(OptionButton, { label: t('felt.neutral'), value: 0, selected: felt === 0, disabled: pending, onSelect: chooseFelt }),
            h(OptionButton, { label: t('felt.positive'), value: 1, selected: felt === 1, disabled: pending, onSelect: chooseFelt }),
          ),
        ),
        h('div', { className: 'em-rate-row' },
          h('div', { className: 'em-rate-label' }, t('useful')),
          h('div', { className: 'em-rate-seg' },
            h(OptionButton, { label: t('useful.negative'), value: -1, selected: useful === -1, disabled: pending, onSelect: chooseUseful }),
            h(OptionButton, { label: t('useful.neutral'), value: 0, selected: useful === 0, disabled: pending, onSelect: chooseUseful }),
            h(OptionButton, { label: t('useful.positive'), value: 1, selected: useful === 1, disabled: pending, onSelect: chooseUseful }),
          ),
        ),
        h('div', { className: 'em-rate-hint' }, t('panel.hint')),
        status !== null && h('div', {
          className: 'em-rate-status',
          'data-error': status.error ? 'true' : undefined,
          role: 'status',
        }, status.text),
        h('div', { className: 'em-rate-footer' },
          h('button', { type: 'button', disabled: pending, onClick: () => setOpen(false) }, t('cancel')),
          h('button', {
            type: 'button',
            className: 'em-rate-submit',
            disabled: pending || felt === null || useful === null || status?.error === true,
            onClick: onSubmit,
          }, pending ? t('pending') : t('submit')),
        ),
        ),
      )
    }

    function ReplyIcon() {
      return h('svg', {
        width: 16,
        height: 16,
        viewBox: '0 0 16 16',
        'aria-hidden': true,
        focusable: 'false',
      },
      h('path', {
        d: 'M2.8 3.2h10.4v6.9H7.3l-2.6 2.1v-2.1H2.8Z',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.3,
        strokeLinejoin: 'round',
      }),
      h('path', {
        d: 'm5.3 6.6 1.35 1.35 2.8-2.8',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }))
    }

    function ReplyAction(props) {
      const t = typeof props.t === 'function' ? props.t : key => key
      const submitReply = props.submitReply
      const messageId = props.messageId
      const [open, setOpen] = useState(false)
      const [pending, setPending] = useState(false)
      const [status, setStatus] = useState(null)
      const [choice, setChoice] = useState(null)
      const [placement, setPlacement] = useState({ top: 0, left: 0, width: 280 })
      const rootRef = useRef(null)
      const aliveRef = useRef(true)

      useEffect(() => () => { aliveRef.current = false }, [])

      useEffect(() => {
        if (!open) return undefined
        const onPointerDown = event => {
          if (rootRef.current !== null && !rootRef.current.contains(event.target)) setOpen(false)
        }
        const onKeyDown = event => {
          if (event.key === 'Escape') setOpen(false)
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [open])

      const toggle = event => {
        if (open) {
          setOpen(false)
          return
        }
        const rect = event.currentTarget.getBoundingClientRect()
        const width = Math.min(280, Math.max(240, window.innerWidth - 16))
        const estimatedHeight = 190
        const below = rect.bottom + 8
        const top = below + estimatedHeight <= window.innerHeight
          ? below
          : Math.max(8, rect.top - 8 - estimatedHeight)
        const left = Math.min(
          Math.max(8, rect.right - width),
          Math.max(8, window.innerWidth - width - 8),
        )
        setPlacement({ top, left, width })
        setStatus(null)
        setOpen(true)
      }

      const submit = async helpful => {
        if (pending) return
        setPending(true)
        setStatus(null)
        try {
          if (typeof submitReply !== 'function' || typeof messageId !== 'string') {
            setStatus({ error: true, text: t('error.noCommand') })
            return
          }
          const outcome = await submitReply(helpful, messageId)
          if (!aliveRef.current) return
          if (outcome === undefined || outcome === null || outcome.ok === false) {
            const message = outcome?.error?.message ?? outcome?.error?.code
            setStatus({ error: true, text: message ?? t('reply.failed') })
            return
          }
          if (outcome.value === undefined) {
            setStatus({ error: true, text: t('error.noCommand') })
            return
          }
          const result = outcome.value.result
          if (result?.kind === 'error') {
            setStatus({ error: true, text: result.text ?? t('reply.failed') })
            return
          }
          setChoice(helpful)
          setOpen(false)
        } catch (error) {
          if (aliveRef.current) {
            setStatus({ error: true, text: error?.message ?? t('reply.failed') })
          }
        } finally {
          if (aliveRef.current) setPending(false)
        }
      }

      const label = t('reply.action')

      return h('span', { ref: rootRef, style: { display: 'inline-flex' } },
        h('button', {
          type: 'button',
          className: 'em-rate-action',
          'aria-label': label,
          'aria-expanded': open,
          title: label,
          onClick: toggle,
        }, h(ReplyIcon)),
        open && h('div', {
          className: 'em-rate-panel',
          role: 'dialog',
          'aria-label': t('reply.title'),
          style: { top: placement.top, left: placement.left, width: placement.width },
        },
        h('div', { className: 'em-rate-title' }, t('reply.title')),
        h('div', { className: 'em-rate-hint' }, t('reply.hint')),
        h('div', { className: 'em-reply-choices' },
          h('button', {
            type: 'button',
            'data-selected': choice === 1 ? 'true' : undefined,
            'aria-pressed': choice === 1,
            disabled: pending,
            onClick: () => submit(1),
          }, pending ? t('reply.pending') : t('reply.yes')),
          h('button', {
            type: 'button',
            'data-selected': choice === -1 ? 'true' : undefined,
            'aria-pressed': choice === -1,
            disabled: pending,
            onClick: () => submit(-1),
          }, t('reply.no')),
        ),
        status !== null && h('div', {
          className: 'em-rate-status',
          'data-error': status.error ? 'true' : undefined,
          role: 'status',
        }, status.text),
        h('div', { className: 'em-rate-footer' },
          h('button', { type: 'button', disabled: pending, onClick: () => setOpen(false) }, t('reply.cancel')),
        ),
        ),
      )
    }

    return {
      inject: ['slots', 'remote', 'remote.commands', 'locale'],
      apply(ctx) {
        ctx.effect(() => {
          const style = document.createElement('style')
          style.dataset.emotionalMemory = 'styles'
          style.textContent = STYLES
          document.head.appendChild(style)
          return () => { style.remove() }
        }, 'emotional-memory: client styles')
        ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), 'emotional-memory: client dictionaries')

        ctx.slots.inject(SLOT, () => ctx.slots.register({
          name: SLOT,
          id: ACTION_ID,
          order: 20,
          locale: NS,
          inject: sessionId => ({
            submitFeedback: (felt, useful) => ctx.remote.commands.execute(
              sessionId,
              `/emotional-memory rate ${felt} ${useful}`,
              [],
            ),
          }),
        }, RateAction))

        ctx.slots.inject(SLOT, () => ctx.slots.register({
          name: SLOT,
          id: 'emotional-memory-reply',
          order: 21,
          locale: NS,
          inject: sessionId => ({
            submitReply: (helpful, messageId) => ctx.remote.commands.execute(
              sessionId,
              `/emotional-memory reply ${helpful} ${messageId}`,
              [],
            ),
          }),
        }, ReplyAction))
      },
    }
  },
})

