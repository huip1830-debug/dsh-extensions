// subagent-model-pin — browser half: a Plugins-page config card.
//
// 0.6.0 shrinks this card to what still has meaning: the `debug` switch plus a
// migration notice pointing at the official "子智能体 / subagents" setting. The
// route fields, the model catalog request and the settings/adapters
// subscriptions are gone: the official settings page is the single source of
// truth for the default model, so a second catalog copy would only drift.
//
// Hand-written lazy-CJS registration script: the Host serves this file as-is
// (no build, no transpile), so it must stay plain JS with `createElement` only.
// The module `id` must equal the npm package name. Only `react` is required.
//
// The dictionaries below mirror the `card` section of locale/*.json (plugin
// inventory reads meta.* from those files; the card itself only sees what this
// bundle carries). Keep both copies in sync.

window.__ModuleLoader__.load({
  id: 'subagent-model-pin',
  factory(require) {
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')
    const h = React.createElement

    /** Dictionary namespace owned by this card. */
    const NS = 'subagentModelPin'
    /** Settings namespace: the Host plugin entry id in cordis.patch.yml. */
    const SETTINGS_NS = 'subagent-model-pin'

    const zh = {
      summaryDefault: '默认路由由官方「子智能体」设置决定',
      notice: '0.6.0 起，普通 subagent 的默认模型改由 DSH 官方「子智能体」设置提供；本插件只保留 subagent_fork、workflow 与未记录路由的 continuation 兜底，并负责可选的 sandbox 收窄。旧的 provider / model / reasoningEffort / force / injectDelegationDefaults 配置已被忽略。',
      migrationHint: '要改默认模型，请到设置页的「子智能体」里配置 defaultModel；本页只保留调试日志开关。',
      debugLabel: '调试日志',
      debugHelp: '写入 %TEMP%\\subagent-model-pin.log（可用环境变量 SUBAGENT_MODEL_PIN_LOG 改路径）',
      statusLoading: '配置加载中…',
      statusUnavailable: 'Host 未提供该配置命名空间——请先把插件升级到新版本。',
      readOnly: '当前配置不可写。',
      unavailable: '配置不可用，调试开关暂不可改。',
    }

    const en = {
      summaryDefault: 'The default route comes from the official subagents setting',
      notice: 'Since 0.6.0 the official DSH "subagents" setting owns the default model for plain subagents; this plugin only keeps the subagent_fork, workflow and unrecorded-continuation fallbacks plus the optional sandbox narrowing. The old provider / model / reasoningEffort / force / injectDelegationDefaults config is ignored.',
      migrationHint: 'To change the default model, set defaultModel in the official "Subagents" settings page; this page only keeps the debug-log switch.',
      debugLabel: 'Debug log',
      debugHelp: 'Writes %TEMP%\\subagent-model-pin.log (override with the SUBAGENT_MODEL_PIN_LOG env var)',
      statusLoading: 'Loading config…',
      statusUnavailable: 'The Host serves no config namespace for this plugin — upgrade the plugin first.',
      readOnly: 'The config is read-only right now.',
      unavailable: 'Config unavailable; the debug switch cannot be changed right now.',
    }

    // Injected exactly like the official css modules: one style tag per bundle,
    // themed through the same --dsw-alias-* custom properties.
    const CSS = [
      '.smp-card{gap:10px;display:grid}',
      '.smp-notice,.smp-help{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}',
      '.smp-toggleRow{color:var(--dsw-alias-label-primary);justify-content:space-between;align-items:center;gap:16px;font-size:13px;display:flex;max-width:420px}',
      '.smp-error{color:var(--dsw-alias-state-error-primary);margin:0;font-size:12px;line-height:1.5}',
    ].join('\n')
    const cssTagId = 'subagent-model-pin/card.css'
    if (typeof document !== 'undefined' && document.querySelector('style[data-plugin-css=' + JSON.stringify(cssTagId) + ']') === null) {
      const tag = document.createElement('style')
      tag.dataset.plugin = 'subagent-model-pin'
      tag.dataset.pluginCss = cssTagId
      tag.textContent = CSS
      document.head.appendChild(tag)
    }

    /** Minimal snapshot store with the { getSnapshot, subscribe } shape slots hooks expect. */
    function createStore(initial) {
      let snapshot = initial
      const listeners = new Set()
      return {
        getSnapshot: () => snapshot,
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        set(next) {
          if (next === snapshot) return
          snapshot = next
          for (const listener of [...listeners]) listener()
        },
      }
    }

    /**
     * Bridges the bound config form onto the card. Only the `debug` boolean and
     * the form's own status/writable flags are read; no route state exists here.
     */
    class PinCardController {
      constructor(scope) {
        this.scope = scope
        this.disposed = false
        this.store = createStore(this.projection())
        this.unsubscribe = typeof scope?.subscribe === 'function'
          ? scope.subscribe(() => this.publish())
          : () => {}
      }

      dispose() {
        this.disposed = true
        this.unsubscribe()
      }

      /** Renderer face: the snapshot hook plus the one action the card offers. */
      inject() {
        return {
          hooks: { pinCard: this.store },
          toggleDebug: (value) => this.toggleDebug(value),
        }
      }

      /** Read the bound form snapshot, degrading to `unavailable` when absent. */
      snapshot() {
        try {
          const snapshot = this.scope?.getSnapshot?.()
          if (snapshot !== null && typeof snapshot === 'object') return snapshot
        } catch {
          // fall through to unavailable
        }
        return { status: 'unavailable', writable: false, value: {} }
      }

      projection() {
        const snapshot = this.snapshot()
        return {
          status: snapshot.status,
          writable: snapshot.writable === true,
          debug: snapshot.value !== null && typeof snapshot.value === 'object' && snapshot.value.debug === true,
        }
      }

      publish() {
        this.store.set(this.projection())
      }

      /** Debug applies immediately: it is volatile and hot-switched by the Host. */
      async toggleDebug(value) {
        if (this.disposed) return
        const snapshot = this.snapshot()
        if (snapshot.status !== 'ready' || snapshot.writable !== true) return
        try {
          await this.scope.set('debug', value === true)
        } catch {
          // The Host keeps the old value; nothing else to do in the card.
        }
        this.publish()
      }
    }

    function SummaryView(props) {
      return h('span', { className: 'smp-summary' }, props.t('summaryDefault'))
    }

    function PageView(props) {
      const { t, snap } = props

      if (snap.status === 'loading') return h('p', { className: 'smp-notice' }, t('statusLoading'))
      if (snap.status === 'unavailable') return h('p', { className: 'smp-error' }, t('statusUnavailable'))

      return h('div', { className: 'smp-card' },
        h('p', { className: 'smp-notice' }, t('notice')),
        h('p', { className: 'smp-help' }, t('migrationHint')),
        h('div', { className: 'smp-toggleRow' },
          h('span', null, t('debugLabel')),
          h('input', {
            type: 'checkbox',
            checked: snap.debug,
            disabled: !snap.writable,
            onChange: (event) => props.toggleDebug(event.target.checked),
          })),
        h('p', { className: 'smp-help' }, t('debugHelp')),
        !snap.writable ? h('p', { className: 'smp-notice' }, t('readOnly')) : null)
    }

    function PinConfigCard(props) {
      const snap = props.usePinCard((snapshot) => snapshot)
      if (props.view === 'summary') return h(SummaryView, { t: props.t, snap })
      return h(PageView, { t: props.t, snap, toggleDebug: props.toggleDebug })
    }

    /** Required services (cordis fiber inject). */
    const inject = ['slots', 'locale', 'configForms']

    /**
     * Mount the card into the Plugins page while the Host serves our namespace.
     * @param ctx - the browser plugin context.
     */
    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'subagent-model-pin: dictionaries')
      let scope
      try {
        scope = ctx.configForms.get(SETTINGS_NS)
      } catch {
        scope = undefined
      }
      const controller = new PinCardController(scope)
      ctx.effect(() => () => {
        controller.dispose()
      }, 'subagent-model-pin: controller')
      ctx.effect(() => ctx.configForms.whileServed([SETTINGS_NS], () => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: 'subagent-model-pin',
        locale: NS,
        inject: () => controller.inject(),
      }, PinConfigCard))), 'subagent-model-pin: config card')
    }

    exports.NS = NS
    exports.SETTINGS_NS = SETTINGS_NS
    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
