// The phone shell is the PC window's own frame (app/ui/src/app.js), narrowed: the same
// TeamSidebar, HeaderPill, Chat and overlays, with one pane on screen at a time. On a
// wide screen it behaves exactly like the desktop window.
import { Component, createElement as h, Fragment, useEffect, useMemo, useState } from 'react'
import { ErrorToast } from '../../ds-bot/src/client/feedback.js'
import { HeaderPill } from '../../ds-bot/src/client/header.js'
import { t } from '../../ds-bot/src/client/i18n.js'
import { PendingLearning } from '../../ds-bot/src/client/learning-card.js'
import { Overlays } from '../../ds-bot/src/client/overlays.js'
import { BrandMark, TeamSidebar, YouAvatar } from '../../ds-bot/src/client/sidebar.js'
import { allThemes, effectsOf, layoutOf, themeCss, widthOf, flatWidthOf } from '../../ds-bot/src/client/themes.js'
import { paintMode } from '../../app/ui/src/mode.js'
import { readAppearance } from '../../ds-bot/src/shared/appearance.js'
import { Chat } from '../../app/ui/src/chat.js'
import { createTeam } from '../../app/ui/src/team.js'

// The team's theme, accent, layout and mode, as the desktop window paints them.
function useTheme(prefs) {
  useEffect(() => {
    const theme = allThemes()[prefs?.theme] ?? allThemes().deepseek
    const style = document.createElement('style')
    style.textContent = themeCss(theme, prefs?.accent)
    document.head.append(style)
    if (prefs?.motion) document.body.dataset.btMotion = prefs.motion
    else delete document.body.dataset.btMotion
    document.body.dataset.btEffects = effectsOf(prefs)
    document.body.dataset.btLayout = layoutOf(prefs)
    document.body.style.setProperty('--bt-msg-w', String(widthOf(prefs) / 100))
    document.body.style.setProperty('--bt-flat-w', String(flatWidthOf(prefs) / 100))
    return () => {
      delete document.body.dataset.btEffects
      delete document.body.dataset.btLayout
      document.body.style.removeProperty('--bt-msg-w')
      document.body.style.removeProperty('--bt-flat-w')
      style.remove()
    }
  }, [prefs])
  const mode = readAppearance(prefs?.appearance).mode
  useEffect(() => paintMode(mode), [mode])
}

// A dialog or panel that fails closes, and the failure shows as a toast; the page stays.
class Contain extends Component {
  constructor(props) {
    super(props)
    this.state = { failed: false }
    this.failedAt = 0
  }

  static getDerivedStateFromError() { return { failed: true } }

  componentDidCatch(error) {
    this.props.onError(error)
    if (Date.now() - this.failedAt > 1000) this.setState({ failed: false })
    this.failedAt = Date.now()
  }

  render() { return this.state.failed ? null : this.props.children }
}

function useMedia(query) {
  const [matches, setMatches] = useState(() => globalThis.matchMedia?.(query).matches === true)
  useEffect(() => {
    const media = matchMedia(query)
    const update = () => setMatches(media.matches)
    update()
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [query])
  return matches
}

export function App() {
  const team = useMemo(createTeam, [])
  useEffect(() => team.start(), [team])
  const { hooks, actions } = team
  const narrow = useMedia('(max-width: 760px)')
  const widePref = hooks.useLayout(state => state.wide)
  const shown = hooks.useShown(id => id)
  const prefs = hooks.useRoster(value => value.prefs)
  // The window lands on the Main Bot whenever the main view is empty. On a phone that would
  // undo the back button at once, so the list holds the view until a row opens a Session.
  const [listing, setListing] = useState(false)
  const shellActions = useMemo(() => ({
    ...actions,
    // Like the desktop window's sidebar actions: TeamSidebar must not drive the wire
    // layout through toggleSidebar (its 0.7.0 host-collapse loop flips wide forever in
    // this shell, where there is no DSH shell sidebar to collapse).
    toggleSidebar: undefined,
    setSidebarWide: undefined,
    landOn: id => { if (!listing) actions.landOn(id) },
    openSession: id => { setListing(false); return actions.openSession(id) },
    openAgent: id => { setListing(false); return actions.openAgent(id) },
    openAgentSession: id => { setListing(false); return actions.openAgentSession(id) },
    newAgentSession: id => { setListing(false); return actions.newAgentSession(id) },
    showList: () => {
      setListing(true)
      actions.closeSession()
    },
  }), [actions, listing])
  const views = { ...hooks, actions: shellActions }
  // On a phone the list fills the screen until a conversation opens, so the sidebar keeps
  // its full form: the rail the window collapses to is too narrow to read a Bot's name.
  const wide = narrow || widePref
  useTheme(prefs)
  const closeOverlays = (error) => {
    actions.closeSettings()
    actions.closeReleaseNotes?.()
    actions.closeMemory()
    actions.closeMenu()
    actions.closePanel()
    actions.closePalette()
    actions.closeVoice()
    actions.closeShortcuts?.()
    actions.closeSignIn?.()
    actions.closeInbox?.()
    actions.closeOverlay()
    actions.reportError(error, 'overlay')
  }
  return h('div', {
    className: 'dsb-frame',
    'data-mobile': narrow ? '' : undefined,
    'data-view': narrow ? (shown ? 'chat' : 'list') : undefined,
    'data-rail': !narrow && !widePref ? '' : undefined,
  },
    h('aside', { className: 'dsb-side' },
      h('div', { className: 'dsb-band' }),
      h('div', { className: 'dsb-side-list' },
        wide ? null : h('button', { type: 'button', className: 'dsb-expand', 'aria-label': t('Expand sidebar'), title: t('Expand sidebar'), onClick: () => actions.setSidebarPref('open') }, h(BrandMark, { size: 22 })),
        h(TeamSidebar, { ...views, wide })),
      h('div', { className: 'dsb-side-foot' },
        narrow ? h('button', { type: 'button', className: 'm-switch', onClick: () => location.assign('/devices') }, t('Switch device')) : null,
        h('button', { type: 'button', className: 'dsb-settings', title: t('Settings'), onClick: () => actions.openSettings() }, h(YouAvatar)))),
    // The details panel makes room by giving `[data-bt-center]` a right margin.
    h('main', { className: 'dsb-main', 'data-bt-center': '' },
      h('div', { className: 'dsb-band' }),
      shown ? h(Fragment, { key: shown },
        narrow ? h('button', { type: 'button', className: 'm-back', 'aria-label': t('Back'), title: t('Back'), onClick: () => shellActions.showList() }, '‹') : null,
        h('div', { className: 'dsb-head' }, h(HeaderPill, { ...views, sessionId: shown, useSession: team.sessionHook(shown), PendingLearning })),
        h(Chat, { sessionId: shown, team })) : null),
    h(Contain, { onError: closeOverlays }, h(Overlays, views)),
    h(ErrorToast, views))
}
