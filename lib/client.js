window.__ModuleLoader__.load({
  id: 'dsh-connect-quwork',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const react = require('react')

    const name = 'dsh-connect-quwork-client'
    const inject = ['slots']

    const BALANCE_PATH = '/plugins/dsh-connect-quwork/balance'
    const SLOT = 'conversation.composer.dock'
    const POLL_MS = 60_000

    /** 相对站点根拼出插件路由地址（DSH 的 Web GUI 可能挂在子路径下）。 */
    function resolveBalanceUrl() {
      return new URL(BALANCE_PATH, window.location.origin).toString()
    }

    const fmtPoints = (value) =>
      typeof value === 'number' && Number.isFinite(value) ? value.toFixed(2) : '—'

    function fmtClock(epochSecondsOrMs) {
      if (!epochSecondsOrMs) return ''
      const ms = epochSecondsOrMs > 1e12 ? epochSecondsOrMs : epochSecondsOrMs * 1000
      const d = new Date(ms)
      const pad = (n) => String(n).padStart(2, '0')
      return `${pad(d.getHours())}:${pad(d.getMinutes())}`
    }

    const OUTCOME_LABELS = {
      claimed: '今日已签到',
      already_claimed: '今日已签到',
      not_claimable: '现在不可领',
      claim_rejected: '领取被拒',
      token_expired: '登录已过期',
      no_token: '未登录',
      error: '读取失败',
    }

    /**
     * 当前会话真正选中的 provider。
     *
     * DSH 的 modelSelection 投影契约：
     *   - next：用户已经选好、但下一次请求还没用过的选择
     *   - lastUsed：上一次请求实际使用过的选择
     * next 优先，因为模型选择器显示的就是 next；刚切过来还没发消息也必须显示余额。
     */
    function selectedProviderOf(projection) {
      const provider = (projection?.next ?? projection?.lastUsed)?.provider
      return typeof provider === 'string' && provider !== '' ? provider : undefined
    }

    /** 只在 qurwork 模型被选中时挂载余额组件；隐藏时不发请求、不轮询。 */
    function QuWorkBalanceGate(props) {
      const projection = typeof props.useProjection === 'function' ? props.useProjection('modelSelection') : undefined
      if (selectedProviderOf(projection) !== 'qurwork') return null
      return react.createElement(QuWorkBalance)
    }

    /** 输入框下方的常驻余额读数；点一下展开签到详情。 */
    function QuWorkBalance() {
      const [snapshot, setSnapshot] = react.useState(null)
      const [expanded, setExpanded] = react.useState(false)

      react.useEffect(() => {
        let alive = true
        let timer

        const poll = async () => {
          try {
            // 路由现在要求 DSH 认证：同源请求必须带上 Cookie，否则宿主回 401。
            const response = await fetch(resolveBalanceUrl(), {
              headers: { accept: 'application/json' },
              credentials: 'same-origin',
            })
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const body = await response.json()
            if (alive) setSnapshot(body)
          } catch (error) {
            if (alive) {
              setSnapshot((prev) =>
                prev ?? { ok: false, signedIn: false, reason: 'unreachable', message: String(error?.message ?? error) },
              )
            }
          } finally {
            if (alive) timer = setTimeout(poll, POLL_MS)
          }
        }

        poll()
        return () => {
          alive = false
          clearTimeout(timer)
        }
      }, [])

      if (snapshot === null) return null

      const signedIn = snapshot.signedIn === true
      const expired = snapshot.reason === 'token_expired'
      const total = fmtPoints(snapshot.total)
      const days = snapshot.consecutiveDays
      const nextAt = fmtClock(snapshot.nextRefreshAt)
      const label = OUTCOME_LABELS[snapshot.lastResult] ?? null
      const dotColor = signedIn ? (expired ? '#f0a020' : '#2ea043') : '#8b949e'

      const pill = react.createElement(
        'button',
        {
          type: 'button',
          onClick: () => setExpanded((v) => !v),
          title: signedIn ? 'QuWork 积分余额，点击看签到详情' : snapshot.message ?? 'QuWork 未连接',
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            padding: '2px 8px',
            marginRight: '6px',
            borderRadius: '999px',
            border: '1px solid rgba(127,127,127,0.28)',
            background: 'transparent',
            color: 'inherit',
            font: 'inherit',
            fontSize: '11px',
            lineHeight: '18px',
            cursor: 'pointer',
            opacity: signedIn ? 0.9 : 0.62,
            whiteSpace: 'nowrap',
          },
        },
        react.createElement('span', {
          style: {
            width: '6px',
            height: '6px',
            borderRadius: '50%',
            background: dotColor,
            display: 'inline-block',
          },
        }),
        react.createElement(
          'span',
          null,
          signedIn ? `QuWork ${total}` : `QuWork ${expired ? '登录过期' : '未连接'}`,
        ),
        signedIn && typeof days === 'number'
          ? react.createElement('span', { style: { opacity: 0.68 } }, `· 连续 ${days} 天`)
          : null,
      )

      if (!expanded) return pill

      const rows = []
      if (!signedIn) {
        rows.push(snapshot.message ?? 'QuWork 未连接')
      } else {
        rows.push(`余额 ${total} 分`)
        if (label) rows.push(label)
        if (nextAt) rows.push(`下次可领 ${nextAt}`)
        if (snapshot.balanceError) rows.push(`余额读取失败：${snapshot.balanceError}`)
      }

      return react.createElement(
        'span',
        { style: { display: 'inline-flex', alignItems: 'center' } },
        pill,
        react.createElement(
          'span',
          {
            style: {
              fontSize: '11px',
              lineHeight: '17px',
              padding: '6px 9px',
              borderRadius: '8px',
              border: '1px solid rgba(127,127,127,0.24)',
              background: 'rgba(127,127,127,0.06)',
              marginRight: '6px',
              whiteSpace: 'nowrap',
              color: 'inherit',
            },
          },
          rows.join(' · '),
        ),
      )
    }

    function apply(ctx) {
      ctx.slots.inject(SLOT, () =>
        ctx.slots.register(
          {
            name: SLOT,
            id: 'dsh-connect-quwork-balance',
            order: 20,
          },
          QuWorkBalanceGate,
        ),
      )
    }

    exports.apply = apply
    exports.inject = inject
    exports.name = name
    exports.selectedProviderOf = selectedProviderOf
    return module.exports
  },
})
