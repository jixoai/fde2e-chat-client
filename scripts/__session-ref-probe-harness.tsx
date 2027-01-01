/**
 * Probe-only harness for session-ref Chrome rendering segment:
 * renders real AssistantMessage (via Markdown/ReplyArea) and UserMessage with a
 * minimal zustand store seeded with fake sessions, so the probe can verify chip
 * rendering, selectSession activation and light/dark contrast without network.
 */
import { createRoot } from 'react-dom/client'
import '../src/app/theme.css'
import '../src/app/global.css'
import { setupTheme } from '../src/app/theme.js'
import { AssistantMessage } from '../src/components/messages/AssistantMessage.js'
import { UserMessage } from '../src/components/messages/UserMessage.js'
import { SessionRefChip } from '../src/components/markdown/SessionRefChip.js'
import { useChatStore, selectSession } from '../src/services/chat/store.js'
import { setThemePreference } from '../src/services/settings.js'
import * as db from '../src/services/chat/db.js'
import type {
  AssistantMessage as AssistantMessageType,
  UserMessage as UserMessageType,
} from '../src/services/chat/types.js'

// 探针：固定浅色（避免 headless Chrome 默认深浅色影响对比度断言）
setThemePreference('light')
setupTheme()

const SESSIONS = [
  { id: 'abc-123', title: '周报计划', createdAt: 1, updatedAt: 3 },
  {
    id: 'long-1',
    title: '一个非常非常长的会话标题用来验证溢出省略与最大宽度截断是否正常工作',
    createdAt: 1,
    updatedAt: 2,
  },
  { id: 'target-1', title: '目标会话', createdAt: 1, updatedAt: 1 },
]

const ASSISTANT: AssistantMessageType = {
  id: 'a-1',
  role: 'assistant',
  createdAt: 2,
  model: 'mock-model',
  thinking: true,
  prefix: false,
  status: 'done',
  blocks: [
    {
      type: 'thinking',
      thinking: '先想想 [#目标会话](#target-1) 的历史',
      startedAt: 1,
      endedAt: 2,
    },
    {
      type: 'text',
      text: '已为你整理如下，请参考 [#周报计划](#abc-123) 和 [#目标会话](#target-1)，以及不存在的 [#已删除会话](#gone-1)。',
    },
  ],
}

const USER: UserMessageType = {
  id: 'u-1',
  role: 'user',
  createdAt: 1,
  files: [],
  content:
    '请看 [#周报计划](#abc-123) 的第一行\n第二行保持换行与 [#long-1](#long-1)，未知 [#无此会话](#nope) 回退文本',
}

// 恶意/畸形数字实体文本（渲染期不得抛异常；此前为白屏 P1 回归）
const USER_BAD_ENTITY: UserMessageType = {
  id: 'u-2',
  role: 'user',
  createdAt: 1,
  files: [],
  content: '看 [#x&#99999999;y](#abc-123) 与 [#a&#1114112;b](#target-1) 以及 [#c&#0;d](#nope) 完',
}

const store = useChatStore
const seed = (async () => {
  for (const summary of SESSIONS) {
    await db.saveSession({
      id: summary.id,
      title: summary.title,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
      messages: [],
      rootMessageId: null,
      leafMessageId: null,
      lastSeq: 0,
      totalMessages: 0,
    })
  }
  store.setState({ sessions: SESSIONS })
})()
void seed
store.setState({
  ready: true,
  sessions: SESSIONS,
  activeId: null,
  sessionCache: {},
  sessionLoadErrors: {},
  sessionSaveErrors: {},
  streaming: {},
  unreadSessions: {},
  sessionErrors: {},
  waitingInputSessions: {},
})

const App = () => {
  return (
    <div style={{ padding: 24, maxWidth: 840, margin: '0 auto' }} data-testid="probe-root">
      <div data-testid="probe-session-chip">
        <SessionRefChip sessionId="target-1" title="目标会话" />
      </div>
      <div data-testid="probe-assistant">
        <AssistantMessage
          sessionId="cur-1"
          message={ASSISTANT}
          isLast
          streaming={false}
          busy={false}
          versions={{ ids: [], index: -1 }}
          onSelectVersion={() => {}}
        />
      </div>
      <div data-testid="probe-user">
        <UserMessage
          sessionId="cur-1"
          message={USER}
          isFirst
          isLast
          busy={false}
          versions={{ ids: [], index: -1 }}
          onSelectVersion={() => {}}
        />
      </div>
      <div data-testid="probe-user-bad-entity">
        <UserMessage
          sessionId="cur-1"
          message={USER_BAD_ENTITY}
          isFirst={false}
          isLast
          busy={false}
          versions={{ ids: [], index: -1 }}
          onSelectVersion={() => {}}
        />
      </div>
      <div data-testid="probe-active-id">{store.getState().activeId ?? ''}</div>
      <div data-testid="probe-select">
        <button
          type="button"
          onClick={() => {
            selectSession('target-1')
          }}
        >
          select target
        </button>
      </div>
    </div>
  )
}

const rootEl = document.getElementById('root')
const root = createRoot(rootEl)
root.render(<App />)

// 让探针可读取 store 选中结果
const sync = () => {
  const el = document.querySelector('[data-testid="probe-active-id"]')
  if (el) {
    el.textContent = store.getState().activeId ?? ''
  }
}
store.subscribe(sync)
sync()

globalThis.__SESSION_REF_PROBE__ = { store, setTheme: setThemePreference }
