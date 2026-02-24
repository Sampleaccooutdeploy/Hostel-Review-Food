/**
 * Production-grade in-memory rate limiter.
 * Works on self-hosted Next.js (single Node process).
 * For multi-instance / serverless deployments, replace with Redis (Upstash).
 *
 * SECURITY NOTE: getClientIp trusts X-Forwarded-For / X-Real-IP headers.
 * This is safe when deployed behind a trusted reverse proxy (Nginx, Cloudflare,
 * AWS ALB) that overwrites these headers with the real client IP.
 * If exposed directly to the internet without a trusted proxy, clients can
 * spoof their IP to bypass rate limiting.
 */

interface RateLimitEntry {
    count: number
    resetAt: number
}

/** Hard cap on store size to prevent OOM under high-cardinality traffic. */
const MAX_STORE_SIZE = 50_000
const store = new Map<string, RateLimitEntry>()

// Clean up stale entries every 5 minutes to prevent memory leaks
setInterval(() => {
    const now = Date.now()
    for (const [key, entry] of store.entries()) {
        if (now > entry.resetAt) store.delete(key)
    }
}, 5 * 60 * 1000)

/**
 * Check if a key is within the allowed rate limit.
 * @param key       Unique key (e.g. IP + route)
 * @param limit     Max allowed requests in the window
 * @param windowMs  Window duration in milliseconds
 * @returns { allowed: boolean, remaining: number, resetAt: number }
 */
export function checkRateLimit(
    key: string,
    limit: number,
    windowMs: number
): { allowed: boolean; remaining: number; resetAt: number } {
    const now = Date.now()
    const entry = store.get(key)

    if (!entry || now > entry.resetAt) {
        // Evict oldest entries if store exceeds hard cap (prevents OOM)
        if (store.size >= MAX_STORE_SIZE) {
            const cutoff = Math.max(1000, Math.floor(MAX_STORE_SIZE * 0.1))
            let removed = 0
            for (const [k, v] of store.entries()) {
                if (removed >= cutoff) break
                if (now > v.resetAt) { store.delete(k); removed++ }
            }
            // If still over cap after expired-entry purge, drop oldest entries
            if (store.size >= MAX_STORE_SIZE) {
                const iter = store.keys()
                for (let i = 0; i < cutoff; i++) {
                    const next = iter.next()
                    if (next.done) break
                    store.delete(next.value)
                }
            }
        }
        // New window
        store.set(key, { count: 1, resetAt: now + windowMs })
        return { allowed: true, remaining: limit - 1, resetAt: now + windowMs }
    }

    if (entry.count >= limit) {
        return { allowed: false, remaining: 0, resetAt: entry.resetAt }
    }

    entry.count++
    return { allowed: true, remaining: limit - entry.count, resetAt: entry.resetAt }
}

/**
 * Get the client IP from Next.js request headers.
 * Handles proxies / nginx → X-Forwarded-For.
 *
 * IMPORTANT: Only reliable when deployed behind a trusted reverse proxy that
 * overwrites X-Forwarded-For with the real client IP. See module-level comment.
 */
export function getClientIp(request: Request): string {
    const xff = request.headers.get('x-forwarded-for')
    if (xff) {
        // X-Forwarded-For can be a comma-separated list; take the first (original client)
        return xff.split(',')[0].trim()
    }
    return request.headers.get('x-real-ip') || 'unknown'
}

/**
 * Returns a rate-limit-exceeded NextResponse.
 */
export function rateLimitResponse(resetAt: number) {
    const retryAfterSec = Math.ceil((resetAt - Date.now()) / 1000)
    return new Response(
        JSON.stringify({ error: 'Too many requests. Please try again later.' }),
        {
            status: 429,
            headers: {
                'Content-Type': 'application/json',
                'Retry-After': retryAfterSec.toString(),
                'X-RateLimit-Reset': new Date(resetAt).toISOString(),
            },
        }
    )
}
