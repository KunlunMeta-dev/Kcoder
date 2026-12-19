/* Receives workspace content only after the parent has acquired its native renderer lease. */
(() => {
  'use strict'
  const parentOrigin = new URL(location.href).origin
  const post = parent.postMessage.bind(parent)
  const interval = setInterval
  const query = Document.prototype.querySelectorAll
  const apply = Reflect.apply
  const canvasWidth = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width').get
  const canvasHeight = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'height').get
  const documentDispatch = document.dispatchEvent.bind(document)
  const windowDispatch = window.dispatchEvent.bind(window)
  const EventType = Event
  let token
  let ready = false

  const send = (type, fields = {}) => post({ protocol: 'kcoder-workspace-html-preview', token, type, ...fields }, parentOrigin)
  const heartbeat = () => {
    const domNodes = apply(query, document, ['*']).length
    let canvasPixels = 0
    for (const canvas of apply(query, document, ['canvas'])) {
      canvasPixels += apply(canvasWidth, canvas, []) * apply(canvasHeight, canvas, [])
    }
    send('heartbeat', { ready, domNodes, canvasPixels })
  }

  async function render(source, media) {
    // Peer networking is independent of HTTP interception and connect-src.
    for (const api of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCIceGatherer', 'RTCQuicTransport']) {
      if (api in window) Object.defineProperty(window, api, { value: undefined, configurable: false, writable: false })
    }
    const canvas = HTMLCanvasElement.prototype
    const getContext = canvas.getContext
    const unavailable = () => { throw new Error('GPU and offscreen rendering are unavailable in HTML preview') }
    Object.defineProperty(canvas, 'getContext', { configurable: false, writable: false, value: function (type, ...options) {
      if (type !== '2d') return unavailable()
      if (apply(canvasWidth, this, []) * apply(canvasHeight, this, []) > 4194304) throw new Error('Canvas exceeds the preview limits')
      return apply(getContext, this, ['2d', ...options])
    } })
    Object.defineProperty(canvas, 'transferControlToOffscreen', { configurable: false, writable: false, value: unavailable })
    if ('OffscreenCanvas' in window) Object.defineProperty(window, 'OffscreenCanvas', { configurable: false, writable: false, value: undefined })
    if ('gpu' in Navigator.prototype) Object.defineProperty(Navigator.prototype, 'gpu', { configurable: false, get: () => undefined })
    const parsed = new DOMParser().parseFromString(source, 'text/html')
    for (const element of parsed.querySelectorAll('base,meta,link,iframe,frame,object,embed,portal,fencedframe')) element.remove()
    // Only the parent can supply file bytes. Blob URLs belong to this opaque
    // document and are released by the browser when the frame is destroyed.
    const urls = new Map()
    rewriteHtmlMedia(parsed, (src, image) => {
      const file = media instanceof Map && media.get(src)
      if (!(file instanceof Blob) || image !== file.type.startsWith('image/')) return ''
      if (!urls.has(file)) urls.set(file, URL.createObjectURL(file))
      return urls.get(file)
    })
    const scripts = [...parsed.querySelectorAll('script')]
    if (scripts.length > 32 || parsed.querySelectorAll('*').length > 4000) throw new Error('Document exceeds the preview limits')
    for (const [original, target] of [[parsed.documentElement, document.documentElement], [parsed.body, document.body]]) {
      for (const { name, value } of original.attributes) {
        if (['id', 'lang', 'dir', 'class', 'style'].includes(name) || /^data-[a-z0-9_.:-]+$/.test(name)) target.setAttribute(name, value)
      }
    }
    document.head.append(...parsed.head.childNodes)
    document.body.replaceChildren(...parsed.body.childNodes)
    interval(heartbeat, 200)
    for (const original of scripts) {
      if (original.hasAttribute('src')) { original.remove(); continue }
      const type = (original.getAttribute('type') ?? '').trim().toLowerCase()
      if (type && !['module', 'text/javascript', 'application/javascript'].includes(type)) continue
      const script = document.createElement('script')
      if (type) script.type = type
      script.textContent = original.textContent
      const loaded = type === 'module' ? new Promise((resolve, reject) => {
        script.onload = resolve
        script.onerror = reject
      }) : undefined
      original.replaceWith(script)
      if (loaded) await loaded
    }
    documentDispatch(new EventType('DOMContentLoaded', { bubbles: true }))
    windowDispatch(new EventType('load'))
    ready = true
    heartbeat()
    send('ready')
  }

  addEventListener('message', event => {
    const message = event.data
    if (token || parent === window || event.source !== parent || event.origin !== parentOrigin ||
        message?.protocol !== 'kcoder-workspace-html-preview' || message.type !== 'init' ||
        typeof message.token !== 'string' || message.token.length < 24 || window.name !== `kcoder-html-preview-${message.previewId}` ||
        typeof message.html !== 'string' || new TextEncoder().encode(message.html).byteLength > 32 * 1024 * 1024) return
    token = message.token
    render(message.html, message.media).catch(() => send('failed'))
  })
})()
