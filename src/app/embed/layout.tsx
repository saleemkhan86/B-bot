/**
 * Embed route layout — intentionally minimal.
 *
 * The root layout (`app/layout.tsx`) applies Tailwind body classes
 * (bg-gray-50, dark:bg-[#0a0a0a]) and imports globals.css, both of
 * which add opaque backgrounds that break the transparent iframe look.
 *
 * This nested layout replaces those styles for every page under /embed/*,
 * ensuring `html` and `body` are 100% × 100% with no background so the
 * inline styles inside EmbedPageClient take full effect.
 */
export const metadata = {
  title: 'B.bot Chat',
  description: 'AI-powered chat assistant embed',
};

export default function EmbedLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" style={{ width: '100%', height: '100%', overflow: 'hidden', margin: 0, padding: 0 }}>
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap"
          rel="stylesheet"
        />
        <style>{`
          *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
          html, body {
            width: 100%; height: 100%;
            overflow: hidden;
            background: transparent;
          }
        `}</style>
      </head>
      <body style={{ width: '100%', height: '100%', overflow: 'hidden', margin: 0, padding: 0, background: 'transparent' }}>
        {children}
      </body>
    </html>
  );
}
