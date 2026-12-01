// The narrow-screen shell: the same team views the plugin shows in DSH, laid out for a
// phone. It talks to the relay's api/bot and api/bot/feed, which the relay answers from the
// desktop connector.
import { createElement as h } from 'react'
import { createRoot } from 'react-dom/client'
import { AGENT_CARDS_CSS } from '../../ds-bot/src/client/agent-cards.js'
import { AGENT_PRESET_CSS } from '../../ds-bot/src/client/agent-preset-menu.js'
import { AVATAR_LIBRARY_CSS } from '../../ds-bot/src/client/avatar-library.js'
import { BOT_SETTINGS_CSS } from '../../ds-bot/src/client/bot-settings.js'
import { TASKS_CSS } from '../../ds-bot/src/client/bot-tasks.js'
import { BROWSER_CSS } from '../../ds-bot/src/client/browser-pane.js'
import { CHANGES_CSS } from '../../ds-bot/src/client/changes-card.js'
import { COMPUTER_CSS } from '../../ds-bot/src/client/computer.js'
import { CONNECTOR_CSS } from '../../ds-bot/src/client/connectors.js'
import { FEEDBACK_CSS } from '../../ds-bot/src/client/feedback.js'
import { FOLDER_CSS } from '../../ds-bot/src/client/folder-menu.js'
import { GOAL_CSS } from '../../ds-bot/src/client/goal.js'
import { GROUP_SETTINGS_CSS } from '../../ds-bot/src/client/group-settings.js'
import { HANDOFF_CSS } from '../../ds-bot/src/client/handoff-card.js'
import { ensureLocale, installLocale } from '../../ds-bot/src/client/i18n.js'
import { LEARNING_CSS } from '../../ds-bot/src/client/learning-card.js'
import { MEMBER_CSS } from '../../ds-bot/src/client/member-status.js'
import { MODEL_CSS } from '../../ds-bot/src/client/model-menu.js'
import { installMotionRest } from '../../ds-bot/src/client/motion-rest.js'
import { OPENING_CSS } from '../../ds-bot/src/client/opening.js'
import { PASTE_CSS } from '../../ds-bot/src/client/paste-card.js'
import { PERMISSION_CSS } from '../../ds-bot/src/client/permission-picker.js'
import { PRIVACY_CSS } from '../../ds-bot/src/client/privacy-page.js'
import { QUEUE_CSS } from '../../ds-bot/src/client/queue-dock.js'
import { SCHEDULE_CSS } from '../../ds-bot/src/client/schedules.js'
import { SECRET_CSS } from '../../ds-bot/src/client/secret-card.js'
import { SETTINGS_SHELL_CSS } from '../../ds-bot/src/client/settings-shell.js'
import { SIDE_CSS } from '../../ds-bot/src/client/side-chat.js'
import { RETURN_CSS, SIDEBAR_CSS } from '../../ds-bot/src/client/sidebar.js'
import { INBOX_CSS } from '../../ds-bot/src/client/inbox.js'
import { CONVERSATION_CSS, SHELL_CSS, installStyles } from '../../ds-bot/src/client/styles.js'
import { TASK_CSS } from '../../ds-bot/src/client/task-board.js'
import { ANNOTATION_CSS } from '../../ds-bot/src/client/text-annotation.js'
import { TURN_ERROR_CSS } from '../../ds-bot/src/client/turn-error.js'
import { USER_MESSAGE_CSS } from '../../ds-bot/src/client/user-message.js'
import { WIDGET_CSS } from '../../ds-bot/src/client/widget-cell.js'
import { createLocale } from '../../app/ui/src/locale.js'
import { registerMathStyleLoader } from '../../app/ui/src/math-render.js'
import { paintMode } from '../../app/ui/src/mode.js'
import '../../app/ui/src/app.css'
import '../../app/ui/src/composer-classic.css'
import '../../app/ui/src/message-parity.css'
import { App } from './app.js'
import './mobile.css'

registerMathStyleLoader(() => import('katex/dist/katex.min.css'))

const locale = createLocale(navigator.language)
installLocale(locale)
installMotionRest()
document.documentElement.lang = locale.getLocale().active

// The Bot views' own stylesheets, the same ones the plugin puts in DSH.
for (const [tag, text] of [
  ['shell', SHELL_CSS], ['settings-shell', SETTINGS_SHELL_CSS], ['sidebar', SIDEBAR_CSS + RETURN_CSS + INBOX_CSS],
  ['conversation', CONVERSATION_CSS + PASTE_CSS + OPENING_CSS + USER_MESSAGE_CSS + WIDGET_CSS + CHANGES_CSS + HANDOFF_CSS + TURN_ERROR_CSS + QUEUE_CSS + ANNOTATION_CSS],
  ['secrets', SECRET_CSS], ['connectors', CONNECTOR_CSS],
  ['models', MODEL_CSS + FOLDER_CSS + PERMISSION_CSS + BOT_SETTINGS_CSS + AGENT_CARDS_CSS + AGENT_PRESET_CSS + AVATAR_LIBRARY_CSS + GROUP_SETTINGS_CSS],
  ['panel', BROWSER_CSS + COMPUTER_CSS + SIDE_CSS + GOAL_CSS + TASK_CSS + TASKS_CSS + LEARNING_CSS],
  ['schedules', SCHEDULE_CSS],
  ['feedback', FEEDBACK_CSS], ['privacy', PRIVACY_CSS], ['members', MEMBER_CSS],
]) installStyles(text, tag)

// Match the desktop shell's light/dark paint before mount.
paintMode(undefined)

const initialLang = locale.getLocale().active
const root = createRoot(document.getElementById('root'))
void ensureLocale(initialLang).catch(() => undefined).finally(() => {
  document.documentElement.lang = locale.getLocale().active
  root.render(h(App))
})
