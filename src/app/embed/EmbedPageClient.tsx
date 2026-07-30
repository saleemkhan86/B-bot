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
  launcher_style: string;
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
  // Resolve actual bot ID cleanly without triggering cross-origin errors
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

  const [config, setConfig] = useState<BotConfig>({
    name: 'B.bot Assistant',
    primary_color: '#6366f1',
    bubble_color: '#f3f4f6',
    container_background: '#ffffff',
    logo_url: null,
    launcher_style: 'chat-bubble',
    remove_branding: false,
  });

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

  // Fetch bot design configuration on load
  useEffect(() => {
    if (!activeBotId || activeBotId === 'fallback') return;
    fetch(`/api/bots/${activeBotId}/config?t=${Date.now()}`)
      .then((res) => res.json())
      .then((data) => {
        if (data && !data.error) {
          setConfig((prev) => ({
            ...prev,
            ...data,
          }));
        }
      })
      .catch((err) => console.warn('Failed to load bot config:', err));
  }, [activeBotId]);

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

  const notifyParentMessage = useCallback((sender: 'user' | 'bot', messageText: string) => {
    if (typeof window !== 'undefined') {
      try {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({
            type: 'bbot-message',
            botId: activeBotId,
            sessionId: sessionId,
            sender: sender,
            message: messageText
          }, '*');
        } else {
          // Direct embed view fallback
          fetch('/api/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              botId: activeBotId,
              sessionId: sessionId,
              sender: sender,
              message: messageText
            })
          }).catch(err => console.warn('Failed direct message log:', err));
        }
      } catch (e) {
        console.warn('postMessage failed:', e);
      }
    }
  }, [activeBotId, sessionId]);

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
    notifyParentMessage('user', text);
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
        notifyParentMessage('bot', botText);
      } else if (response.status === 429) {
        const rateLimitMsg = 'Please slow down — wait a moment before sending another message.';
        setMessages((prev) => [
          ...prev,
          { id: generateId(), sender: 'bot', text: rateLimitMsg },
        ]);
        notifyParentMessage('bot', rateLimitMsg);
      } else {
        const errorMsg = 'Sorry, there was an error processing your request.';
        setMessages((prev) => [
          ...prev,
          { id: generateId(), sender: 'bot', text: errorMsg },
        ]);
        notifyParentMessage('bot', errorMsg);
      }
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') {
        setIsTyping(false);
        return;
      }
      setIsTyping(false);
      const networkErrorMsg = 'Network error. Please check your connection and try again.';
      setMessages((prev) => [
        ...prev,
        { id: generateId(), sender: 'bot', text: networkErrorMsg },
      ]);
      notifyParentMessage('bot', networkErrorMsg);
    } finally {
      abortControllerRef.current = null;
      setIsSending(false);
    }
  }, [inputText, isSending, activeBotId, sessionId, notifyParentMessage]);

  const handleKeyPress = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') sendMessage();
  };

  const primaryColor = config.primary_color || '#6366f1';
  const bubbleColor = config.bubble_color || '#f3f4f6';
  const containerBackground = config.container_background || '#ffffff';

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
          background: ${primaryColor};
          border-radius: 50%;
          border: none;
          outline: none;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          box-shadow: 0 10px 25px ${primaryColor}66;
          transition: transform 0.3s cubic-bezier(0.175,0.885,0.32,1.275), box-shadow 0.3s ease;
          z-index: 10;
        }
        #bb-toggle:hover {
          transform: scale(1.05);
          box-shadow: 0 15px 35px ${primaryColor}99;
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
          background: ${primaryColor};
          color: white;
          padding: 16px 20px;
          font-weight: 600;
          font-size: 1.05rem;
          display: flex;
          align-items: center;
          gap: 10px;
          box-shadow: 0 2px 10px rgba(0,0,0,0.1);
          position: relative;
          z-index: 2;
        }
        .bb-header-avatar {
          width: 28px;
          height: 28px;
          border-radius: 50%;
          object-fit: cover;
          border: 1.5px solid rgba(255,255,255,0.8);
        }
        .bb-header-dot {
          width: 9px;
          height: 9px;
          background: #22c55e;
          border-radius: 50%;
          border: 2px solid rgba(255,255,255,0.8);
          box-shadow: 0 0 0 1px rgba(0,0,0,0.1);
        }
        .bb-header-title {
          flex: 1;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }

        #bb-close-btn {
          background: rgba(255,255,255,0.15);
          border: none;
          outline: none;
          color: white;
          width: 32px;
          height: 32px;
          border-radius: 50%;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          transition: background 0.2s ease, transform 0.2s ease;
        }
        #bb-close-btn:hover { background: rgba(255,255,255,0.3); transform: scale(1.05); }
        #bb-close-btn svg { width: 18px; height: 18px; fill: white; }

        #bb-messages {
          flex: 1;
          padding: 20px;
          overflow-y: auto;
          display: flex;
          flex-direction: column;
          gap: 12px;
          background: ${containerBackground};
          scroll-behavior: smooth;
        }

        .bb-msg {
          max-width: 82%;
          padding: 12px 16px;
          border-radius: 18px;
          font-size: 0.92rem;
          line-height: 1.5;
          word-break: break-word;
          position: relative;
        }
        .bb-msg.user {
          align-self: flex-end;
          background: ${primaryColor};
          color: white;
          border-bottom-right-radius: 4px;
          box-shadow: 0 4px 12px ${primaryColor}33;
          animation: bb-fadein 0.2s ease both;
        }
        .bb-msg.bot {
          align-self: flex-start;
          background: ${bubbleColor};
          color: #1e293b;
          border-bottom-left-radius: 4px;
          border: 1px solid rgba(0,0,0,0.05);
          box-shadow: 0 2px 6px rgba(0,0,0,0.03);
          animation: bb-fadein 0.2s ease both;
        }

        .bb-branding {
          text-align: center;
          font-size: 0.72rem;
          color: #94a3b8;
          padding: 4px 0;
        }

        .bb-typing {
          align-self: flex-start;
          background: ${bubbleColor};
          padding: 12px 16px;
          border-radius: 18px;
          border-bottom-left-radius: 4px;
          display: flex;
          gap: 5px;
          align-items: center;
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
          40% { transform: scale(1); }
        }
        @keyframes bb-fadein {
          from { opacity: 0; transform: translateY(6px); }
          to { opacity: 1; transform: translateY(0); }
        }

        #bb-input-tray {
          padding: 14px 16px;
          background: #fff;
          border-top: 1px solid #e2e8f0;
          display: flex;
          gap: 10px;
          align-items: center;
        }

        #bb-input {
          flex: 1;
          padding: 11px 16px;
          border: 1.5px solid #e2e8f0;
          border-radius: 24px;
          outline: none;
          font-size: 0.92rem;
          color: #0f172a;
          background: #f8fafc;
          transition: border-color 0.2s ease, background 0.2s ease, box-shadow 0.2s ease;
        }
        #bb-input:focus {
          border-color: ${primaryColor};
          background: #fff;
          box-shadow: 0 0 0 3px ${primaryColor}22;
        }

        #bb-send {
          background: ${primaryColor};
          color: white;
          border: none;
          outline: none;
          width: 42px;
          height: 42px;
          border-radius: 50%;
          display: flex;
          justify-content: center;
          align-items: center;
          cursor: pointer;
          transition: transform 0.2s ease, background 0.2s ease, box-shadow 0.2s ease;
          box-shadow: 0 2px 8px ${primaryColor}44;
          flex-shrink: 0;
        }
        #bb-send:hover { transform: scale(1.05); }
        #bb-send:disabled { background: #cbd5e1; cursor: not-allowed; transform: none; box-shadow: none; }
        #bb-send svg { width: 18px; height: 18px; fill: currentColor; margin-left: 2px; }
      `}</style>

      {!isOpen && (
        <button id="bb-toggle" aria-label="Open chat" onClick={handleToggle}>
          {config.launcher_style === 'sparkles' ? (
            <svg viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z" />
            </svg>
          ) : config.launcher_style === 'bot-head' ? (
            <svg viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect width="18" height="12" x="3" y="6" rx="2" />
              <circle cx="9" cy="12" r="1" />
              <circle cx="15" cy="12" r="1" />
              <path d="M12 2v4" />
            </svg>
          ) : (
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M20 2H4c-1.1 0-1.99.9-1.99 2L2 22l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zM6 9h12v2H6V9zm8 5H6v-2h8v2zm4-6H6V6h12v2z" />
            </svg>
          )}
        </button>
      )}

      <div id="bb-chat" className={isOpen ? 'open' : ''} role="dialog" aria-label="B.bot chat window">
        <div id="bb-header">
          {config.logo_url ? (
            <img src={config.logo_url} alt="Logo" className="bb-header-avatar" />
          ) : (
            <div className="bb-header-dot" aria-hidden="true" />
          )}
          <div className="bb-header-title">{config.name || 'B.bot'}</div>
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

        {!config.remove_branding && (
          <div className="bb-branding">
            <a
              href="https://fawzbot11.netlify.app/"
              target="_blank"
              rel="noopener noreferrer"
              style={{ color: '#94a3b8', textDecoration: 'none', fontSize: '11px' }}
            >
              Powered by B.bot
            </a>
          </div>
        )}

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
