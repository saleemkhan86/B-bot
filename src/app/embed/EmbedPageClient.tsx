'use client';

import { useState, useEffect, useRef, useCallback } from 'react';

// ── Types ────────────────────────────────────────────────────────────────────
interface Message {
  id: string;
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

// ── Helpers ──────────────────────────────────────────────────────────────────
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

export default function EmbedPageClient({ botId }: { botId: string }) {
  // ── Resolve active bot ID ─────────────────────────────────────────────────
  let activeBotId = botId;
  if (typeof window !== 'undefined') {
    const urlParams = new URLSearchParams(window.location.search);
    const queryBotId = urlParams.get('botId');
    if (queryBotId) {
      activeBotId = queryBotId;
    } else {
      const isFallbackPath =
        window.location.pathname === '/embed/' ||
        window.location.pathname.includes('fallback.html') ||
        botId === 'fallback' ||
        !botId;

      if (isFallbackPath) {
        const pathParts = window.location.pathname.split('/');
        const lastPart = pathParts[pathParts.length - 1];
        if (
          lastPart &&
          lastPart !== 'embed' &&
          lastPart !== 'fallback' &&
          !lastPart.includes('fallback.html')
        ) {
          activeBotId = decodeURIComponent(lastPart);
        }
      }
    }
  }

  // ── State ─────────────────────────────────────────────────────────────────
  const [config, setConfig] = useState<BotConfig>({
    name: '',              // empty until fetch resolves — prevents name flash
    primary_color: '#6366f1',
    bubble_color: '#f3f4f6',
    container_background: '#ffffff',
    logo_url: null,
    remove_branding: false,
  });
  // configReady gates the loading skeleton: chat body shows a spinner until
  // the bot config (name, colours) has been fetched so the first open is
  // always fully styled with zero blank-box flicker.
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
  const [inputText, setInputText] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [isTyping, setIsTyping] = useState(false);

  // Start CLOSED — only open on explicit ?open=true so the iframe never
  // renders an open panel on the first paint (eliminates blank-box glitch).
  const [isOpen, setIsOpen] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      return new URLSearchParams(window.location.search).get('open') === 'true';
    }
    return false;
  });

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  // ── Pre-fetch config on mount ─────────────────────────────────────────────
  // Config is fetched immediately — independent of whether the widget is open.
  // By the time the user clicks the launcher the data is already in state.
  useEffect(() => {
    if (!activeBotId || activeBotId === 'fallback') {
      setConfig((prev) => ({ ...prev, name: prev.name || 'Assistant' }));
      setConfigReady(true);
      return;
    }

    fetch(`/api/bots/${activeBotId}/config?t=${Date.now()}`)
      .then((res) => res.json())
      .then((data) => {
        if (data && !data.error) {
          setConfig((prev) => ({
            ...prev,
            ...data,
            name: (data.name && String(data.name).trim()) ? String(data.name).trim() : 'Assistant',
          }));
        } else {
          setConfig((prev) => ({ ...prev, name: prev.name || 'Assistant' }));
        }
      })
      .catch(() => {
        setConfig((prev) => ({ ...prev, name: prev.name || 'Assistant' }));
      })
      .finally(() => {
        setConfigReady(true);
      });
  }, [activeBotId]);

  // Auto-scroll to latest message
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isTyping]);

  // Focus input when chat opens
  useEffect(() => {
    if (isOpen && configReady) {
      setTimeout(() => inputRef.current?.focus(), 80);
    }
  }, [isOpen, configReady]);

  // ── Toggle ────────────────────────────────────────────────────────────────
  // Uses functional setState to avoid stale-closure double-click bug.
  const handleToggle = useCallback(() => {
    setIsOpen((prev) => {
      const next = !prev;
      try {
        if (typeof window !== 'undefined' && window.parent && window.parent !== window) {
          window.parent.postMessage({ type: 'BBOT_TOGGLE', isOpen: next }, '*');
        }
      } catch {
        // cross-origin postMessage — safe to ignore
      }
      return next;
    });
  }, []);

  // ── Send message ──────────────────────────────────────────────────────────
  const sendMessage = useCallback(async () => {
    const text = inputText.trim();
    if (!text || isSending) return;

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setMessages((prev) => [
        ...prev,
        { id: generateId(), sender: 'user', text },
        { id: generateId(), sender: 'bot', text: 'You appear to be offline. Please check your connection.' },
      ]);
      setInputText('');
      return;
    }

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setIsSending(true);
    setMessages((prev) => [...prev, { id: generateId(), sender: 'user', text }]);
    setInputText('');
    setIsTyping(true);

    try {
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ botId: activeBotId, sessionId, message: text }),
        signal: controller.signal,
      });

      const data = await response.json();
      setIsTyping(false);

      if (response.ok) {
        const botText =
          data.response || data.message || data.text ||
          "I didn't receive a valid response from the server.";
        setMessages((prev) => [...prev, { id: generateId(), sender: 'bot', text: botText }]);
      } else if (response.status === 429) {
        setMessages((prev) => [
          ...prev,
          { id: generateId(), sender: 'bot', text: 'Please slow down — wait a moment before sending another message.' },
        ]);
      } else {
        setMessages((prev) => [
          ...prev,
          { id: generateId(), sender: 'bot', text: 'Sorry, there was an error processing your request.' },
        ]);
      }
    } catch (err: unknown) {
      setIsTyping(false);
      if (err instanceof Error && err.name === 'AbortError') return;
      setMessages((prev) => [
        ...prev,
        { id: generateId(), sender: 'bot', text: 'Network error. Please check your connection and try again.' },
      ]);
    } finally {
      abortControllerRef.current = null;
      setIsSending(false);
    }
  }, [inputText, isSending, activeBotId, sessionId]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) sendMessage();
  };

  // ── Derived style values (from fetched config) ───────────────────────────
  const primaryColor       = config.primary_color       || '#6366f1';
  const bubbleColor        = config.bubble_color        || '#f3f4f6';
  const containerBg        = config.container_background || '#ffffff';

  // Determine a readable text colour for bot bubbles based on bubble background
  // lightness. Dark bubble → white text; light bubble → dark text.
  const isLightBubble = (() => {
    const hex = bubbleColor.replace('#', '');
    if (hex.length !== 6) return true;
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    return (0.299 * r + 0.587 * g + 0.114 * b) > 128;
  })();
  const bubbleTextColor = isLightBubble ? '#1e293b' : '#f1f5f9';

  return (
    <>
      <style>{`
        *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

        html, body {
          width: 100%; height: 100%;
          overflow: hidden;
          background: transparent;
          font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto,
                       Helvetica, Arial, sans-serif;
        }

        /* ── Launcher FAB ─────────────────────────────────────────────────── */
        #bb-toggle {
          position: fixed; bottom: 20px; right: 20px;
          width: 56px; height: 56px;
          background: ${primaryColor};
          border-radius: 50%; border: none; outline: none; cursor: pointer;
          display: flex; align-items: center; justify-content: center;
          box-shadow: 0 8px 24px ${primaryColor}55;
          transition: transform 0.25s cubic-bezier(0.175,0.885,0.32,1.275),
                      box-shadow 0.25s ease;
          z-index: 10;
        }
        #bb-toggle:hover  { transform: scale(1.08); box-shadow: 0 12px 32px ${primaryColor}77; }
        #bb-toggle:active { transform: scale(0.96); }
        #bb-toggle svg    { width: 26px; height: 26px; fill: white; }

        /* ── Chat panel ───────────────────────────────────────────────────── */
        #bb-chat {
          position: fixed; inset: 0;
          display: flex; flex-direction: column;
          background: ${containerBg};
          opacity: 0; pointer-events: none;
          transform: translateY(10px) scale(0.98);
          transition: opacity 0.22s ease,
                      transform 0.22s cubic-bezier(0.175,0.885,0.32,1.275);
          will-change: opacity, transform;
        }
        #bb-chat.open { opacity: 1; pointer-events: all; transform: none; }

        /* ── Header ───────────────────────────────────────────────────────── */
        #bb-header {
          background: ${primaryColor}; color: white;
          padding: 14px 18px; font-weight: 600; font-size: 1rem;
          display: flex; align-items: center; gap: 10px;
          box-shadow: 0 2px 8px rgba(0,0,0,0.12);
          flex-shrink: 0; position: relative; z-index: 2;
        }
        .bb-header-avatar {
          width: 28px; height: 28px; border-radius: 50%;
          object-fit: cover; border: 1.5px solid rgba(255,255,255,0.7);
          flex-shrink: 0;
        }
        .bb-header-dot {
          width: 9px; height: 9px; background: #22c55e; border-radius: 50%;
          border: 2px solid rgba(255,255,255,0.8); flex-shrink: 0;
        }
        .bb-header-title { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .bb-header-subtitle { font-size: 0.7rem; opacity: 0.75; font-weight: 400; margin-top: 1px; }

        #bb-close-btn {
          background: rgba(255,255,255,0.15); border: none; outline: none;
          color: white; width: 30px; height: 30px; border-radius: 50%;
          cursor: pointer; display: flex; align-items: center; justify-content: center;
          transition: background 0.2s ease, transform 0.2s ease; flex-shrink: 0;
        }
        #bb-close-btn:hover  { background: rgba(255,255,255,0.28); transform: scale(1.06); }
        #bb-close-btn:active { transform: scale(0.94); }
        #bb-close-btn svg    { width: 16px; height: 16px; fill: white; }

        /* ── Messages area ────────────────────────────────────────────────── */
        #bb-messages {
          flex: 1; padding: 18px; overflow-y: auto;
          display: flex; flex-direction: column; gap: 10px;
          background: ${containerBg}; scroll-behavior: smooth;
        }
        #bb-messages::-webkit-scrollbar { width: 4px; }
        #bb-messages::-webkit-scrollbar-thumb { background: rgba(0,0,0,0.12); border-radius: 4px; }

        .bb-msg {
          max-width: 80%; padding: 11px 15px;
          border-radius: 18px; font-size: 0.9rem; line-height: 1.55;
          word-break: break-word; position: relative;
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

        /* ── Loading skeleton (shown while config is fetching) ─────────────── */
        .bb-skeleton {
          flex: 1; display: flex; flex-direction: column;
          align-items: center; justify-content: center;
          gap: 14px; padding: 24px; background: ${containerBg};
        }
        .bb-skeleton-spinner {
          width: 32px; height: 32px;
          border: 3px solid rgba(0,0,0,0.08);
          border-top-color: ${primaryColor};
          border-radius: 50%;
          animation: bb-spin 0.75s linear infinite;
        }
        .bb-skeleton-line {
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
        .bb-dot {
          width: 6px; height: 6px; background: #94a3b8; border-radius: 50%;
          animation: bb-bounce 1.4s infinite ease-in-out both;
        }
        .bb-dot:nth-child(1) { animation-delay: -0.32s; }
        .bb-dot:nth-child(2) { animation-delay: -0.16s; }

        @keyframes bb-bounce {
          0%, 80%, 100% { transform: scale(0); }
          40%           { transform: scale(1); }
        }
        @keyframes bb-fadein {
          from { opacity: 0; transform: translateY(5px); }
          to   { opacity: 1; transform: translateY(0); }
        }

        /* ── Branding strip ───────────────────────────────────────────────── */
        .bb-branding {
          text-align: center; font-size: 0.7rem; color: #94a3b8;
          padding: 3px 0; background: ${containerBg}; flex-shrink: 0;
        }

        /* ── Input tray ───────────────────────────────────────────────────── */
        /*
         * Dark/theme-aware styles — no hardcoded bg-white.
         * The tray background and input colours are derived from the bot's
         * configured container_background, shifted dark so the input is
         * always readable regardless of the chat window theme.
         */
        #bb-input-tray {
          padding: 12px 14px; flex-shrink: 0;
          background: #18181b;          /* zinc-900 — dark regardless of chat bg */
          border-top: 1px solid rgba(255,255,255,0.06);
          display: flex; gap: 10px; align-items: center;
        }

        #bb-input {
          flex: 1; padding: 10px 16px;
          background: #27272a;          /* zinc-800 */
          color: #f4f4f5;               /* zinc-100 */
          border: 1.5px solid rgba(255,255,255,0.1);
          border-radius: 22px; outline: none;
          font-size: 0.88rem; font-family: inherit;
          transition: border-color 0.2s ease, box-shadow 0.2s ease;
        }
        #bb-input::placeholder { color: #71717a; /* zinc-500 */ }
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
          transition: transform 0.2s ease, background 0.2s ease, box-shadow 0.2s ease;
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

      {/* ── Launcher FAB (only visible when chat is closed) ─────────────── */}
      {!isOpen && (
        <button id="bb-toggle" aria-label="Open chat" onClick={handleToggle}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M20 2H4c-1.1 0-1.99.9-1.99 2L2 22l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2z" />
          </svg>
        </button>
      )}

      {/* ── Chat panel ────────────────────────────────────────────────────── */}
      <div
        id="bb-chat"
        className={isOpen ? 'open' : ''}
        role="dialog"
        aria-label="Chat window"
        aria-modal="true"
      >
        {/* Header — always rendered so the panel has a coloured top bar */}
        <div id="bb-header">
          {config.logo_url ? (
            <img src={config.logo_url} alt="Bot avatar" className="bb-header-avatar" />
          ) : (
            <div className="bb-header-dot" aria-hidden="true" />
          )}
          <div className="bb-header-title">
            {/* Name resolves as soon as configReady=true — no flash */}
            {configReady ? (config.name || 'Assistant') : ''}
            {configReady && (
              <div className="bb-header-subtitle">Online · typically replies instantly</div>
            )}
          </div>
          <button id="bb-close-btn" aria-label="Close chat" onClick={handleToggle}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" />
            </svg>
          </button>
        </div>

        {/* Body — skeleton while config is loading, messages once ready */}
        {!configReady ? (
          /* Loading skeleton — shown until the first bot config fetch resolves.
             Prevents the blank-box glitch when the widget opens before data lands. */
          <div className="bb-skeleton" aria-label="Loading chat" aria-busy="true">
            <div className="bb-skeleton-spinner" />
            <div className="bb-skeleton-line" style={{ width: '60%' }} />
            <div className="bb-skeleton-line" style={{ width: '45%' }} />
          </div>
        ) : (
          <div
            id="bb-messages"
            aria-live="polite"
            aria-label="Chat messages"
          >
            {messages.map((msg) => (
              <div key={msg.id} className={`bb-msg ${msg.sender}`}>
                {msg.text}
              </div>
            ))}
            {isTyping && (
              <div className="bb-typing" aria-label="Bot is typing">
                <div className="bb-dot" />
                <div className="bb-dot" />
                <div className="bb-dot" />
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

        {/* Input tray — dark themed, no hardcoded bg-white */}
        <div id="bb-input-tray">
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
