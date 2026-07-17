'use client';

import { useState, useEffect, useRef, useCallback } from 'react';

// ── Types ────────────────────────────────────────────────────────────────────
interface Message {
  id: string;
  sender: 'user' | 'bot';
  text: string;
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
  // Resolve actual bot ID cleanly without triggering cross-origin errors (No window.parent checks)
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
        if (lastPart && lastPart !== 'embed' && lastPart !== 'fallback' && !lastPart.includes('fallback.html')) {
          activeBotId = decodeURIComponent(lastPart);
        }
      }
    }
  }

  const [sessionId] = useState<string>(() => {
    if (typeof window === 'undefined') return generateId();
    try {
      const stored = sessionStorage.getItem('bbot_session_id');
      if (stored) return stored;
      const fresh = generateId();
      sessionStorage.setItem('bbot_session_id', fresh);
      return fresh;
    } catch (e) {
      console.warn('sessionStorage is disabled or blocked in this environment:', e);
      return generateId();
    }
  });

  const [messages, setMessages] = useState<Message[]>([
    { id: 'init', sender: 'bot', text: 'Hello! How can I help you today?' },
  ]);
  const [inputText, setInputText] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [isTyping, setIsTyping] = useState(false);
  const [isOpen, setIsOpen] = useState(() => {
    if (typeof window !== 'undefined') {
      const urlParams = new URLSearchParams(window.location.search);
      return urlParams.get('open') !== 'false';
    }
    return true;
  });

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  // Auto-scroll to bottom when messages change
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isTyping]);

  // Focus input when chat opens
  useEffect(() => {
    if (isOpen) {
      setTimeout(() => inputRef.current?.focus(), 100);
    }
  }, [isOpen]);

  // ── Toggle: notify parent host via postMessage securely ───────────────────
  const handleToggle = useCallback(() => {
    const next = !isOpen;
    setIsOpen(next);

    // Safely verify iframe framing context using try/catch wrapper
    if (typeof window !== 'undefined') {
      try {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({ type: 'toggle-widget', isOpen: next }, '*');
          window.parent.postMessage({ type: 'BBOT_TOGGLE', isOpen: next }, '*');
        }
      } catch (e) {
        console.warn('Unable to notify host frame wrapper about state change via postMessage:', e);
      }
    }
  }, [isOpen]);

  // ── Send message ─────────────────────────────────────────────────────────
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

    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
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
        body: JSON.stringify({ bot_id: activeBotId, session_id: sessionId, message_text: text }),
        signal: controller.signal,
      });

      const data = await response.json();
      setIsTyping(false);

      if (response.ok) {
        const botText =
          data.response || data.message || data.text || "I didn't receive a valid response from the server.";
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
      if (err instanceof Error && err.name === 'AbortError') {
        setIsTyping(false);
        return;
      }
      setIsTyping(false);
      setMessages((prev) => [
        ...prev,
        { id: generateId(), sender: 'bot', text: 'Network error. Please check your connection and try again.' },
      ]);
    } finally {
      abortControllerRef.current = null;
      setIsSending(false);
    }
  }, [inputText, isSending, activeBotId, sessionId]);

  const handleKeyPress = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') sendMessage();
  };

  return (
    <>
      <style>{`
        *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

        html, body {
          width: 100%;
          height: 100%;
          overflow: hidden;
          background: transparent;
          font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
        }

        #bb-toggle {
          position: fixed;
          bottom: 0;
          right: 0;
          width: 60px;
          height: 60px;
          background: linear-gradient(135deg, #6366f1, #a855f7);
          border-radius: 50%;
          border: none;
          outline: none;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          box-shadow: 0 10px 25px rgba(99,102,241,0.4);
          transition: transform 0.3s cubic-bezier(0.175,0.885,0.32,1.275), box-shadow 0.3s ease;
          z-index: 10;
        }
        #bb-toggle:hover {
          transform: scale(1.05);
          box-shadow: 0 15px 35px rgba(99,102,241,0.6);
        }
        #bb-toggle svg {
          width: 28px;
          height: 28px;
          fill: white;
          transition: transform 0.3s ease, opacity 0.3s ease;
        }

        #bb-chat {
          position: fixed;
          inset: 0;
          display: flex;
          flex-direction: column;
          background: #fff;
          opacity: 0;
          pointer-events: none;
          transform: translateY(12px) scale(0.97);
          transition: opacity 0.25s ease, transform 0.25s cubic-bezier(0.175,0.885,0.32,1.275);
        }
        #bb-chat.open {
          opacity: 1;
          pointer-events: all;
          transform: translateY(0) scale(1);
        }

        #bb-header {
          background: linear-gradient(135deg, #6366f1, #a855f7);
          color: white;
          padding: 16px 20px;
          font-weight: 600;
          font-size: 1.05rem;
          display: flex;
          align-items: center;
          gap: 10px;
          flex-shrink: 0;
          box-shadow: 0 2px 10px rgba(0,0,0,0.1);
        }
        .bb-header-dot {
          width: 9px;
          height: 9px;
          background: #22c55e;
          border-radius: 50%;
          box-shadow: 0 0 0 2px rgba(255,255,255,0.3);
          flex-shrink: 0;
        }
        .bb-header-title { flex: 1; }
        #bb-close-btn {
          background: none;
          border: none;
          cursor: pointer;
          color: rgba(255,255,255,0.8);
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 4px;
          border-radius: 6px;
          transition: background 0.2s, color 0.2s;
        }
        #bb-close-btn:hover { background: rgba(255,255,255,0.15); color: white; }
        #bb-close-btn svg { width: 20px; height: 20px; fill: currentColor; }

        #bb-messages {
          flex: 1;
          padding: 20px;
          overflow-y: auto;
          background: #f8fafc;
          display: flex;
          flex-direction: column;
          gap: 14px;
          scroll-behavior: smooth;
        }
        #bb-messages::-webkit-scrollbar { width: 5px; }
        #bb-messages::-webkit-scrollbar-thumb { background: #cbd5e1; border-radius: 3px; }

        .bb-msg {
          max-width: 85%;
          padding: 11px 15px;
          border-radius: 16px;
          font-size: 0.93rem;
          line-height: 1.55;
          word-wrap: break-word;
          animation: bb-fadein 0.2s ease both;
        }
        @keyframes bb-fadein {
          from { opacity: 0; transform: translateY(6px); }
          to   { opacity: 1; transform: translateY(0); }
        }
        .bb-msg.user {
          align-self: flex-end;
          background: #6366f1;
          color: white;
          border-bottom-right-radius: 4px;
          box-shadow: 0 2px 8px rgba(99,102,241,0.2);
        }
        .bb-msg.bot {
          align-self: flex-start;
          background: white;
          color: #334155;
          border: 1px solid #e2e8f0;
          border-bottom-left-radius: 4px;
          box-shadow: 0 2px 8px rgba(0,0,0,0.03);
        }

        .bb-typing {
          display: flex;
          gap: 5px;
          align-items: center;
          padding: 13px 17px;
          background: white;
          border: 1px solid #e2e8f0;
          border-radius: 16px;
          border-bottom-left-radius: 4px;
          align-self: flex-start;
          box-shadow: 0 2px 8px rgba(0,0,0,0.03);
          animation: bb-fadein 0.2s ease both;
        }
        .bb-dot {
          width: 6px;
          height: 6px;
          background: #94a3b8;
          border-radius: 50%;
          animation: bb-bounce 1.4s infinite ease-in-out both;
        }
        .bb-dot:nth-child(1) { animation-delay: -0.32s; }
        .bb-dot:nth-child(2) { animation-delay: -0.16s; }
        @keyframes bb-bounce {
          0%, 80%, 100% { transform: scale(0); }
          40%            { transform: scale(1); }
        }

        #bb-input-tray {
          padding: 14px 22px 14px 14px;
          background: white;
          border-top: 1px solid #f1f5f9;
          display: flex;
          gap: 10px;
          align-items: center;
          flex-shrink: 0;
          position: relative;
          z-index: 10;
          pointer-events: auto;
        }
        #bb-input {
          flex: 1;
          border: 1px solid #e2e8f0;
          padding: 11px 15px;
          border-radius: 24px;
          outline: none;
          font-size: 0.93rem;
          transition: border-color 0.25s ease, box-shadow 0.25s ease;
          background: #f8fafc;
          font-family: inherit;
          color: #0f172a;
        }
        #bb-input:focus {
          border-color: #6366f1;
          background: white;
          box-shadow: 0 0 0 3px rgba(99,102,241,0.1);
        }
        #bb-send {
          background: #6366f1;
          color: white;
          border: none;
          width: 42px;
          height: 42px;
          border-radius: 50%;
          display: flex;
          justify-content: center;
          align-items: center;
          cursor: pointer;
          transition: transform 0.2s ease, background 0.2s ease, box-shadow 0.2s ease;
          box-shadow: 0 2px 8px rgba(99,102,241,0.3);
          flex-shrink: 0;
          position: relative;
          z-index: 11;
          pointer-events: auto;
        }
        #bb-send:hover { transform: scale(1.05); background: #4f46e5; }
        #bb-send:active { transform: scale(0.95); }
        #bb-send:disabled { background: #cbd5e1; cursor: not-allowed; transform: none; box-shadow: none; }
        #bb-send svg { width: 18px; height: 18px; fill: currentColor; margin-left: 2px; }
      `}</style>

      {!isOpen && (
        <button
          id="bb-toggle"
          aria-label="Open chat"
          onClick={handleToggle}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M20 2H4c-1.1 0-1.99.9-1.99 2L2 22l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zM6 9h12v2H6V9zm8 5H6v-2h8v2zm4-6H6V6h12v2z" />
          </svg>
        </button>
      )}

      <div id="bb-chat" className={isOpen ? 'open' : ''} role="dialog" aria-label="B.bot chat window">
        <div id="bb-header">
          <div className="bb-header-dot" aria-hidden="true" />
          <div className="bb-header-title">B.bot</div>
          <button id="bb-close-btn" aria-label="Close chat" onClick={handleToggle}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" />
            </svg>
          </button>
        </div>

        <div id="bb-messages" aria-live="polite" aria-label="Chat messages">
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

        <div id="bb-input-tray">
          <input
            ref={inputRef}
            id="bb-input"
            type="text"
            placeholder="Type a message..."
            autoComplete="off"
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            onKeyPress={handleKeyPress}
            disabled={isSending}
            aria-label="Chat message input"
          />
          <button
            id="bb-send"
            aria-label="Send message"
            onClick={sendMessage}
            disabled={isSending || !inputText.trim()}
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
