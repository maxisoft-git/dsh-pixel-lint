/**
 * dsh-pixel-lint — Client half (browser).
 *
 * One right-sidebar tab type: the pixel gate. It reads the last comparison of
 * the session's own workspace from the Host route and shows the verdict, the
 * worst drifts and the failing checks. The numbers come from the same JSON the
 * `pixel_validate` tool returned, so the tab never disagrees with the chat.
 *
 * Styling uses host theme tokens with literal fallbacks only: a renamed token
 * degrades the look, it never breaks the tab.
 */
window.__ModuleLoader__.load({
  id: 'dsh-pixel-lint',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const TAB_ID = 'dsh-pixel-lint'
    const KIND = 'pixel-lint'
    const API = '/api/pixel-lint/last'

    const S = {
      root: {
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        padding: '14px 14px 28px',
        height: '100%',
        boxSizing: 'border-box',
        overflow: 'auto',
        fontSize: 13,
        lineHeight: 1.45,
        color: 'var(--dsw-alias-text-primary, #17181a)',
      },
      head: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      title: { fontSize: 15, fontWeight: 600, margin: 0 },
      badge: {
        fontSize: 11,
        fontWeight: 700,
        letterSpacing: 0.4,
        padding: '3px 8px',
        borderRadius: 999,
        border: '1px solid',
      },
      muted: { fontSize: 11, color: 'var(--dsw-alias-text-tertiary, #8f9196)', wordBreak: 'break-word' },
      card: {
        border: '1px solid var(--dsw-alias-border, #d5d5d5)',
        borderRadius: 10,
        padding: '10px 12px',
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        background: 'var(--dsw-alias-bg-elevated, transparent)',
      },
      row: { display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'baseline' },
      label: { fontSize: 12, color: 'var(--dsw-alias-text-secondary, #5f6166)' },
      value: { fontSize: 12, fontVariantNumeric: 'tabular-nums' },
      fail: { color: 'var(--dsw-alias-danger, #b42318)' },
      pass: { color: 'var(--dsw-alias-success, #1a7f37)' },
      mono: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: 11,
        wordBreak: 'break-all',
        color: 'var(--dsw-alias-text-secondary, #5f6166)',
      },
      button: {
        appearance: 'none',
        border: '1px solid var(--dsw-alias-border, #d5d5d5)',
        background: 'var(--dsw-alias-bg-elevated, transparent)',
        color: 'inherit',
        fontSize: 12,
        lineHeight: 1.2,
        padding: '6px 10px',
        borderRadius: 8,
        cursor: 'pointer',
      },
      failList: { display: 'flex', flexDirection: 'column', gap: 4 },
    }

    /** Two decimals without a trailing `.0`. */
    function num(value) {
      const number = Number(value)
      if (!Number.isFinite(number)) return '—'
      return String(Number(number.toFixed(2)))
    }

    /** `passed/total` plus the worst offender of one check group. */
    function groupLine(label, rows, valueField, thresholdField, unit) {
      const list = Array.isArray(rows) ? rows : []
      if (list.length === 0) return null
      const ok = list.filter(row => row && row.pass === true).length
      const top = [...list].sort((left, right) => {
        const a = Number(left[valueField] ?? 0) / Math.max(Number(left[thresholdField] ?? 1) || 1, 0.0001)
        const b = Number(right[valueField] ?? 0) / Math.max(Number(right[thresholdField] ?? 1) || 1, 0.0001)
        return a - b
      }).pop()
      return h('div', { key: label, style: S.row },
        h('span', { style: S.label }, `${label} ${ok}/${list.length}`),
        h('span', { style: S.value },
          `${top.id} · ${num(top[valueField])}${unit} (≤${num(top[thresholdField])}${unit})`),
      )
    }

    /** The failing checks, most severe first. */
    function failingRows(report) {
      if (!report) return []
      const rows = []
      const push = (list, kind, valueField, thresholdField, unit) => {
        for (const row of list ?? []) {
          if (row && row.pass === false) {
            rows.push({
              id: row.id,
              kind,
              value: num(row[valueField]),
              unit,
              limit: num(row[thresholdField]),
              ratio: Number(row[valueField]) / Math.max(Number(row[thresholdField]) || 1, 0.0001),
            })
          }
        }
      }
      push(report.sections, 'section', 'diff_percent', 'threshold_percent', ' %')
      push(report.color_checks, 'цвет', 'delta_e', 'threshold_delta_e', ' ΔE')
      push(report.text_checks, 'текст', 'drift_px', 'threshold_px', ' px')
      push(report.spacing_checks, 'отступ', 'drift_px', 'threshold_px', ' px')
      return rows.sort((left, right) => right.ratio - left.ratio).slice(0, 10)
    }

    /** The tab body. `sid` arrives from the slot's session injection. */
    function PixelLintTab(props) {
      const sid = props && props.sid
      const [status, setStatus] = React.useState('loading')
      const [data, setData] = React.useState(null)
      const [error, setError] = React.useState('')

      const load = React.useCallback(async () => {
        if (!sid) {
          setStatus('idle')
          return
        }
        setStatus('loading')
        setError('')
        try {
          const response = await fetch(`${API}?sid=${encodeURIComponent(sid)}`, { headers: { accept: 'application/json' } })
          const payload = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`)
          setData(payload)
          setStatus('ready')
        } catch (caught) {
          setError(String(caught && caught.message ? caught.message : caught))
          setStatus('error')
        }
      }, [sid])

      React.useEffect(() => { load() }, [load])

      const result = data && data.result
      const report = result && result.report
      const passed = report && report.pass === true
      const badgeStyle = passed
        ? { ...S.badge, ...S.pass, borderColor: 'var(--dsw-alias-success, #1a7f37)', background: 'color-mix(in srgb, var(--dsw-alias-success, #1a7f37) 12%, transparent)' }
        : { ...S.badge, ...S.fail, borderColor: 'var(--dsw-alias-danger, #b42318)', background: 'color-mix(in srgb, var(--dsw-alias-danger, #b42318) 12%, transparent)' }

      const header = h('div', { style: S.head },
        h('h2', { style: S.title }, 'Пиксели'),
        report ? h('span', { style: badgeStyle }, passed ? 'PASS' : 'FAIL') : null,
        h('span', { style: { flex: 1 } }),
        h('button', { type: 'button', style: S.button, onClick: load, disabled: status === 'loading' }, 'Обновить'),
      )

      if (!sid) {
        return h('div', { style: S.root }, header, h('div', { style: S.muted }, 'Выбери сессию, чтобы увидеть её последнюю сверку.'))
      }
      if (status === 'loading' && !report) {
        return h('div', { style: S.root }, header, h('div', { style: S.muted }, 'Читаю последний результат…'))
      }
      if (status === 'error') {
        return h('div', { style: S.root }, header, h('div', { style: { ...S.muted, ...S.fail } }, error))
      }
      if (!report) {
        return h('div', { style: S.root }, header,
          h('div', { style: S.card },
            h('div', { style: S.muted }, 'Сверки ещё не было.'),
            h('div', { style: S.mono }, 'pixel_validate { reference: "design.png", capture: { url: "http://localhost:5173", width: 390, height: 844 } }'),
            h('div', { style: S.mono }, '/pixels design.png impl.png strict'),
          ),
        )
      }

      const fails = failingRows(report)
      const at = String(result.at || '').replace('T', ' ').replace('Z', '').slice(0, 16)
      const target = result.target

      return h('div', { style: S.root },
        header,
        h('div', { style: S.muted }, `${report.profile} · ${report.image_dimensions ? `${report.image_dimensions.width}×${report.image_dimensions.height}` : '—'} · ${at}`),
        target && target.rect
          ? h('div', { style: S.card },
            h('div', { style: S.row },
              h('span', { style: S.label }, 'Область'),
              h('span', { style: S.value }, `${target.rect.width}×${target.rect.height} в (${target.rect.x}, ${target.rect.y})`),
            ),
            h('div', { style: S.muted }, `${target.label || '—'}${target.measured ? ' · измерено на странице' : ' · задано координатами'}`),
          )
          : null,
        h('div', { style: S.card },
          h('div', { style: S.row },
            h('span', { style: S.label }, 'global'),
            h('span', { style: { ...S.value, ...(report.global && report.global.pass ? S.pass : S.fail) } },
              `${num(report.global && report.global.diff_percent)} % (≤${num(report.global && report.global.threshold_percent)} %)`),
          ),
          groupLine('секции', report.sections, 'diff_percent', 'threshold_percent', ' %'),
          groupLine('цвета', report.color_checks, 'delta_e', 'threshold_delta_e', ' ΔE'),
          groupLine('текст', report.text_checks, 'drift_px', 'threshold_px', ' px'),
          groupLine('отступы', report.spacing_checks, 'drift_px', 'threshold_px', ' px'),
        ),
        fails.length > 0
          ? h('div', { style: S.card },
            h('div', { style: S.label }, 'Не прошло'),
            h('div', { style: S.failList },
              fails.map(row => h('div', { key: `${row.kind}-${row.id}`, style: S.row },
                h('span', { style: { ...S.value, ...S.fail } }, row.id),
                h('span', { style: S.muted }, `${row.kind} ${row.value}${row.unit} > ${row.limit}${row.unit}`),
              )),
            ),
          )
          : null,
        result.note ? h('div', { style: { ...S.muted, ...S.fail } }, result.note) : null,
        h('div', { style: S.rows },
          h('div', { style: S.label }, 'Эталон / реализация'),
          h('div', { style: S.mono }, result.reference || '—'),
          h('div', { style: S.mono }, result.implementation || '—'),
        ),
        h('div', { style: S.label }, 'Отчёт'),
        h('div', { style: S.mono }, result.reportPath || '—'),
      )
    }

    return {
      inject: ['slots', 'sidebarRightTabs'],
      apply(ctx) {
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: TAB_ID,
          kind: KIND,
          title: () => 'Пиксели',
          keepMounted: true,
          guide: [{
            id: 'open',
            order: 41,
            title: () => 'Пиксели',
            description: () => 'Последняя сверка макета с вёрсткой: проценты, ΔE, что не прошло',
          }],
        }), 'dsh-pixel-lint: tab type')

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: TAB_ID,
          inject: sessionId => ({ sid: sessionId }),
        }, PixelLintTab)), 'dsh-pixel-lint: tab body')

        if (typeof ctx.inject === 'function') {
          ctx.inject(['commandUi'], scope => {
            try {
              scope.effect(() => scope.commandUi.register({
                name: 'pixels',
                label: () => 'Пиксели',
                description: () => 'Последняя сверка макета с вёрсткой',
                available: () => true,
                ui: { kind: 'action', run: () => ctx.sidebarRight.openTab(KIND) },
              }), 'dsh-pixel-lint: /pixels entry')
            } catch (error) {
              console.warn('[dsh-pixel-lint] commandUi registration failed:', error)
            }
          })
        }
      },
    }
  },
})
