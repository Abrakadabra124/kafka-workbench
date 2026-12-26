// Engineering Academy - shared resumable workspace client, served locally.
// Keep the same file in every standalone trainer. Only its adapter selects
// the fields to sync. Never collect page inputs or browser storage wholesale.
;(() => {
  'use strict'
  if (window.AcademyResume) return
  const url = new URL(location.href)
  let explicit = url.searchParams.get('ea-resume') === '1'
  if (explicit) {
    url.searchParams.delete('ea-resume')
    history.replaceState(history.state, '', url)
  }
  const initial = url.pathname + url.search + url.hash
  const landing = /^\/(?:index\.html)?(?:#\/?(?:home|overview|account|login|dashboard)?)?$/.test(
    initial,
  )
  let active = null
  const serialize = JSON.stringify
  const local = (path) => {
    if (typeof path !== 'string' || !/^\/(?!\/)/.test(path) || /[\\\x00-\x1f]/.test(path)) return false
    try {
      return new URL(path, location.origin).origin === location.origin
    } catch {
      return false
    }
  }
  function panel(actions) {
    const element = document.createElement('div')
    element.dataset.academyResume = ''
    const root = element.attachShadow({ mode: 'open' })
    const style = new CSSStyleSheet()
    style.replaceSync(
      ':host{all:initial;position:fixed;right:max(12px,env(safe-area-inset-right));bottom:max(12px,env(safe-area-inset-bottom));z-index:9999;display:block;color-scheme:dark;font:14px/1.42 system-ui,sans-serif;color:#f2f7ff;max-width:min(355px,calc(100vw - 24px))}' +
        ':host([hidden]),[hidden]{display:none!important}section{padding:15px;background:#102338;border:1px solid #4b6d8c;border-radius:16px;box-shadow:0 6px 24px #00132d3b;max-height:65vh;overflow:auto;overflow-wrap:anywhere}' +
        'button{font:inherit;font-weight:600;padding:9px 13px;color:white;background:#18364e;border:1px solid #6383a0;border-radius:11px;cursor:pointer;min-height:40px}button:hover{background:#214764}button:focus-visible{outline:3px solid #f5ca70;outline-offset:2px}button:disabled{opacity:.58}button:first-child:not(#toggle){color:#102338;background:#84e9d5;border-color:#84e9d5}' +
        '#toggle{display:flex;align-items:center;gap:7px;border-radius:22px;box-shadow:0 4px 12px #00132d24}#toggle:before{content:"";width:9px;height:9px;background:#89e7d5;border-radius:50%}#toggle[data-warning]:before{background:#ffc96c}' +
        'p{margin:6px 0 10px;color:#d6e8fa}b{font-size:15px}div{display:flex;gap:7px;flex-wrap:wrap}',
    )
    root.adoptedStyleSheets = [style]
    root.innerHTML =
      '<button id="toggle" type="button" aria-expanded="false" aria-controls="details"></button><section id="details" hidden aria-label="Синхронизация занятия"><b>Продолжение на устройствах</b><p role="status"></p><div></div></section>'
    const toggle = root.querySelector('button')
    const box = root.querySelector('section')
    const message = root.querySelector('p')
    const list = root.querySelector('div')
    const hide = () => {
      box.hidden = true
      toggle.hidden = false
      toggle.setAttribute('aria-expanded', 'false')
      toggle.focus({ preventScroll: true })
    }
    toggle.onclick = () => {
      toggle.hidden = true
      box.hidden = false
      toggle.setAttribute('aria-expanded', 'true')
      list.querySelector('button')?.focus({ preventScroll: true })
    }
    root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') hide()
    })
    let id
    function show(title, msg, mode = 'normal') {
      element.hidden = false
      if (!element.isConnected) document.body.append(element)
      toggle.textContent = title
      toggle.setAttribute('aria-label', title + '. ' + msg)
      toggle.toggleAttribute('data-warning', mode !== 'normal')
      message.textContent = msg
      const key = mode + actions.has()
      if (key !== id) {
        id = key
        list.replaceChildren()
        function choice(text, fn) {
          const button = document.createElement('button')
          button.type = 'button'
          button.textContent = text
          button.onclick = () => {
            hide()
            fn()
          }
          list.append(button)
        }
        if (mode === 'conflict') {
          choice('Открыть с другого устройства', actions.take)
          choice('Сохранить этот вариант', actions.keep)
        } else if (mode === 'offline') choice('Повторить', actions.retry)
        else if (actions.has()) choice('Продолжить', actions.take)
        choice('Свернуть', () => {})
      }
    }
    return { show, remove: () => element.remove() }
  }
  function connect(adapter) {
    const { accountId, course } = adapter
    if (!accountId || !course || !adapter.read || !adapter.restore) return () => {}
    active?.stop()
    const hub =
      course === 'academy'
        ? location.origin
        : location.protocol === 'https:'
          ? 'https://' + location.hostname + ':8740'
          : 'http://127.0.0.1:8740'
    const key = 'ea:retry:v1:' + course + ':' + accountId
    let stopped = false,
      busy = false,
      ready = false,
      restoring = false,
      dirty = false
    let remote,
      pending,
      lastView,
      conflict = false,
      requested = false
    let edits = 0
    let timer,
      retryTimer,
      interval,
      changedAt = 0,
      lastEdit = 0,
      lastPoll = 0
    const visits = new AbortController()
    const auto = landing || explicit
    const entry = location.href
    const forced = explicit
    explicit = false
    const events = { capture: true, signal: visits.signal }
    const cache = () => {
      try {
        if (pending) sessionStorage.setItem(key, serialize(pending))
        else sessionStorage.removeItem(key)
      } catch {
        /* The visible editor still contains the unsaved change. */
      }
    }
    try {
      pending = JSON.parse(sessionStorage.getItem(key))
      if (!pending?.state || !local(pending.state.path) || !Number.isSafeInteger(pending.rev))
        pending = null
    } catch {
      pending = null
    }
    const ui = panel({
      has: () => !!remote?.state,
      take: () => {
        requested = { edits, href: location.href }
        void sync(true)
      },
      keep: () => {
        if (!conflict || !remote) return
        conflict = false
        backup(remote.state)
        const state = dirty ? read() : pending?.state || read()
        if (!state) return
        queue(state, remote.rev)
        void sync()
      },
      retry: () => void sync(true),
    })
    function stop() {
      if (stopped) return
      if (ready && dirty && !restoring && !conflict) capture()
      stopped = true
      visits.abort()
      ui.remove()
      clearTimeout(retryTimer)
      clearTimeout(timer)
      clearInterval(interval)
      if (active?.stop === stop) active = null
    }
    function read() {
      try {
        const raw = adapter.read(remote?.state)
        if (
          !raw ||
          !local(raw.path) ||
          !raw.draft ||
          typeof raw.draft !== 'object' ||
          Array.isArray(raw.draft)
        )
          return null
        const title = String(raw.title || document.title || course)
          .trim()
          .replace(/\s+/g, ' ')
          .slice(0, 240)
        return JSON.parse(serialize({ path: raw.path, title, draft: raw.draft }))
      } catch {
        return null
      }
    }
    function showConflict() {
      if (stopped) return
      conflict = true
      ui.show(
        'Два варианта',
        'Занятие изменилось на другом устройстве. Ваш ввод пока здесь. Выберите, какой вариант использовать. Перед заменой скопируйте нужный текст.',
        'conflict',
      )
    }
    function backup(state) {
      try {
        if (state) sessionStorage.setItem(key + ':previous', serialize(state))
      } catch {}
    }
    function normal() {
      if (!remote?.state || (course === 'academy' && !read())) {
        ui.remove()
        return
      }
      const when = new Date(remote.updatedAt).toLocaleTimeString('ru-RU', {
        hour: '2-digit',
        minute: '2-digit',
      })
      ui.show(
        'Сохранено',
        remote.state.title + ' · ' + when + '. Место занятия доступно на другом устройстве.',
      )
    }
    function queue(state, rev) {
      pending = { state, rev }
      cache()
    }
    function capture() {
      if (stopped || restoring || !ready) return
      const state = read()
      const value = serialize(state)
      if (state && value !== lastView) {
        queue(state, pending?.rev ?? remote.rev)
        if (!conflict) ui.show('Сохраняем', 'Синхронизируем место и учебный черновик.')
      }
      if (!state && !conflict && !pending && course === 'academy') ui.remove()
      lastView = value
      dirty = false
    }
    function changed() {
      if (stopped || restoring) return
      changedAt = Date.now()
      dirty = true
      clearTimeout(timer)
      timer = setTimeout(() => {
        capture()
        void sync()
      }, 650)
    }
    function input(e) {
      if (e.target?.closest?.('[data-academy-resume]')) return
      if (e.type === 'input' || e.type === 'change') {
        edits++
        lastEdit = Date.now()
      }
      changed()
    }
    async function call(extra = {}) {
      const result = await fetch(hub + '/api/hub/resume', {
        method: 'POST',
        credentials: 'include',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: serialize({ course, accountId, ...extra }),
        signal: AbortSignal.any([visits.signal, AbortSignal.timeout(12000)]),
      })
      if (!result.ok) throw Object.assign(new Error(), { status: result.status })
      const row = await result.json()
      if (!Number.isSafeInteger(row.rev) || row.rev < 0 || (row.state && !local(row.state.path)))
        throw Error()
      return row
    }
    async function apply(row, force) {
      if (stopped || !row?.state) return
      const state = row.state
      if (!force && (lastEdit || adapter.canRestore?.(state) === false)) return false
      restoring = true
      try {
        if (force) backup(pending?.state || read())
        const ok = await adapter.restore(state, force)
        if (stopped || ok === false) return false
        lastView = serialize(read())
        pending = null
        cache()
        conflict = false
        dirty = false
        return true
      } finally {
        restoring = false
      }
    }
    async function sync(refresh = false) {
      if (busy || stopped || restoring) return
      if (conflict && !requested) return
      if (ready && !pending && !refresh && !requested) return
      busy = true
      clearTimeout(retryTimer)
      let offline = false
      try {
        if (!ready || requested || (refresh && !pending)) {
          const next = await call()
          if (stopped) return
          const first = !ready
          const updated = remote && remote.rev !== next.rev
          const previousRev = remote?.rev
          remote = next
          lastPoll = Date.now()
          if (first || requested || updated) {
            const force = requested
            requested = false
            if (next.state && !dirty && !lastEdit) await adapter.prepare?.(next.state)
            if (stopped) return
            const before = read()
            if (!first && dirty) {
              capture()
              if (updated && pending && pending.rev === next.rev) queue(pending.state, previousRev)
            }
            if (force && next.state) {
              if (force.edits !== edits || force.href !== location.href || !(await apply(next, true))) {
                if (!stopped) {
                  const current = read()
                  if (current) queue(current, Math.max(0, next.rev - 1))
                }
                if (!stopped) showConflict()
                return
              }
            } else if (pending) {
              if (first && lastEdit && before && before.path === pending.state.path) {
                backup(pending.state)
                queue(before, pending.rev)
              }
              if (pending.rev !== next.rev && serialize(pending.state) !== serialize(next.state)) {
                ready = true
                lastView = serialize(before)
                showConflict()
                return
              }
              if (first && !lastEdit && (auto || pending.state.path === initial)) {
                const waiting = pending
                await apply(waiting, false)
                if (stopped) return
                pending = waiting
                cache()
              }
            } else if (next.state) {
              if (
                first &&
                (entry === location.href || forced) &&
                (auto || initial === next.state.path) &&
                !lastEdit
              ) {
                if (!(await apply(next, forced))) {
                  if (stopped) return
                  ready = true
                  const current = read()
                  lastView = serialize(current)
                  if (current) queue(current, Math.max(0, next.rev - 1))
                  showConflict()
                  return
                }
              } else if (updated && before && serialize(before) !== serialize(next.state)) {
                // No automatic navigation in an active workspace. Keep a stale
                // revision until the learner chooses between the two versions.
                ready = true
                lastView = serialize(before)
                if (before) queue(before, previousRev)
                showConflict()
                return
              } else if (first && lastEdit && before && serialize(before) !== serialize(next.state)) {
                ready = true
                lastView = serialize(before)
                queue(before, Math.max(0, next.rev - 1))
                showConflict()
                return
              }
            } else if (before && !pending) queue(before, 0)
            if (stopped) return
            ready = true
            lastView = serialize(read())
            if (!pending) normal()
          }
        }
        if (pending && !conflict && !stopped) {
          const writing = pending
          const saved = await call(writing)
          if (stopped) return
          remote = saved
          if (pending === writing) pending = null
          else if (pending) pending.rev = saved.rev
          cache()
          if (!pending) normal()
        }
      } catch (error) {
        offline = true
        if (stopped) return
        if (error.status === 409) {
          try {
            remote = await call()
            if (!stopped) showConflict()
            return
          } catch (e) {
            // Logout aborts this second read after the conflict. Never resurrect its panel.
            if (stopped) return
            if ([401, 403, 409].includes(e.status)) {
              stop()
              return
            }
          }
        }
        if ([401, 403].includes(error.status)) {
          stop()
          return
        }
        if (error.status === 413 || error.status === 400) {
          ui.show(
            'Не сохранено',
            error.status === 413
              ? 'Черновик слишком большой. Сократите его до 1 МБ и повторите отправку.'
              : 'Проверьте данные занятия и повторите отправку.',
            'offline',
          )
          return
        }
        ui.show(
          'Нет связи',
          'Текст остаётся в этой вкладке. Повторим синхронизацию после подключения.',
          'offline',
        )
        retryTimer = setTimeout(() => {
          if (!document.hidden) void sync(true)
        }, 10000)
      } finally {
        busy = false
        if (!stopped && !offline && !conflict && (pending || requested))
          queueMicrotask(() => void sync())
      }
    }
    const foreground = () => {
      if (!document.hidden) void sync(true)
    }
    function flush() {
      if (ready && !restoring && (dirty || pending)) {
        capture()
        void sync()
      }
    }
    for (const type of ['input', 'change', 'click', 'hashchange', 'popstate', 'keyup'])
      window.addEventListener(type, input, events)
    for (const type of ['online', 'focus', 'pageshow'])
      window.addEventListener(type, foreground, events)
    document.addEventListener(
      'visibilitychange',
      () => (document.hidden ? flush() : foreground()),
      events,
    )
    window.addEventListener('pagehide', flush, events)
    interval = setInterval(() => {
      if (stopped || document.hidden || busy || restoring || conflict) return
      if (ready && !pending && Date.now() - changedAt > 750 && serialize(read()) !== lastView) changed()
      if (!dirty && Date.now() - lastPoll >= 25000) void sync(true)
    }, 1800)
    active = {
      stop,
      changed,
      restore() {
        requested = { edits, href: location.href }
        void sync(true)
      },
    }
    void sync(true)
    return stop
  }
  window.AcademyResume = Object.freeze({
    connect,
    changed: () => active?.changed(),
    restore: () => active?.restore(),
  })
})()
