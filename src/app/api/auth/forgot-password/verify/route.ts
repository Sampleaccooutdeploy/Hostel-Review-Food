import { NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { checkRateLimit, getClientIp, rateLimitResponse } from '@/lib/rate-limit'

export async function POST(request: Request) {
    // Rate limit: 5 OTP verify attempts per 15 minutes per IP
    const ip = getClientIp(request)
    const rl = checkRateLimit(`otp-verify:${ip}`, 5, 15 * 60 * 1000)
    if (!rl.allowed) return rateLimitResponse(rl.resetAt)

    try {
        const { registerId: rawRegId, email: rawEmail, otp, newPassword } = await request.json()

        // Support both email-based (new) and registerId-based (legacy) lookup
        const isEmailLookup = !!rawEmail
        const lookupEmail = rawEmail ? String(rawEmail).trim().toLowerCase() : null
        const lookupRegId = rawRegId ? String(rawRegId).trim().toUpperCase() : null

        if (!lookupEmail && !lookupRegId) {
            return NextResponse.json({ error: 'Email or Register ID is required' }, { status: 400 })
        }
        if (!otp || !newPassword) {
            return NextResponse.json({ error: 'OTP and new password are required' }, { status: 400 })
        }

        // Strict type and length validation to prevent tampering
        if (typeof otp !== 'string' || otp.length !== 4 || !/^\d{4}$/.test(otp)) {
            return NextResponse.json({ error: 'Invalid verification code format' }, { status: 400 })
        }

        if (newPassword.length < 8) {
            return NextResponse.json({ error: 'Password must be at least 8 characters' }, { status: 400 })
        }

        // 1. We must use the Service Role Key to bypass RLS and update a user's password directly
        //    The service role key is REQUIRED — anon key CANNOT call auth.admin methods
        const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY
        if (!serviceRoleKey) {
            console.error('CRITICAL: SUPABASE_SERVICE_ROLE_KEY is not set — password reset cannot work')
            return NextResponse.json({ error: 'Server configuration error. Please contact admin.' }, { status: 500 })
        }

        const supabaseAdmin = createClient(
            process.env.NEXT_PUBLIC_SUPABASE_URL!,
            serviceRoleKey,
            { auth: { autoRefreshToken: false, persistSession: false } }
        )

        // 2. Look up the password_resets record by email or register_id
        let resetQuery = supabaseAdmin.from('password_resets').select('*').eq('otp', otp)
        if (isEmailLookup) {
            resetQuery = resetQuery.eq('email', lookupEmail!)
        } else {
            resetQuery = resetQuery.eq('register_id', lookupRegId!)
        }
        const { data: resetRecord, error: fetchError } = await resetQuery.single()

        if (fetchError || !resetRecord) {
            console.error('OTP lookup failed:', fetchError?.message)
            return NextResponse.json({ error: 'Invalid verification code' }, { status: 400 })
        }

        // 3. Check expiration
        if (new Date() > new Date(resetRecord.expires_at)) {
            return NextResponse.json({ error: 'Verification code has expired. Please request a new one.' }, { status: 400 })
        }

        // 4. Fetch the user's UUID from the profiles table using the register_id stored in the reset record
        const { data: profile, error: profileError } = await supabaseAdmin
            .from('profiles')
            .select('id, register_id')
            .eq('register_id', resetRecord.register_id)
            .single()

        if (profileError || !profile) {
            console.error('Profile lookup failed for register_id:', resetRecord.register_id, profileError?.message)
            return NextResponse.json({ error: 'User profile not found' }, { status: 404 })
        }

        // 5. Force update the user's password in Supabase Auth
        //    This updates the auth.users table which is used by signInWithPassword()
        console.log('Updating password for auth user:', profile.id, '(register_id:', profile.register_id, ')')
        const { data: updateData, error: updateError } = await supabaseAdmin.auth.admin.updateUserById(
            profile.id,
            { password: newPassword }
        )

        if (updateError) {
            console.error('Password update error for user', profile.id, ':', updateError.message, updateError)
            return NextResponse.json({ error: 'Failed to update password. Please try again.' }, { status: 500 })
        }

        if (!updateData?.user) {
            console.error('Password update returned no user data for:', profile.id)
            return NextResponse.json({ error: 'Password update failed unexpectedly. Please try again.' }, { status: 500 })
        }

        console.log('Password updated successfully for user:', profile.id)

        // 6. Delete the OTP record so it can't be reused (Replay Attack Prevention)
        await supabaseAdmin
            .from('password_resets')
            .delete()
            .eq('id', resetRecord.id)

        return NextResponse.json({ message: 'Password updated successfully' })
    } catch (error) {
        console.error('Verify OTP error:', error)
        return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
    }
}
