import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'
import { createServerClient } from '@supabase/ssr'

export async function middleware(request: NextRequest) {
  // Validate env vars at runtime instead of relying on non-null assertions
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!supabaseUrl || !supabaseAnonKey) {
    return NextResponse.json({ error: 'Server configuration error' }, { status: 500 })
  }

  let supabaseResponse = NextResponse.next({
    request: {
      headers: request.headers,
    },
  })

  const supabase = createServerClient(supabaseUrl, supabaseAnonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll()
      },
      setAll(cookiesToSet) {
        // NOTE: request.cookies.set() in Next.js middleware is WRITABLE — it mutates the
        // forwarded request headers so downstream route handlers see refreshed auth tokens.
        // This is the official Supabase SSR middleware pattern, not a bug.
        cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value))
        supabaseResponse = NextResponse.next({
          request,
        })
        cookiesToSet.forEach(({ name, value, options }) =>
          supabaseResponse.cookies.set(name, value, options)
        )
      },
    },
  })

  const { data: { user } } = await supabase.auth.getUser()
  const path = request.nextUrl.pathname

  // Helper: copy refreshed session cookies from supabaseResponse to a custom response
  // Preserves all cookie metadata (Path, Expires, HttpOnly, Secure, SameSite)
  function withCookies(response: NextResponse): NextResponse {
    supabaseResponse.cookies.getAll().forEach((cookie) => {
      response.cookies.set(cookie)
    })
    return response
  }

  // Cache profile lookup to avoid redundant DB queries within the same request
  let cachedProfile: { role: string } | null | undefined = undefined
  async function getProfile(): Promise<{ role: string } | null> {
    if (cachedProfile !== undefined) return cachedProfile
    if (!user) { cachedProfile = null; return null }
    const { data } = await supabase.from('profiles').select('role').eq('id', user.id).single()
    cachedProfile = data
    return data
  }

  // Public paths that don't require authentication
  const publicPaths = [
    '/login',
    '/api/auth/login',
    '/api/auth/register',
    '/api/auth/forgot-password',
    '/api/auth/lookup',
    '/api/blocks',
  ]
  if (publicPaths.some((p) => path.startsWith(p))) {
    if (user && path === '/login') {
      const profile = await getProfile()
      if (profile) {
        const dest = profile.role === 'student' ? '/student' : '/admin'
        return withCookies(NextResponse.redirect(new URL(dest, request.url)))
      }
    }
    return supabaseResponse
  }

  if (path === '/') {
    if (user) {
      const profile = await getProfile()
      if (profile) {
        const dest = profile.role === 'student' ? '/student' : '/admin'
        return withCookies(NextResponse.redirect(new URL(dest, request.url)))
      }
    }
    return withCookies(NextResponse.redirect(new URL('/login', request.url)))
  }

  if (!user) {
    // For API routes, return 401 JSON instead of redirecting to login page
    if (path.startsWith('/api/')) {
      return withCookies(NextResponse.json({ error: 'Not authenticated' }, { status: 401 }))
    }
    return withCookies(NextResponse.redirect(new URL('/login', request.url)))
  }

  const profile = await getProfile()
  if (!profile) {
    // For API routes, return 401 JSON
    if (path.startsWith('/api/')) {
      return withCookies(NextResponse.json({ error: 'User profile not found' }, { status: 401 }))
    }
    // Sign out first, then copy cookies so the cleared-session cookies are on the response
    await supabase.auth.signOut()
    const response = withCookies(NextResponse.redirect(new URL('/login', request.url)))
    return response
  }

  // Role-based access control — allow-list approach (fail-closed)
  const adminRoles = ['admin', 'super_admin']
  if ((path.startsWith('/admin') || path.startsWith('/api/admin')) && !adminRoles.includes(profile.role)) {
    if (path.startsWith('/api/')) {
      return withCookies(NextResponse.json({ error: 'Forbidden — admin access required' }, { status: 403 }))
    }
    return withCookies(NextResponse.redirect(new URL('/student', request.url)))
  }
  if (path.startsWith('/student') && profile.role !== 'student') {
    return withCookies(NextResponse.redirect(new URL('/admin', request.url)))
  }

  return supabaseResponse
}

export const config = {
  matcher: [
    '/',
    '/login',
    '/student/:path*',
    '/admin/:path*',
    '/api/auth/:path*',
    '/api/reviews/:path*',
    '/api/menu/:path*',
    '/api/blocks/:path*',
    '/api/analytics/:path*',
    '/api/admin/:path*',
    '/api/complaints/:path*',
    '/api/profile/:path*',
    '/api/time/:path*',
    '/api/notifications/:path*',
    '/api/reports/:path*',
  ],
}
