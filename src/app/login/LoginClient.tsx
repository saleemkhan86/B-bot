'use client'

import { Suspense, useEffect, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { createClient } from '@/utils/supabase/client'

function LoginInner() {
  const router = useRouter()
  const searchParams = useSearchParams()

  const [isConnecting, setIsConnecting] = useState(false)
  const [authError, setAuthError] = useState<string | null>(null)

  // Team member sign-in state
  const [teamEmail, setTeamEmail] = useState('')
  const [teamPassword, setTeamPassword] = useState('')
  const [teamSigning, setTeamSigning] = useState(false)

  const supabase = createClient()

  useEffect(() => {
    if (searchParams.get('error')) {
      setAuthError('We could not complete that Google sign-in. Please try again.')
    }
  }, [searchParams])

  const handleLogin = async () => {
    try {
      setIsConnecting(true)
      setAuthError(null)

      const { error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: `${window.location.origin}/auth/callback`,
        },
      })

      if (error) throw error
    } catch (error) {
      const err = error as Error;
      setAuthError(err.message || 'Failed to connect')
      setIsConnecting(false)
    }
  }

  const handleTeamSignIn = async (e: React.FormEvent) => {
    e.preventDefault()
    try {
      setTeamSigning(true)
      setAuthError(null)

      const { error } = await supabase.auth.signInWithPassword({
        email: teamEmail.trim().toLowerCase(),
        password: teamPassword,
      })

      if (error) throw error

      router.push('/')
      router.refresh()
    } catch {
      // Deliberately generic: never reveal whether the email has an account.
      setAuthError('Invalid email or password.')
      setTeamSigning(false)
    }
  }

  return (
    <div className="min-h-screen bg-gray-950 flex items-center justify-center p-4">
      <div className="max-w-md w-full bg-gray-900 rounded-2xl shadow-2xl p-8 border border-gray-800">
        <div className="text-center mb-8">
          <h1 className="text-3xl font-bold text-white mb-3 tracking-tight">Welcome to B.bot</h1>
          <p className="text-gray-400 text-sm leading-relaxed">
            Sign in to continue. If you don&apos;t have an account, one will be created automatically.
          </p>
        </div>

        {authError && (
          <div className="bg-red-500/10 border border-red-500/30 text-red-400 p-4 rounded-xl mb-6 text-sm text-center">
            {authError}
          </div>
        )}

        <button
          onClick={handleLogin}
          disabled={isConnecting}
          className="w-full flex items-center justify-center gap-3 bg-white hover:bg-gray-100 text-gray-900 font-semibold py-3.5 px-4 rounded-xl transition-all disabled:opacity-70 disabled:cursor-not-allowed shadow-sm hover:shadow active:scale-[0.98]"
        >
          {isConnecting ? (
            <div className="w-5 h-5 border-2 border-gray-900 border-t-transparent rounded-full animate-spin" />
          ) : (
            <svg className="w-5 h-5" viewBox="0 0 24 24">
              <path
                d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                fill="#4285F4"
              />
              <path
                d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                fill="#34A853"
              />
              <path
                d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
                fill="#FBBC05"
              />
              <path
                d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
                fill="#EA4335"
              />
            </svg>
          )}
          {isConnecting ? 'Connecting...' : 'Continue with Google'}
        </button>

        {/* ── Team member sign-in (invited by the workspace owner) ── */}
        <div className="flex items-center gap-3 my-6">
          <div className="flex-1 h-px bg-gray-800" />
          <span className="text-xs uppercase tracking-wider text-gray-500 font-semibold">Team member?</span>
          <div className="flex-1 h-px bg-gray-800" />
        </div>

        <form onSubmit={handleTeamSignIn} className="space-y-3">
          <label className="block text-sm font-medium text-gray-300">
            Sign in with your work email and password
          </label>
          <input
            type="email"
            required
            value={teamEmail}
            onChange={(e) => setTeamEmail(e.target.value)}
            placeholder="you@company.com"
            autoComplete="email"
            className="w-full px-4 py-3 rounded-xl border border-gray-700 bg-gray-800 text-white text-sm placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-indigo-500"
          />
          <input
            type="password"
            required
            value={teamPassword}
            onChange={(e) => setTeamPassword(e.target.value)}
            placeholder="Password"
            autoComplete="current-password"
            className="w-full px-4 py-3 rounded-xl border border-gray-700 bg-gray-800 text-white text-sm placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-indigo-500"
          />
          <button
            type="submit"
            disabled={teamSigning}
            className="w-full flex items-center justify-center gap-2 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold py-3 px-4 rounded-xl transition-all disabled:opacity-60 disabled:cursor-not-allowed active:scale-[0.98]"
          >
            {teamSigning && (
              <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
            )}
            {teamSigning ? 'Signing in...' : 'Sign in as team member'}
          </button>
          <p className="text-xs text-gray-500 text-center leading-relaxed">
            Only invited team members can use this sign-in. Ask your workspace owner for your email and password.
          </p>
        </form>
      </div>
    </div>
  )
}

export default function LoginClient() {
  return (
    <Suspense>
      <LoginInner />
    </Suspense>
  )
}
