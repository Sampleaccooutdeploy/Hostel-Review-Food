import { NextResponse } from 'next/server'
import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'
import { checkRateLimit, getClientIp, rateLimitResponse } from '@/lib/rate-limit'
import { lookupStudentName } from '@/lib/student-lookup'

// ── Input validation helpers ──────────────────────────────
function validateRegistrationInput(body: Record<string, unknown>) {
    const { registerId, name, email, password } = body

    if (!registerId || !name || !password) {
        return { error: 'Register ID, name, and password are required', status: 400 }
    }

    const cleanId = String(registerId).trim().toUpperCase().slice(0, 30)
    const cleanName = String(name).trim().slice(0, 60)
    const cleanEmail = String(email || '').trim().toLowerCase()
    const cleanPass = String(password).slice(0, 128)

    if (cleanPass.length < 8) {
        return { error: 'Password must be at least 8 characters', status: 400 }
    }
    if (!cleanEmail) {
        return { error: 'Email is required for registration', status: 400 }
    }
    if (!cleanEmail.endsWith('@kanchiuniv.ac.in')) {
        return { error: 'Only @kanchiuniv.ac.in email addresses are accepted', status: 400 }
    }
    if (cleanName.length < 2) {
        return { error: 'Full name must be at least 2 characters', status: 400 }
    }
    if (!/^[A-Za-z0-9]+$/.test(cleanId)) {
        return { error: 'Register ID must be alphanumeric', status: 400 }
    }

    return { cleanId, cleanName, cleanEmail, cleanPass }
}

export async function POST(request: Request) {
  // Rate limit: 5 account creations per hour per IP
  const ip = getClientIp(request)
  const rl = checkRateLimit(`register:${ip}`, 5, 60 * 60 * 1000)
  if (!rl.allowed) return rateLimitResponse(rl.resetAt)

  try {
    const body = await request.json()

    // Validate and sanitize all inputs
    const validation = validateRegistrationInput(body)
    if ('error' in validation) {
        return NextResponse.json({ error: validation.error }, { status: validation.status })
    }
    const { cleanId, cleanName, cleanEmail, cleanPass } = validation
    const { hostelBlock, department, year } = body

    // Server-side XLSX name verification — if the register ID is in university records,
    // enforce the official name to prevent spoofing
    const xlsxName = lookupStudentName(cleanId)
    const verifiedName = xlsxName || cleanName // Use XLSX name if found, else client-provided

    // Duplicate email check — only one account per email address
    const { createClient: createSupabaseAdmin } = await import('@supabase/supabase-js')
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!serviceRoleKey) {
      console.error('CRITICAL: SUPABASE_SERVICE_ROLE_KEY is not set — registration cannot verify email uniqueness')
      return NextResponse.json({ error: 'Server configuration error. Please contact admin.' }, { status: 500 })
    }
    const adminClient = createSupabaseAdmin(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      serviceRoleKey,
      { auth: { autoRefreshToken: false, persistSession: false } }
    )
    const { data: existingEmail } = await adminClient
      .from('profiles')
      .select('id')
      .eq('email', cleanEmail)
      .maybeSingle()
    if (existingEmail) {
      return NextResponse.json(
        { error: 'This email is already registered. Please sign in or use a different email.' },
        { status: 409 }
      )
    }

    const cookieStore = await cookies()
    const pendingCookies: Array<{ name: string; value: string; options: Record<string, unknown> }> = []

    const supabase = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        cookies: {
          getAll() {
            return cookieStore.getAll()
          },
          setAll(cookiesToSet) {
            cookiesToSet.forEach((c) => pendingCookies.push(c))
          },
        },
      }
    )

    const syntheticEmail = `${cleanId.toLowerCase()}@hostel.local`

    // ARCHITECTURE NOTE: We use a synthetic email for Supabase Auth because students log in
    // via Register ID (not email). Supabase Auth requires an email, so we construct a
    // deterministic synthetic email from the Register ID. The login route (/api/auth/login)
    // constructs the same address. The real university email is stored in the profiles table
    // for password recovery and is NOT used for Supabase Auth.

    // 1. Create user in Supabase Auth
    const { data: authData, error: authError } = await supabase.auth.signUp({
      email: syntheticEmail,
      password: cleanPass,
    })

    if (authError) {
      if (authError.message.toLowerCase().includes('already registered')) {
        return NextResponse.json({ error: 'Register ID already exists' }, { status: 409 })
      }
      return NextResponse.json({ error: authError.message }, { status: 400 })
    }

    if (!authData.user) {
      return NextResponse.json({ error: 'Failed to create user' }, { status: 500 })
    }

    // 2. Validate hostel block exists (if provided)
    let cleanBlock: string | null = null
    if (hostelBlock) {
      const { data: blockExists } = await adminClient
        .from('hostel_blocks')
        .select('id')
        .eq('name', String(hostelBlock).trim())
        .maybeSingle()
      if (!blockExists) {
        return NextResponse.json({ error: 'Invalid hostel block' }, { status: 400 })
      }
      cleanBlock = String(hostelBlock).trim()
    }

    // 3. Create user profile
    const { error: profileError } = await supabase.from('profiles').insert({
      id: authData.user.id,
      register_id: cleanId,
      name: verifiedName,
      email: cleanEmail,
      role: 'student',
      hostel_block: cleanBlock,
      department: department ? String(department).trim().slice(0, 60) : null,
      year: year ? String(year).trim().slice(0, 10) : null,
    })

    if (profileError) {
      console.error('Profile creation error:', profileError)
      // Rollback: delete the auth user to prevent orphaned auth entries
      try {
        await adminClient.auth.admin.deleteUser(authData.user.id)
      } catch (rollbackErr) {
        console.error('Rollback failed — orphaned auth user:', authData.user.id, rollbackErr)
      }
      return NextResponse.json({ error: 'Failed to create user profile' }, { status: 500 })
    }

    const response = NextResponse.json({
      user: {
        id: authData.user.id,
        name: verifiedName,
        registerId: cleanId,
        role: 'student',
      },
    })

    // Attach auth cookies to the response
    for (const { name, value, options } of pendingCookies) {
      response.cookies.set(name, value, options as any)
    }

    return response
  } catch (error) {
    console.error('Register error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
