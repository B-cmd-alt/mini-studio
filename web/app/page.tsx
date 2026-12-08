'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { Board } from './board.tsx'
import { getAccount, getChat, getFilm, getTrace, runTurn, startChat } from '../lib/api.ts'
import type { Account, ChatLine, FilmView, PendingApproval, Trace, TurnEvent } from '../lib/api.ts'

const IDEAS = [
  'A cat and a dog are best friends. One day they meet a new cat. For children, three shots.',
  'The tortoise and the hare race through the forest. The hare naps and the tortoise wins. Four shots.',
  'A paper boat sails down a rainy street and reaches the sea. Three shots, no dialogue.',
]

/** One line of "what the director is doing right now". */
interface Activity {
  id: string
  text: string
  depth: number
  state: 'running' | 'done' | 'failed'
}

/** The director sometimes marks a phrase with **asterisks**. Show it as bold instead of as asterisks. */
function Rich({ text }: { text: string }) {
  const parts = text.split(/\*\*(.+?)\*\*/g)
  return <>{parts.map((part, i) => (i % 2 === 1 ? <strong key={i}>{part}</strong> : part))}</>
}

export default function Page() {
  const [account, setAccount] = useState<Account | null>(null)
  const [runId, setRunId] = useState<string | null>(null)
  const [messages, setMessages] = useState<ChatLine[]>([])
  const [pending, setPending] = useState<PendingApproval | null>(null)
  const [film, setFilm] = useState<FilmView | null>(null)
  const [activity, setActivity] = useState<Activity[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [auto, setAuto] = useState(false)
  const [limit, setLimit] = useState(200)
  const [trace, setTrace] = useState<Trace | null>(null)
  const scroller = useRef<HTMLDivElement>(null)

  const fail = (err: unknown): void => setError(err instanceof Error ? err.message : String(err))

  const refresh = useCallback(async (id: string) => {
    const chat = await getChat(id)
    setMessages(chat.messages)
    setPending(chat.pending)
    setAuto(chat.mode === 'auto')
    if (chat.projectId) setFilm(await getFilm(chat.projectId))
    setAccount(await getAccount())
  }, [])

  // On load: the balance, and the chat named in the address if there is one.
  useEffect(() => {
    getAccount().then(setAccount).catch(fail)
    const fromHash = window.location.hash.slice(1)
    if (fromHash) {
      setRunId(fromHash)
      refresh(fromHash).catch(fail)
    }
  }, [refresh])

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' })
  }, [messages, activity, pending])

  const onEvent = useCallback((event: TurnEvent, projectId: { current: string | null }) => {
    if (event.event === 'span') {
      const { id, name, type, phase, error: failed, parentId } = event.data
      setActivity((list) =>
        phase === 'start'
          ? [...list, { id, text: name.replaceAll('_', ' '), depth: type === 'agent' || parentId !== null ? 1 : 0, state: 'running' }]
          : list.map((item) => (item.id === id ? { ...item, state: failed ? 'failed' : 'done' } : item)),
      )
    } else if (event.event === 'render') {
      if (event.data.type === 'step_started') {
        const { step } = event.data
        setActivity((list) => [...list, { id: `${step.kind}:${step.targetId}`, text: step.label, depth: 1, state: 'running' }])
      } else if (event.data.type === 'step_finished') {
        const { step, status } = event.data.result
        setActivity((list) => list.map((item) => (item.id === `${step.kind}:${step.targetId}` ? { ...item, state: status === 'done' ? 'done' : 'failed' } : item)))
        // Show each picture and clip as it lands.
        if (projectId.current) getFilm(projectId.current).then(setFilm).catch(() => {})
      }
    } else if (event.event === 'done') {
      projectId.current = event.data.projectId
    } else {
      setError(event.data.message)
    }
  }, [])

  const turn = useCallback(
    async (action: { kind: 'message'; text: string } | { kind: 'approve' } | { kind: 'decline' }) => {
      setBusy(true)
      setError(null)
      setActivity([])
      setTrace(null)
      try {
        let id = runId
        if (!id) {
          id = (await startChat({ mode: auto ? 'auto' : 'guide', autoApproveCredits: auto ? limit : 0 })).runId
          setRunId(id)
          window.location.hash = id
        }
        if (action.kind === 'message') setMessages((list) => [...list, { role: 'user', text: action.text }])
        setPending(null)
        const projectId = { current: film?.id ?? null }
        await runTurn(id, action, (event) => onEvent(event, projectId))
        await refresh(id)
        // The steps were live progress; once the reply is in, the trace button has the full record.
        setActivity([])
      } catch (err) {
        fail(err)
      } finally {
        setBusy(false)
      }
    },
    [runId, auto, limit, film, onEvent, refresh],
  )

  const submit = (event: { preventDefault(): void }): void => {
    event.preventDefault()
    const text = draft.trim()
    if (!text || busy) return
    setDraft('')
    void turn({ kind: 'message', text })
  }

  const newFilm = (): void => {
    setRunId(null)
    setMessages([])
    setPending(null)
    setFilm(null)
    setActivity([])
    setTrace(null)
    setError(null)
    history.replaceState(null, '', window.location.pathname)
  }

  return (
    <div className="app">
      <header className="top">
        <h1>Mini studio</h1>
        {account && (
          <div className="meta">
            <span className="pill strong">{account.balance} credits</span>
            <span className="pill" title="Where pictures and clips come from">{account.vendor === 'mock' ? 'mock media' : 'real media'}</span>
            <span className="pill" title="The model that plans and directs">{account.planner}</span>
          </div>
        )}
        <div className="spacer" />
        <label className={`mode ${runId ? 'locked' : ''}`} title={runId ? 'Set when the chat starts' : ''}>
          <input type="checkbox" checked={auto} disabled={runId !== null} onChange={(e) => setAuto(e.target.checked)} />
          Just make it
          {auto && (
            <>
              , up to
              <input type="number" min={0} step={10} value={limit} disabled={runId !== null} onChange={(e) => setLimit(Number(e.target.value))} />
              credits
            </>
          )}
        </label>
        <button className="ghost" onClick={newFilm} disabled={busy}>
          New film
        </button>
      </header>

      <main className="columns">
        <section className="chat" aria-label="Chat with the director">
          <div className="messages" ref={scroller}>
            {messages.length === 0 && !busy && (
              <div className="empty">
                <p>Describe a film. The director plans it, shows you the shots and the cost, and renders it when you approve.</p>
                {IDEAS.map((idea) => (
                  <button key={idea} className="idea" onClick={() => void turn({ kind: 'message', text: idea })}>
                    {idea}
                  </button>
                ))}
              </div>
            )}
            {messages.map((message, i) => (
              <div key={i} className={`message ${message.role}`}>
                {message.role === 'assistant' ? <Rich text={message.text} /> : message.text}
              </div>
            ))}
            {activity.length > 0 && (
              <ul className="activity" aria-live="polite">
                {activity.map((item) => (
                  <li key={item.id} className={item.state} style={{ paddingLeft: 12 + item.depth * 16 }}>
                    <span className="dot" />
                    {item.text}
                  </li>
                ))}
              </ul>
            )}
            {pending && !busy && (
              <div className="approval" role="group" aria-label="Approve the cost">
                <div>
                  <strong>{pending.credits} credits</strong> to render {pending.steps.length} steps, a {pending.totalSeconds}-second film.
                  {account && <span className="muted"> You have {account.balance}.</span>}
                </div>
                <details>
                  <summary>What will be made</summary>
                  <ul>
                    {pending.steps.map((step) => (
                      <li key={step}>{step}</li>
                    ))}
                  </ul>
                </details>
                <div className="actions">
                  <button className="primary" onClick={() => void turn({ kind: 'approve' })}>
                    Approve and render
                  </button>
                  <button className="ghost" onClick={() => void turn({ kind: 'decline' })}>
                    Decline
                  </button>
                </div>
              </div>
            )}
            {error && <div className="error" role="alert">{error}</div>}
          </div>

          <form className="composer" onSubmit={submit}>
            <textarea
              value={draft}
              placeholder={pending ? 'Or say what to change instead' : film ? 'Ask for a change, or say "make it"' : 'Describe your film'}
              rows={2}
              disabled={busy}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) submit(e)
              }}
            />
            <button className="primary" type="submit" disabled={busy || !draft.trim()}>
              {busy ? 'Working' : 'Send'}
            </button>
          </form>
        </section>

        <section className="board" aria-label="The film">
          <Board film={film} />
          {runId && (
            <div className="trace">
              <button
                className="ghost"
                onClick={() => (trace ? setTrace(null) : void getTrace(runId).then(setTrace).catch(fail))}
              >
                {trace ? 'Hide' : 'Show'} what the agent did
              </button>
              {trace && (
                <>
                  <p className="muted">
                    {trace.summary.llmCalls} model calls, {trace.summary.toolCalls} tool calls, {trace.summary.errors} errors,{' '}
                    {trace.summary.inputTokens + trace.summary.outputTokens} tokens, ${trace.summary.costUsd.toFixed(4)},{' '}
                    {(trace.summary.durationMs / 1000).toFixed(1)}s
                  </p>
                  <pre>{trace.text}</pre>
                </>
              )}
            </div>
          )}
        </section>
      </main>
    </div>
  )
}
