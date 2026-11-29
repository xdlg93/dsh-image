/**
 * dsh-image client half: the composer image toggle, the drop/paste rewrite that
 * turns images into verbatim files, and the settings section that picks the
 * vision model used by `describe_image`.
 *
 * Why the rewrite exists: the composer classifies an image by its browser MIME
 * type and sends it as an image part, which the Host refuses unless the session
 * model declares `image` input. A file attachment has no such gate — the Host
 * stores the bytes and projects a read-only path into the prompt, which
 * `describe_image` can read. So while the toggle is on, dropped and pasted
 * image files are rewritten to `application/octet-stream` and re-dispatched
 * through the composer's own file intake.
 */
window.__ModuleLoader__.load({
  id: 'dsh-image',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'image'
    const STORAGE_KEY = 'dsh-image.image-as-file'
    const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
    const COMPOSER_CARD = '[data-composer-card]'
    const MODELS_ROUTE = 'dsh-image/models'
    const DEFAULT_PROVIDER = 'sensenova'
    const DEFAULT_MODEL = 'sensenova-6.8-flash'

    const zh = {
      pill: '图片',
      pillOnHint: '「图片」已开启：拖入、粘贴或通过「添加文件」选择的图片都会按文件上传，模型收到只读路径，再由 describe_image 看图。点击关闭后恢复为普通图片附件。',
      pillOffHint: '「图片」已关闭：图片按普通图片附件发送，需要当前模型支持图片输入。点击开启后按文件上传。',
      disabled: '未生效：当前为子代理续接会话，图片只能以附件形式发送。',
      notice: '「图片」已开启：图片会按文件上传，由 describe_image 读取内容。',
      nav: '图片阅读',
      title: '图片阅读',
      intro: '选择用哪个模型读图。主会话模型不需要支持图片：拖入或粘贴的图片会作为文件上传，由这里的模型读出内容。',
      modelLabel: '读图模型',
      modelHint: '默认 sensenova-6.8-flash。列表来自当前配置的提供商；标「视觉」的模型已声明支持图片输入。',
      visionBadge: '视觉',
      empty: '没有读到可用模型，请先在「设置 → 模型」配置提供商和 API Key。',
      loading: '读取模型列表…',
      loadFailed: '读取模型列表失败：{reason}',
      save: '保存',
      saving: '保存中…',
      saved: '已保存，下一次读图生效。',
      saveFailed: '保存失败：{reason}',
      readOnly: '当前配置不可写。',
      provider: '提供商',
      current: '当前：{provider} / {model}',
    }
    const en = {
      pill: 'Image',
      pillOnHint: 'Image input is on: images dropped, pasted, or picked with Add file upload as verbatim files; the model gets a read-only path and reads it with describe_image. Click to send ordinary image attachments again.',
      pillOffHint: 'Image input is off: images are sent as ordinary image attachments, which needs a model that accepts image input. Click to upload them as files.',
      disabled: 'Inactive: this is a subagent continuation, where images can only travel as attachments.',
      notice: 'Image input is on: images upload as files and describe_image reads them.',
      nav: 'Image reading',
      title: 'Image reading',
      intro: 'Pick the model that reads images. The session model needs no image support: dropped or pasted images upload as files and this model reads them.',
      modelLabel: 'Reading model',
      modelHint: 'Defaults to sensenova-6.8-flash. The list comes from the configured providers; models marked "vision" declare image input.',
      visionBadge: 'vision',
      empty: 'No model was reported; configure a provider and API key in Settings → Models first.',
      loading: 'Reading the model list…',
      loadFailed: 'Could not read the model list: {reason}',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved; the next image read uses it.',
      saveFailed: 'Save failed: {reason}',
      readOnly: 'This configuration is read-only.',
      provider: 'Provider',
      current: 'Current: {provider} / {model}',
    }

    /** Last-resort copy, so a surface that does not forward `t` still renders usable text. */
    function fallbackText(key) {
      return typeof zh[key] === 'string' ? zh[key] : key
    }

    function format(template, values) {
      return template.replace(/\{(\w+)\}/gu, (whole, key) => (values[key] === undefined ? whole : String(values[key])))
    }

    /** Subscribers of the composer toggle, so every mounted composer bar follows one value. */
    const listeners = new Set()
    let enabled = readMode()
    /** True while this module dispatches its own synthetic drop, which it must not rewrite again. */
    let synthesizing = false

    function readMode() {
      try {
        return window.localStorage.getItem(STORAGE_KEY) !== '0'
      } catch (_failure) {
        return true
      }
    }

    function writeMode(value) {
      enabled = value
      try {
        window.localStorage.setItem(STORAGE_KEY, value ? '1' : '0')
      } catch (_failure) {
        // A blocked storage write keeps the in-memory value for this page.
      }
      for (const listener of [...listeners]) listener(value)
    }

    /** The composer card owning one event target, or null when the event is not the composer's. */
    function composerCardOf(node) {
      return node instanceof Element ? node.closest(COMPOSER_CARD) : null
    }

    /** Rewrite every image member to a non-image MIME so the composer treats it as a file. */
    function rewriteImages(files) {
      return files.map((file) => {
        if (!IMAGE_TYPES.has(file.type)) return file
        const name = typeof file.name === 'string' && file.name !== '' ? file.name : `image-${Date.now()}.png`
        return new File([file], name, { type: 'application/octet-stream' })
      })
    }

    /**
     * Send one rewritten batch through the composer's own document drop intake.
     * @returns whether a listener consumed it; an unconsumed batch leaves the
     * original drop alone so the user never loses a file to a missing composer.
     */
    function dispatchAsFiles(card, files) {
      if (typeof DataTransfer !== 'function' || typeof DragEvent !== 'function') return false
      const transfer = new DataTransfer()
      for (const file of files) transfer.items.add(file)
      synthesizing = true
      try {
        // `dispatchEvent` answers false when a listener called preventDefault,
        // which is exactly what the composer's file intake does.
        return card.dispatchEvent(new DragEvent('drop', {
          bubbles: true,
          cancelable: true,
          dataTransfer: transfer,
        })) === false
      } finally {
        synthesizing = false
      }
    }

    /** Rewrite one drop or paste whose payload carries images, when the toggle is on. */
    function intercept(event) {
      if (!enabled || event.defaultPrevented) return
      const transfer = event.dataTransfer ?? event.clipboardData
      if (transfer === null || transfer === undefined) return
      const card = composerCardOf(event.target)
      if (card === null) return
      const files = [...transfer.files]
      if (files.length === 0) return
      if (!files.some(file => IMAGE_TYPES.has(file.type))) return
      if (!dispatchAsFiles(card, rewriteImages(files))) return
      event.preventDefault()
      event.stopPropagation()
    }

    /**
     * The editor consumes a file paste inside its own handler, which stops the
     * event before it can bubble to this module. Opening a still-pending paste
     * during the capture phase would break the copy we need, so the rewrite is
     * queued to a microtask and the later phase re-dispatches it as a drop.
     */
    let pendingPaste = null

    const onPasteCapture = (event) => {
      if (synthesizing) return
      const transfer = event.clipboardData
      if (transfer === null || transfer === undefined) return
      const files = [...transfer.files]
      if (files.length === 0 || !files.some(file => IMAGE_TYPES.has(file.type))) return
      const card = composerCardOf(event.target)
      if (card === null) return
      // The File objects stay valid after the event is gone; the payload is ours.
      pendingPaste = { card, files }
      queueMicrotask(() => {
        const queued = pendingPaste
        pendingPaste = null
        if (queued === null || !enabled) return
        dispatchAsFiles(queued.card, rewriteImages(queued.files))
      })
    }

    const onDrop = (event) => {
      if (synthesizing) return
      intercept(event)
    }
    const onPaste = (event) => {
      if (synthesizing || pendingPaste !== null) return
      intercept(event)
    }

    /** Picture glyph: a frame with a mountain, matching the composer row weight. */
    function PictureIcon({ size = 14 }) {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: size,
        height: size,
        'aria-hidden': true,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }, [
        h('rect', { key: 'frame', x: 1.6, y: 2.6, width: 12.8, height: 10.8, rx: 2 }),
        h('path', { key: 'hill', d: 'M2.6 11.4l3.2-3a1.2 1.2 0 0 1 1.6 0l3.4 3.2' }),
        h('circle', { key: 'sun', cx: 5.6, cy: 6.2, r: 1.1 }),
      ])
    }

    /** Composer-row toggle; one shared value across every mounted composer. */
    function ModeButton(props) {
      const t = typeof props?.t === 'function' ? props.t : fallbackText
      const [on, setOn] = React.useState(enabled)
      React.useEffect(() => {
        listeners.add(setOn)
        setOn(enabled)
        return () => { listeners.delete(setOn) }
      }, [])
      return h('button', {
        type: 'button',
        title: on ? t('pillOnHint') : t('pillOffHint'),
        'aria-label': on ? t('pillOnHint') : t('pillOffHint'),
        'aria-pressed': on,
        'data-dsh-image-mode': on ? 'on' : 'off',
        onClick: () => writeMode(!enabled),
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: '4px',
          height: '26px',
          padding: '0 8px',
          borderRadius: '999px',
          border: `1px solid ${on ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l1)'}`,
          background: on
            ? 'color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent)'
            : 'transparent',
          color: on ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-secondary)',
          font: 'inherit',
          fontSize: '12px',
          lineHeight: '1',
          cursor: 'pointer',
          whiteSpace: 'nowrap',
        },
      }, h(PictureIcon, {}), t('pill'))
    }

    /**
     * The settings namespace this row owns. A patch-inserted entry can surface
     * under its row id or a prefixed form, so match either.
     */
    function namespaceOf(namespaces) {
      if (!Array.isArray(namespaces)) return undefined
      return namespaces.find(entry => entry.ns === NS)
        ?? namespaces.find(entry => typeof entry.ns === 'string' && entry.ns.endsWith(`:${NS}`))
    }

    /** Read the configured vision model from this plugin's own settings namespace. */
    async function readCurrent(settings) {
      try {
        const response = await settings.describe()
        const namespace = namespaceOf(response.namespaces)
        const value = namespace?.value ?? {}
        return {
          ns: namespace?.ns ?? NS,
          provider: typeof value.visionProvider === 'string' ? value.visionProvider : DEFAULT_PROVIDER,
          model: typeof value.visionModel === 'string' ? value.visionModel : DEFAULT_MODEL,
        }
      } catch (_failure) {
        return { ns: NS, provider: DEFAULT_PROVIDER, model: DEFAULT_MODEL }
      }
    }

    /** Settings section: pick which configured model reads images. */
    function Section(props) {
      const t = typeof props?.t === 'function' ? props.t : fallbackText
      const settings = props.settings
      const [state, setState] = React.useState({ status: 'loading' })
      const [choice, setChoice] = React.useState({ provider: DEFAULT_PROVIDER, model: DEFAULT_MODEL })
      const [save, setSave] = React.useState({ status: 'idle' })

      React.useEffect(() => {
        let live = true
        void (async () => {
          const current = await readCurrent(settings)
          if (!live) return
          setChoice(current)
          try {
            const response = await fetch(MODELS_ROUTE)
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const catalogue = await response.json()
            if (!live) return
            setState({ status: 'ready', catalogue })
          } catch (error) {
            if (!live) return
            setState({ status: 'failed', reason: error instanceof Error ? error.message : String(error) })
          }
        })()
        return () => { live = false }
      }, [settings])

      const options = state.status === 'ready' ? state.catalogue.providers : []
      const known = options.some(provider => provider.id === choice.provider
        && provider.models.some(model => model.id === choice.model))

      const saveChoice = async () => {
        setSave({ status: 'saving' })
        const result = await settings.update(choice.ns ?? NS, {
          visionProvider: choice.provider,
          visionModel: choice.model,
        })
        setSave(result.ok ? { status: 'saved' } : { status: 'failed', reason: result.error.message })
      }

      const row = []
      row.push(h('h2', { key: 'title', style: { margin: '0 0 6px', fontSize: '16px' } }, t('title')))
      row.push(h('p', {
        key: 'intro',
        style: { margin: '0 0 14px', color: 'var(--dsw-alias-label-secondary)', fontSize: '13px', lineHeight: 1.6 },
      }, t('intro')))
      row.push(h('label', {
        key: 'label',
        style: { display: 'block', marginBottom: '6px', fontSize: '13px', fontWeight: 600 },
      }, t('modelLabel')))

      if (state.status === 'loading') {
        row.push(h('p', { key: 'loading', style: { margin: 0, fontSize: '13px', color: 'var(--dsw-alias-label-secondary)' } }, t('loading')))
      } else if (state.status === 'failed') {
        row.push(h('p', { key: 'failed', style: { margin: 0, fontSize: '13px', color: 'var(--dsw-alias-state-error-primary)' } },
          format(t('loadFailed'), { reason: state.reason })))
      } else if (options.length === 0) {
        row.push(h('p', { key: 'empty', style: { margin: 0, fontSize: '13px', color: 'var(--dsw-alias-label-secondary)' } }, t('empty')))
      } else {
        const groups = options.map(provider => h('optgroup', { key: provider.id, label: provider.name ?? provider.id },
          provider.models.map(model => h('option', {
            key: `${provider.id}/${model.id}`,
            value: `${provider.id}/${model.id}`,
          }, model.vision ? `${model.name} · ${t('visionBadge')}` : model.name))))
        const value = `${choice.provider}/${choice.model}`
        const selected = known ? value : ''
        row.push(h('select', {
          key: 'select',
          value: selected,
          onChange: (event) => {
            const [provider, ...rest] = String(event.target.value).split('/')
            setChoice({ provider, model: rest.join('/') })
          },
          style: {
            width: '100%',
            maxWidth: '420px',
            padding: '7px 9px',
            borderRadius: '8px',
            border: '1px solid var(--dsw-alias-border-l1)',
            background: 'var(--dsw-alias-bg-layer-1)',
            color: 'var(--dsw-alias-label-primary)',
            font: 'inherit',
            fontSize: '13px',
          },
        }, [
          ...(known ? [] : [h('option', { key: '__current', value: '' }, `${choice.provider} / ${choice.model}`)]),
          ...groups,
        ]))
        row.push(h('p', {
          key: 'hint',
          style: { margin: '8px 0 0', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.6 },
        }, t('modelHint')))
        row.push(h('div', { key: 'actions', style: { display: 'flex', alignItems: 'center', gap: '10px', marginTop: '12px' } },
          h('button', {
            type: 'button',
            disabled: save.status === 'saving' || selected === '',
            onClick: () => { void saveChoice() },
            style: {
              height: '30px',
              padding: '0 14px',
              borderRadius: '8px',
              border: '1px solid var(--dsw-alias-brand-primary)',
              background: 'var(--dsw-alias-brand-primary)',
              color: '#fff',
              font: 'inherit',
              fontSize: '13px',
              cursor: 'pointer',
            },
          }, save.status === 'saving' ? t('saving') : t('save')),
          save.status === 'saved'
            ? h('span', { key: 'saved', style: { fontSize: '12px', color: 'var(--dsw-alias-state-success-primary)' } }, t('saved'))
            : null,
          save.status === 'failed'
            ? h('span', { key: 'err', style: { fontSize: '12px', color: 'var(--dsw-alias-state-error-primary)' } },
              format(t('saveFailed'), { reason: save.reason }))
            : null))
      }

      return h('section', { style: { padding: '4px 2px' } }, row)
    }

    /**
     * Make a file picker hand back rewritten files.
     *
     * The composer's Add file control is a native `<input type=file>` whose
     * change event carries no usable DataTransfer, so neither the drop nor the
     * paste rewrite can reach it. The picker does report every chosen file
     * through the input's `files` property, which this descriptor shadows: the
     * composer's own change handler then reads the rewritten list, keeps its
     * normal upload path, and the selected image arrives as a verbatim file.
     */
    function installFilePickerRewrite(selector) {
      if (typeof HTMLInputElement !== 'function') return () => {}
      const patched = new Set()

      const rewriteSelection = (input) => {
        const files = input.files
        if (files === null || files.length === 0) return
        if (![...files].some(file => IMAGE_TYPES.has(file.type))) return
        const rewritten = rewriteImages([...files])
        Object.defineProperty(input, 'files', {
          configurable: true,
          get() {
            const transfer = new DataTransfer()
            for (const file of rewritten) transfer.items.add(file)
            return transfer.files
          },
        })
        // The composer resets the input after reading it, which would also drop
        // the override; the next blur starts from a clean, native element.
        const restore = () => {
          Reflect.deleteProperty(input, 'files')
          input.removeEventListener('blur', restore)
        }
        input.addEventListener('blur', restore)
      }

      const patch = () => {
        for (const input of document.querySelectorAll(selector)) {
          if (patched.has(input)) continue
          patched.add(input)
          input.addEventListener('change', () => {
            if (!enabled) return
            try {
              rewriteSelection(input)
            } catch (_failure) {
              // A browser that refuses the override keeps its native selection.
            }
          })
        }
      }

      patch()
      const observer = typeof MutationObserver === 'function'
        ? new MutationObserver(() => { patch() })
        : undefined
      observer?.observe(document.body ?? document.documentElement, { childList: true, subtree: true })
      return () => {
        observer?.disconnect()
        for (const input of patched) {
          if (Object.getOwnPropertyDescriptor(input, 'files') !== undefined) Reflect.deleteProperty(input, 'files')
        }
        patched.clear()
      }
    }

    return {
      inject: ['slots', 'locale', 'remote', 'remote.settings'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-image: locale')
        const t = ctx.locale.bind(NS)

        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'dsh-image.mode',
          order: 40,
          inject: () => ({ t }),
        }, ModeButton))

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'dsh-image',
          order: 32,
          label: () => t('nav'),
          inject: () => ({ t, settings: ctx.remote.settings }),
        }, Section))

        ctx.effect(() => installFilePickerRewrite('input[type="file"]'), 'dsh-image: file picker')

        ctx.effect(() => {
          document.addEventListener('drop', onDrop, true)
          document.addEventListener('paste', onPasteCapture, true)
          document.addEventListener('paste', onPaste)
          return () => {
            document.removeEventListener('drop', onDrop, true)
            document.removeEventListener('paste', onPasteCapture, true)
            document.removeEventListener('paste', onPaste)
          }
        }, 'dsh-image: file intake')
      },
    }
  },
})
