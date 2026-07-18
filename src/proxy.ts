import { NextRequest, NextResponse } from 'next/server';

export default async function proxy(request: NextRequest) {
  const origin = request.headers.get('origin');
  const corsHeaders = {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Credentials': 'true',
  };

  // 1. Instantly return preflight checks cleanly
  if (request.method === 'OPTIONS') {
    return NextResponse.json({}, { status: 200, headers: corsHeaders });
  }

  // 2. Stream-Safe Pass-Through
  return NextResponse.next();
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
};
