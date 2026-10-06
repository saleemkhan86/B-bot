'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

// ── Types ─────────────────────────────────────────────────────────────────
interface Message {
  id: string;          // local client-side UUID (for React keys)
  dbId?: string;       // server-side DB row id (returned by /api/chat)
  sender: 'user' | 'bot';
  text: string;
}

interface BotConfig {
  name: string;
  primary_color: string;
  bubble_color: string;
  container_background?: string;
  logo_url?: string | null;
  remove_branding: boolean;
}

// ── Helpers ───────────────────────────────────────────────────────────────
function generateId(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

// ── Tell the parent page to close the iframe ─────────────────────────────
function notifyParentClose() {
  try {
    if (typeof window !== 'undefined' && window.parent && window.parent !== window) {
      window.parent.postMessage({ type: 'BBOT_TOGGLE', isOpen: false }, '*');
    }
  } catch {
    // cross-origin — safe to ignore
  }
}

export default function EmbedPageClient({ botId }: { botId: string }) {
  // ── Resolve active bot ID ───────────────────────────────────────────────
  let activeBotId = botId;
  if (typeof window !== 'undefined') {
    const urlParams = new URLSearchParams(window.location.search);
    const queryBotId = urlParams.get('botId');
    if (queryBotId) {
      activeBotId = queryBotId;
    } else {
      const isFallback =
        window.location.pathname === '/embed/' ||
        window.location.pathname.includes('fallback.html') ||
        botId === 'fallback' ||
        !botId;
      if (isFallback) {
        const parts = window.location.pathname.split('/');
        const last  = parts[parts.length - 1];
        if (last && last !== 'embed' && last !== 'fallback' && !last.includes('fallback.html')) {
          activeBotId = decodeURIComponent(last);
        }
      }
    }
  }

  // ── State ──────────────────────────────────────────────────────────────
  const [config, setConfig] = useState<BotConfig>({
    name: '',
    primary_color: '#6366f1',
    bubble_color: '#f3f4f6',
    container_background: '#ffffff',
    logo_url: null,
    remove_branding: false,
  });
  const [configReady, setConfigReady] = useState(false);

  const [sessionId] = useState<string>(() => {
    if (typeof window === 'undefined') return generateId();
    try {
      const stored = sessionStorage.getItem('bbot_session_id');
      if (stored) return stored;
      const fresh = generateId();
      sessionStorage.setItem('bbot_session_id', fresh);
      return fresh;
    } catch {
      return generateId();
    }
  });

  const [messages, setMessages] = useState<Message[]>([
    { id: 'init', sender: 'bot', text: 'Hello! How can I help you today?' },
  ]);
  // Parallel array of {role, content} kept in sync — sent to /api/chat for multi-turn memory
  const [conversationHistory, setConversationHistory] = useState<{ role: 'user' | 'assistant'; content: string }[]>([]);
  const [inputText, setInputText]   = useState('');
  const [isSending, setIsSending]   = useState(false);
  const [isTyping,  setIsTyping]    = useState(false);
  const [leadCaptured, setLeadCaptured] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    try {
      return sessionStorage.getItem('bbot_lead_captured') === 'true';
    } catch {
      return false;
    }
  });
  // Tracks per-message feedback: 'up' | 'down' | 'pending'
  const [messageFeedback, setMessageFeedback] = useState<Record<string, 'up' | 'down' | 'pending'>>({});

  const messagesEndRef     = useRef<HTMLDivElement>(null);
  const inputRef           = useRef<HTMLInputElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  // ── Pre-fetch config on mount ─────────────────────────────────────────
  // Runs immediately so config is ready by the time the user types.
  useEffect(() => {
    if (!activeBotId || activeBotId === 'fallback') {
      setConfig((p) => ({ ...p, name: p.name || 'Assistant' }));
      setConfigReady(true);
      return;
    }
    fetch(`/api/bots/${activeBotId}/config?t=${Date.now()}`)
      .then((r) => r.json())
      .then((data) => {
        if (data && !data.error) {
          setConfig((p) => ({
            ...p,
            ...data,
            name: data.name?.trim() || 'Assistant',
          }));
        } else {
          setConfig((p) => ({ ...p, name: p.name || 'Assistant' }));
        }
      })
      .catch(() => setConfig((p) => ({ ...p, name: p.name || 'Assistant' })))
      .finally(() => setConfigReady(true));
  }, [activeBotId]);

  // Auto-scroll to latest message
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isTyping]);

  // Focus input once config is ready
  useEffect(() => {
    if (configReady) setTimeout(() => inputRef.current?.focus(), 80);
  }, [configReady]);

  // ── Send message ──────────────────────────────────────────────────────
  const sendMessage = useCallback(async () => {
    const text = inputText.trim();
    if (!text || isSending) return;

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setMessages((p) => [
        ...p,
        { id: generateId(), sender: 'user', text },
        { id: generateId(), sender: 'bot',  text: 'You appear to be offline. Please check your connection.' },
      ]);
      setInputText('');
      return;
    }

    // Intercept lead/handoff creation if not captured yet
    const emailRegex = /([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/i;
    const emailMatch = text.match(emailRegex);
    const hasEmail = !!emailMatch;
    const requestsHuman = /human|support|transfer|representative|live|agent|person/i.test(text);

    if (!leadCaptured && (hasEmail || requestsHuman)) {
      const email = emailMatch ? emailMatch[1] : null;
      let name = null;
      const nameMatch = text.match(/(?:name is|i am|call me)\s+([a-zA-Z\s]{2,30})/i);
      if (nameMatch) {
        name = nameMatch[1].trim();
      }

      setIsSending(true);
      setMessages((p) => [...p, { id: generateId(), sender: 'user', text }]);
      setInputText('');
      setIsTyping(true);

      try {
        await fetch('/api/chat/lead', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            botId: activeBotId,
            sessionId,
            email,
            name,
            user_query: text,
          }),
        });

        setLeadCaptured(true);
        try {
          sessionStorage.setItem('bbot_lead_captured', 'true');
        } catch {}

        setIsTyping(false);
        setMessages((p) => [
          ...p,
          {
            id: generateId(),
            sender: 'bot',
            text: 'Thank you! Our support team has received your query and will reach out shortly.',
          },
        ]);
      } catch (err) {
        setIsTyping(false);
        console.error('Failed to save lead:', err);
      } finally {
        setIsSending(false);
      }
      return;
    }

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setIsSending(true);
    setMessages((p) => [...p, { id: generateId(), sender: 'user', text }]);
    setInputText('');
    setIsTyping(true);

    // Build updated history including the new user message
    const updatedHistory: { role: 'user' | 'assistant'; content: string }[] = [
      ...conversationHistory,
      { role: 'user', content: text },
    ];

    try {
      const res  = await fetch('/api/chat', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({
          botId: activeBotId,
          sessionId,
          message: text,        // scalar fallback for older servers
          messages: updatedHistory, // full multi-turn history
          leadCaptured,
        }),
        signal:  controller.signal,
      });
      const data = await res.json();
      setIsTyping(false);

      if (res.ok) {
        const botText = data.response || data.message || data.text
          || "I didn't receive a valid response from the server.";
        const botMsgId = generateId();
        setMessages((p) => [...p, { id: botMsgId, dbId: data.messageId, sender: 'bot', text: botText }]);
        // Append both turns to conversation history so the next request has full context
        setConversationHistory([
          ...updatedHistory,
          { role: 'assistant', content: botText },
        ]);
      } else if (res.status === 429) {
        setMessages((p) => [...p, {
          id: generateId(), sender: 'bot',
          text: 'Please slow down — wait a moment before sending another message.',
        }]);
      } else {
        setMessages((p) => [...p, {
          id: generateId(), sender: 'bot',
          text: 'Sorry, there was an error processing your request.',
        }]);
      }
    } catch (err: unknown) {
      setIsTyping(false);
      if (err instanceof Error && err.name === 'AbortError') return;
      setMessages((p) => [...p, {
        id: generateId(), sender: 'bot',
        text: 'Network error. Please check your connection and try again.',
      }]);
    } finally {
      abortControllerRef.current = null;
      setIsSending(false);
    }
  }, [inputText, isSending, activeBotId, sessionId, leadCaptured, conversationHistory]);

  // ── Send feedback (👍 / 👎) ───────────────────────────────────────────────
  const sendFeedback = useCallback(async (msg: Message, rating: 'up' | 'down') => {
    const localId = msg.id;
    // Optimistic update
    setMessageFeedback((prev) => ({ ...prev, [localId]: 'pending' }));
    try {
      await fetch('/api/chat/feedback', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messageId: msg.dbId || localId,
          sessionId,
          botId: activeBotId,
          rating,
        }),
      });
      setMessageFeedback((prev) => ({ ...prev, [localId]: rating }));
    } catch {
      // Non-fatal: revert optimistic state
      setMessageFeedback((prev) => {
        const next = { ...prev };
        delete next[localId];
        return next;
      });
    }
  }, [sessionId, activeBotId]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) sendMessage();
  };

  // ── Derived theme values ──────────────────────────────────────────────
  const primaryColor = config.primary_color       || '#6366f1';
  const bubbleColor  = config.bubble_color        || '#f3f4f6';
  const containerBg  = config.container_background || '#ffffff';

  // Readable bubble text: light bg → dark text, dark bg → light text
  const bubbleTextColor = (() => {
    const hex = bubbleColor.replace('#', '');
    if (hex.length !== 6) return '#1e293b';
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    return (0.299 * r + 0.587 * g + 0.114 * b) > 128 ? '#1e293b' : '#f1f5f9';
  })();

  // ── Render ────────────────────────────────────────────────────────────
  // The iframe is always full-height and the chat panel is always visible.
  // There is NO launcher button, NO isOpen toggle, and NO opacity/transform
  // animation here — all show/hide logic is owned by widget.js in the
  // parent page. Keeping it here was causing the double-launcher glitch.
  return (
    <>
      <style>{`
        *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

        html, body {
          width: 100%; height: 100%;
          overflow: hidden; background: transparent;
          font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI',
                       Roboto, Helvetica, Arial, sans-serif;
        }

        /* ── Full-height chat container ─────────────────────────────────── */
        #bb-chat {
          width: 100%; height: 100%;
          display: flex; flex-direction: column;
          background: ${containerBg};
          overflow: hidden;
        }

        /* ── Header ──────────────────────────────────────────────────────── */
        #bb-header {
          background: ${primaryColor}; color: white;
          padding: 14px 18px; font-weight: 600; font-size: 1rem;
          display: flex; align-items: center; gap: 10px;
          box-shadow: 0 2px 8px rgba(0,0,0,0.12);
          flex-shrink: 0;
        }
        .bb-avatar {
          width: 28px; height: 28px; border-radius: 50%;
          object-fit: cover; border: 1.5px solid rgba(255,255,255,0.7);
          flex-shrink: 0;
        }
        .bb-dot {
          width: 9px; height: 9px; background: #22c55e; border-radius: 50%;
          border: 2px solid rgba(255,255,255,0.8); flex-shrink: 0;
        }
        .bb-title {
          flex: 1; min-width: 0; white-space: nowrap;
          overflow: hidden; text-overflow: ellipsis;
        }
        .bb-subtitle {
          font-size: 0.7rem; opacity: 0.75; font-weight: 400; margin-top: 1px;
        }
        /* Close button — tells the parent frame to hide the iframe */
        #bb-close {
          background: rgba(255,255,255,0.15); border: none; outline: none;
          color: white; width: 30px; height: 30px; border-radius: 50%;
          cursor: pointer; display: flex; align-items: center; justify-content: center;
          transition: background 0.2s ease, transform 0.2s ease; flex-shrink: 0;
        }
        #bb-close:hover  { background: rgba(255,255,255,0.28); transform: scale(1.06); }
        #bb-close:active { transform: scale(0.94); }
        #bb-close svg    { width: 16px; height: 16px; fill: white; }

        /* ── Messages ─────────────────────────────────────────────────────── */
        #bb-messages {
          flex: 1; padding: 18px; overflow-y: auto;
          display: flex; flex-direction: column; gap: 10px;
          background: ${containerBg}; scroll-behavior: smooth;
        }
        #bb-messages::-webkit-scrollbar { width: 4px; }
        #bb-messages::-webkit-scrollbar-thumb {
          background: rgba(0,0,0,0.12); border-radius: 4px;
        }

        .bb-msg-wrapper {
          display: flex; flex-direction: column;
          align-items: flex-start;
        }
        .bb-msg-wrapper.user { align-items: flex-end; }

        .bb-msg {
          max-width: 80%; padding: 11px 15px;
          border-radius: 18px; font-size: 0.9rem; line-height: 1.55;
          word-break: break-word;
        }
        .bb-msg.user {
          align-self: flex-end;
          background: ${primaryColor}; color: white;
          border-bottom-right-radius: 4px;
          box-shadow: 0 3px 10px ${primaryColor}33;
          animation: bb-fadein 0.18s ease both;
        }
        .bb-msg.bot {
          align-self: flex-start;
          background: ${bubbleColor}; color: ${bubbleTextColor};
          border-bottom-left-radius: 4px;
          border: 1px solid rgba(0,0,0,0.06);
          box-shadow: 0 2px 5px rgba(0,0,0,0.04);
          animation: bb-fadein 0.18s ease both;
        }

        /* ── Markdown inside bot messages ──────────────────────────────── */
        .bb-msg.bot p { margin: 0 0 0.5em 0; }
        .bb-msg.bot p:last-child { margin-bottom: 0; }
        .bb-msg.bot ul, .bb-msg.bot ol {
          margin: 0.4em 0; padding-left: 1.3em;
        }
        .bb-msg.bot li { margin: 0.15em 0; }
        .bb-msg.bot li > p { margin: 0; }
        .bb-msg.bot strong { font-weight: 600; }
        .bb-msg.bot em { font-style: italic; }
        .bb-msg.bot code {
          background: rgba(0,0,0,0.08); padding: 1px 5px;
          border-radius: 4px; font-size: 0.82em;
          font-family: 'SF Mono', 'Fira Code', 'Consolas', monospace;
        }
        .bb-msg.bot pre {
          background: rgba(0,0,0,0.08); padding: 10px 12px;
          border-radius: 8px; overflow-x: auto;
          margin: 0.5em 0; font-size: 0.82em;
        }
        .bb-msg.bot pre code {
          background: none; padding: 0; border-radius: 0;
        }
        .bb-msg.bot h1, .bb-msg.bot h2, .bb-msg.bot h3 {
          margin: 0.6em 0 0.3em 0; font-weight: 600; line-height: 1.3;
        }
        .bb-msg.bot h1 { font-size: 1.1em; }
        .bb-msg.bot h2 { font-size: 1.02em; }
        .bb-msg.bot h3 { font-size: 0.95em; }
        .bb-msg.bot table {
          border-collapse: collapse; margin: 0.5em 0;
          font-size: 0.82em; width: 100%;
        }
        .bb-msg.bot th, .bb-msg.bot td {
          border: 1px solid rgba(0,0,0,0.12);
          padding: 4px 8px; text-align: left;
        }
        .bb-msg.bot th { background: rgba(0,0,0,0.06); font-weight: 600; }
        .bb-msg.bot a {
          color: ${primaryColor}; text-decoration: underline;
        }
        .bb-msg.bot blockquote {
          border-left: 3px solid rgba(0,0,0,0.15);
          margin: 0.4em 0; padding: 2px 10px;
          color: inherit; opacity: 0.85;
        }

        /* ── Feedback buttons ────────────────────────────────────────────── */
        .bb-feedback {
          display: flex; gap: 4px; margin-top: 4px; margin-left: 2px;
          animation: bb-fadein 0.2s ease both;
        }
        .bb-fb-btn {
          background: none; border: 1px solid rgba(0,0,0,0.1);
          border-radius: 20px; padding: 2px 8px; font-size: 0.75rem;
          cursor: pointer; color: #71717a;
          display: flex; align-items: center; gap: 3px;
          transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
        }
        .bb-fb-btn:hover:not(:disabled) {
          background: rgba(0,0,0,0.06); border-color: rgba(0,0,0,0.2);
        }
        .bb-fb-btn.active-up   { background: #dcfce7; border-color: #22c55e; color: #15803d; }
        .bb-fb-btn.active-down { background: #fee2e2; border-color: #ef4444; color: #b91c1c; }
        .bb-fb-btn:disabled { opacity: 0.5; cursor: default; }

        /* ── Loading skeleton ────────────────────────────────────────────── */
        .bb-skeleton {
          flex: 1; display: flex; flex-direction: column;
          align-items: center; justify-content: center;
          gap: 14px; padding: 24px; background: ${containerBg};
        }
        .bb-spinner {
          width: 32px; height: 32px;
          border: 3px solid rgba(0,0,0,0.08);
          border-top-color: ${primaryColor};
          border-radius: 50%;
          animation: bb-spin 0.75s linear infinite;
        }
        .bb-skel-line {
          height: 10px; border-radius: 6px;
          background: rgba(0,0,0,0.07);
          animation: bb-pulse 1.4s ease-in-out infinite;
        }
        @keyframes bb-spin  { to { transform: rotate(360deg); } }
        @keyframes bb-pulse {
          0%, 100% { opacity: 0.4; }
          50%       { opacity: 0.9; }
        }

        /* ── Typing indicator ─────────────────────────────────────────────── */
        .bb-typing {
          align-self: flex-start;
          background: ${bubbleColor};
          padding: 11px 15px; border-radius: 18px; border-bottom-left-radius: 4px;
          display: flex; gap: 5px; align-items: center;
          animation: bb-fadein 0.18s ease both;
        }
        .bb-typing-dot {
          width: 6px; height: 6px; background: #94a3b8; border-radius: 50%;
          animation: bb-bounce 1.4s infinite ease-in-out both;
        }
        .bb-typing-dot:nth-child(1) { animation-delay: -0.32s; }
        .bb-typing-dot:nth-child(2) { animation-delay: -0.16s; }
        @keyframes bb-bounce {
          0%, 80%, 100% { transform: scale(0); }
          40%           { transform: scale(1); }
        }
        @keyframes bb-fadein {
          from { opacity: 0; transform: translateY(5px); }
          to   { opacity: 1; transform: none; }
        }

        /* ── Branding ─────────────────────────────────────────────────────── */
        .bb-branding {
          text-align: center; font-size: 0.7rem; color: #71717a;
          padding: 3px 0; background: ${containerBg}; flex-shrink: 0;
        }

        /* ── Input tray — dark themed ────────────────────────────────────── */
        #bb-tray {
          padding: 12px 14px; flex-shrink: 0;
          background: #18181b;
          border-top: 1px solid rgba(255,255,255,0.06);
          display: flex; gap: 10px; align-items: center;
        }
        #bb-input {
          flex: 1; padding: 10px 16px;
          background: #27272a; color: #f4f4f5;
          border: 1.5px solid rgba(255,255,255,0.1);
          border-radius: 22px; outline: none;
          font-size: 0.88rem; font-family: inherit;
          transition: border-color 0.2s ease, box-shadow 0.2s ease;
        }
        #bb-input::placeholder { color: #71717a; }
        #bb-input:focus {
          border-color: ${primaryColor};
          box-shadow: 0 0 0 3px ${primaryColor}33;
        }
        #bb-input:disabled { opacity: 0.5; cursor: not-allowed; }

        #bb-send {
          background: ${primaryColor}; color: white;
          border: none; outline: none;
          width: 40px; height: 40px; border-radius: 50%;
          display: flex; justify-content: center; align-items: center;
          cursor: pointer; flex-shrink: 0;
          transition: transform 0.2s ease, box-shadow 0.2s ease;
          box-shadow: 0 2px 8px ${primaryColor}44;
        }
        #bb-send:hover  { transform: scale(1.06); }
        #bb-send:active { transform: scale(0.94); }
        #bb-send:disabled {
          background: #3f3f46; cursor: not-allowed;
          transform: none; box-shadow: none;
        }
        #bb-send svg { width: 17px; height: 17px; fill: currentColor; margin-left: 2px; }
      `}</style>

      {/*
       * The chat panel is ALWAYS rendered at full width/height.
       * widget.js in the parent page owns show/hide of the iframe itself —
       * there is no launcher FAB, no isOpen state, and no opacity toggle here.
       * The close button only signals the parent to hide the iframe.
       */}
      <div id="bb-chat" role="dialog" aria-label="Chat window" aria-modal="true">

        {/* Header */}
        <div id="bb-header">
          {config.logo_url
            ? <img src={config.logo_url} alt="Bot avatar" className="bb-avatar" />
            : <div className="bb-dot" aria-hidden="true" />
          }
          <div className="bb-title">
            {configReady ? (config.name || 'Assistant') : ''}
            {configReady && (
              <div className="bb-subtitle">Online · typically replies instantly</div>
            )}
          </div>
          {/* Clicking close notifies the parent frame to hide the iframe */}
          <button
            id="bb-close"
            aria-label="Close chat"
            onClick={notifyParentClose}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" />
            </svg>
          </button>
        </div>

        {/* Body — skeleton until config resolves */}
        {!configReady ? (
          <div className="bb-skeleton" aria-busy="true" aria-label="Loading chat">
            <div className="bb-spinner" />
            <div className="bb-skel-line" style={{ width: '60%' }} />
            <div className="bb-skel-line" style={{ width: '42%' }} />
          </div>
        ) : (
          <div id="bb-messages" aria-live="polite" aria-label="Chat messages">
            {messages.map((msg) => {
              const fb = messageFeedback[msg.id];
              const isPending = fb === 'pending';
              return (
                <div key={msg.id} className={`bb-msg-wrapper ${msg.sender}`}>
                  <div className={`bb-msg ${msg.sender}`}>
                    {msg.sender === 'bot' ? (
                      <ReactMarkdown remarkPlugins={[remarkGfm]}>
                        {msg.text}
                      </ReactMarkdown>
                    ) : (
                      msg.text
                    )}
                  </div>
                  {/* Feedback buttons — only on bot messages, not the initial greeting */}
                  {msg.sender === 'bot' && msg.id !== 'init' && (
                    <div className="bb-feedback" role="group" aria-label="Rate this response">
                      <button
                        className={`bb-fb-btn${fb === 'up' ? ' active-up' : ''}`}
                        onClick={() => !fb && sendFeedback(msg, 'up')}
                        disabled={!!fb || isPending}
                        aria-label="Thumbs up"
                        title="Helpful"
                      >
                        👍
                      </button>
                      <button
                        className={`bb-fb-btn${fb === 'down' ? ' active-down' : ''}`}
                        onClick={() => !fb && sendFeedback(msg, 'down')}
                        disabled={!!fb || isPending}
                        aria-label="Thumbs down"
                        title="Not helpful"
                      >
                        👎
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
            {isTyping && (
              <div className="bb-typing" aria-label="Bot is typing">
                <div className="bb-typing-dot" />
                <div className="bb-typing-dot" />
                <div className="bb-typing-dot" />
              </div>
            )}
            <div ref={messagesEndRef} />
          </div>
        )}

        {!config.remove_branding && configReady && (
          <div className="bb-branding">
            <a
              href="https://fawzbot11.netlify.app/"
              target="_blank"
              rel="noopener noreferrer"
              style={{ color: '#52525b', textDecoration: 'none', fontSize: '11px' }}
            >
              Powered by B.bot
            </a>
          </div>
        )}

        {/* Input tray */}
        <div id="bb-tray">
          <input
            ref={inputRef}
            id="bb-input"
            type="text"
            placeholder={configReady ? 'Type a message…' : 'Loading…'}
            autoComplete="off"
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={isSending || !configReady}
            aria-label="Chat message input"
          />
          <button
            id="bb-send"
            aria-label="Send message"
            onClick={sendMessage}
            disabled={isSending || !inputText.trim() || !configReady}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z" />
            </svg>
          </button>
        </div>
      </div>
    </>
  );
}
