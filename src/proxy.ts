import { NextRequest, NextResponse } from 'next/server';

export default async function proxy(request: NextRequest) {
  const corsHeaders = {
    'Access-Control-Allow-Origin': 'http://localhost:5173',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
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
