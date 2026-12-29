/**
 * Probe-only in-memory replacement for src/services/chat/db.ts.
 * Exports the same surface so chat store persistence works without IndexedDB in Node.
 */
import type { Session, SessionSummary } from '../src/services/chat/types.js'
import { toSessionSummary } from '../src/services/chat/types.js'

export type StoredFile = { id: string; blob: Blob }

const sessions = new Map<string, Session>()
const summaries = new Map<string, SessionSummary & { fileIds: string[] }>()
const files = new Map<string, StoredFile>()

export const loadSessionSummaries = async (): Promise<SessionSummary[]> =>
  [...summaries.values()].map(toSessionSummary)

export const loadSession = async (id: string): Promise<Session | undefined> =>
  sessions.get(id)

export const saveSession = async (session: Session, _files: StoredFile[] = []): Promise<void> => {
  sessions.set(session.id, session)
  summaries.set(session.id, {
    ...toSessionSummary(session),
    fileIds: [...new Set(session.messages.flatMap((m) => (m.role === 'user' ? m.files.map((f) => f.id) : [])))],
  })
}

export const renameSession = async (id: string, title: string): Promise<void> => {
  const session = sessions.get(id)
  if (session) {
    session.title = title
    await saveSession(session)
  }
}

export const deleteSession = async (sessionId: string): Promise<void> => {
  sessions.delete(sessionId)
  summaries.delete(sessionId)
}

export const saveFiles = async (list: StoredFile[]): Promise<void> => {
  for (const file of list) {
    files.set(file.id, file)
  }
}

export const loadFile = async (id: string): Promise<Blob | undefined> => files.get(id)?.blob

export const clearStaging = async (): Promise<void> => {}
export const addStagingSessions = async (_sessions: Session[]): Promise<void> => {}
export const saveStagingFiles = async (_files: StoredFile[]): Promise<void> => {}
export const updateStagingFileTypes = async (
  _types: ReadonlyMap<string, string>,
  _sessionIds: ReadonlySet<string>
): Promise<void> => {}
export const commitStaging = async (): Promise<SessionSummary[]> => []

export const reportStorageError = (_action: string) => (error: unknown) => {
  throw error
}

/** test helper: reset in-memory store between scenarios */
export const __reset = () => {
  sessions.clear()
  summaries.clear()
  files.clear()
}
