(function () {
  'use strict';

  // ── Guard: only run once ──────────────────────────────────────────────────
  if (document.getElementById('bbot-chat-iframe') || document.getElementById('bbot-launcher')) return;

  // ── Resolve botId ─────────────────────────────────────────────────────────
  var currentScript = document.currentScript;
  var botId =
    (window.BBotConfig && window.BBotConfig.botId) ||
    (currentScript && currentScript.getAttribute('data-bot-id'));

  if (!botId) {
    console.error(
      'B.bot Loader: No botId found. Set window.BBotConfig = { botId: "..." } ' +
      'or add data-bot-id="..." to the script tag.'
    );
    return;
  }

  // ── Resolve the backend origin from the script src ────────────────────────
  var backendOrigin = 'http://localhost:3000';
  if (currentScript && currentScript.src) {
    try {
      var resolvedOrigin = new URL(currentScript.src).origin;
      if (resolvedOrigin && resolvedOrigin !== 'null') {
        backendOrigin = resolvedOrigin;
      }
    } catch (e) {
      // Fallback
    }
  }

  var embedUrl = backendOrigin + '/embed?botId=' + encodeURIComponent(botId);

  // ── 1. Create the Iframe ──────────────────────────────────────────────────
  var iframe = document.createElement('iframe');
  iframe.id = 'bbot-chat-iframe';
  iframe.src = embedUrl;
  iframe.title = 'B.bot Chat Assistant';
  iframe.setAttribute('loading', 'lazy');
  iframe.setAttribute(
    'sandbox',
    'allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox'
  );
  iframe.setAttribute('aria-label', 'B.bot Chat Assistant');
  iframe.style.cssText = [
    'position: fixed;',
    'bottom: 95px;',
    'right: 20px;',
    'width: 400px;',
    'height: 600px;',
    'border: none;',
    'border-radius: 16px;',
    'box-shadow: 0 12px 24px rgba(0,0,0,0.15), 0 4px 12px rgba(0,0,0,0.10);',
    'z-index: 999999;',
    'display: none;',
    'pointer-events: auto;',
    'transition: opacity 0.2s ease-in-out;',
    'max-width: calc(100vw - 40px);',
    'max-height: calc(100vh - 130px);'
  ].join('\n');
  document.body.appendChild(iframe);

  // ── 2. Create the Launcher Bubble Button ──────────────────────────────────
  var launcher = document.createElement('div');
  launcher.id = 'bbot-launcher';
  launcher.style.cssText = [
    'position: fixed;',
    'bottom: 20px;',
    'right: 20px;',
    'width: 60px;',
    'height: 60px;',
    'border-radius: 50%;',
    'background: linear-gradient(135deg, #6366f1, #a855f7);', /* Premium B.bot gradient */
    'box-shadow: 0 10px 25px rgba(99,102,241,0.4);',
    'cursor: pointer;',
    'z-index: 999999;',
    'display: flex;',
    'align-items: center;',
    'justify-content: center;',
    'transition: transform 0.2s cubic-bezier(0.175,0.885,0.32,1.275), box-shadow 0.2s ease;'
  ].join('\n');

  // Simple chat SVG icon inside the launcher
  launcher.innerHTML = [
    '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">',
    '  <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path>',
    '</svg>'
  ].join('\n');
  document.body.appendChild(launcher);

  // Hover animations
  launcher.addEventListener('mouseenter', function () {
    launcher.style.transform = 'scale(1.05)';
    launcher.style.boxShadow = '0 15px 35px rgba(99,102,241,0.6)';
  });
  launcher.addEventListener('mouseleave', function () {
    launcher.style.transform = 'scale(1)';
    launcher.style.boxShadow = '0 10px 25px rgba(99,102,241,0.4)';
  });

  // ── 3. Toggle Logic ───────────────────────────────────────────────────────
  launcher.addEventListener('click', function () {
    if (iframe.style.display === 'none') {
      iframe.style.display = 'block';
      launcher.style.display = 'none';
    } else {
      iframe.style.display = 'none';
    }
  });

  // ── 4. Listen for close messages from the iframe ──────────────────────────
  window.addEventListener('message', function (event) {
    // Accept messages from our backend origin or null (sandboxed iframe)
    if (event.origin !== backendOrigin && event.origin !== 'null') return;

    if (event.data && (event.data.type === 'toggle-widget' || event.data.type === 'BBOT_TOGGLE')) {
      if (event.data.isOpen === false) {
        iframe.style.display = 'none';
        launcher.style.display = 'flex';
      } else if (event.data.isOpen === true) {
        iframe.style.display = 'block';
        launcher.style.display = 'none';
      }
    }
  });

})();