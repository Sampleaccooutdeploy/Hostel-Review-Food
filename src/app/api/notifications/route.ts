import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { checkRateLimit, getClientIp, rateLimitResponse } from '@/lib/rate-limit'

/** Strip HTML tags and limit length to prevent XSS / injection via stored content */
function sanitize(text: string | null | undefined, maxLen = 200): string {
    if (!text) return ''
    return text.replace(/<[^>]*>/g, '').trim().slice(0, maxLen)
}

export async function GET(request: Request) {
    try {
        // Rate limit: 30 notification requests per minute per IP
        const ip = getClientIp(request)
        const rl = checkRateLimit(`notifications:${ip}`, 30, 60 * 1000)
        if (!rl.allowed) return rateLimitResponse(rl.resetAt)

        const supabase = await createClient()
        const { data: { user } } = await supabase.auth.getUser()

        if (!user) {
            return NextResponse.json({ error: 'Not authenticated' }, { status: 401 })
        }

        const { data: profile } = await supabase
            .from('profiles')
            .select('role, hostel_block')
            .eq('id', user.id)
            .single()

        if (!profile) {
            return NextResponse.json({ error: 'Profile not found' }, { status: 404 })
        }

        // Build notifications based on role
        // Read tracking is handled client-side via localStorage to avoid URL length issues
        const notifications: Array<{
            id: string
            type: string
            title: string
            message: string
            timestamp: string
            read: boolean
        }> = []

        if (profile.role === 'student') {
            // Check if any complaints have been replied to recently
            const { data: repliedComplaints } = await supabase
                .from('complaints')
                .select('id, admin_reply, replied_at, status')
                .eq('user_id', user.id)
                .not('admin_reply', 'is', null)
                .order('replied_at', { ascending: false })
                .limit(10)

                ; (repliedComplaints || []).forEach((c) => {
                    notifications.push({
                        id: `complaint-reply-${c.id}`,
                        type: 'complaint_reply',
                        title: c.status === 'resolved' ? 'Complaint Resolved' : 'Admin Replied',
                        message: sanitize(c.admin_reply, 100) || 'Your complaint has been reviewed.',
                        timestamp: c.replied_at,
                        read: false,
                    })
                })

            // Check today's menu updates
            const today = new Date().toISOString().split('T')[0]
            const { data: todayMenus } = await supabase
                .from('menus')
                .select('meal_type, items')
                .eq('date', today)

            if ((todayMenus || []).length > 0) {
                notifications.push({
                    id: `menu-update-${today}-${(todayMenus || []).length}`,
                    type: 'menu_update',
                    title: "Today's Menu Updated",
                    message: `${(todayMenus || []).length} meal(s) have been updated for today.`,
                    timestamp: new Date().toISOString(),
                    read: false,
                })
            }
        }

        if (['admin', 'super_admin'].includes(profile.role)) {
            // Count pending complaints
            let complaintQuery = supabase
                .from('complaints')
                .select('id, complaint_text, created_at, hostel_block', { count: 'exact' })
                .eq('status', 'pending')
                .order('created_at', { ascending: false })
                .limit(5)

            if (profile.role === 'admin' && profile.hostel_block) {
                complaintQuery = complaintQuery.eq('hostel_block', profile.hostel_block)
            }

            const { data: pendingComplaints, count: pendingCount } = await complaintQuery

            if ((pendingCount || 0) > 0) {
                const previewText = sanitize((pendingComplaints || [])[0]?.complaint_text, 80)
                notifications.push({
                    id: `pending-complaints-${pendingCount}`,
                    type: 'pending_complaints',
                    title: `${pendingCount} Pending Complaint${(pendingCount || 0) > 1 ? 's' : ''}`,
                    message: previewText ? previewText + '...' : 'New complaints need your attention.',
                    timestamp: (pendingComplaints || [])[0]?.created_at || new Date().toISOString(),
                    read: false,
                })
            }

            // Check for low-rated reviews today
            const today = new Date().toISOString().split('T')[0]
            const { data: lowReviews, count: lowCount } = await supabase
                .from('reviews')
                .select('id', { count: 'exact' })
                .eq('date', today)
                .lte('rating', 2)

            if ((lowCount || 0) >= 3) {
                notifications.push({
                    id: `low-ratings-${today}-${lowCount}`,
                    type: 'low_ratings',
                    title: 'Low Rating Alert',
                    message: `${lowCount} reviews with ratings ≤ 2 stars today. Please check the reviews section.`,
                    timestamp: new Date().toISOString(),
                    read: false,
                })
            }
        }

        return NextResponse.json({ notifications })
    } catch (error) {
        console.error('Notifications error:', error)
        return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
    }
}
