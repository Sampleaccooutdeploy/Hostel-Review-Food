/** @type {import('next').NextConfig} */
const isProd = process.env.NODE_ENV === 'production'

const nextConfig = {
    serverExternalPackages: ['xlsx'],
    async headers() {
        /** @type {Array<{key: string, value: string}>} */
        const securityHeaders = [
            // Enable DNS prefetching for faster resource resolution
            { key: 'X-DNS-Prefetch-Control', value: 'on' },

            // Block clickjacking via iframes
            { key: 'X-Frame-Options', value: 'DENY' },

            // Prevent MIME-type sniffing
            { key: 'X-Content-Type-Options', value: 'nosniff' },

            // Control referrer information leakage
            { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },

            // Disable invasive browser APIs entirely
            { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()' },

            // Cross-Origin isolation headers — prevent Spectre-class attacks
            // Use same-origin-allow-popups to allow OAuth/Supabase popups
            { key: 'Cross-Origin-Opener-Policy', value: 'same-origin-allow-popups' },
            { key: 'Cross-Origin-Resource-Policy', value: 'same-origin' },
        ]

        // HSTS — only in production behind real HTTPS; on plain HTTP it causes
        // the browser to force-upgrade requests and cache the directive
        if (isProd) {
            securityHeaders.push({
                key: 'Strict-Transport-Security',
                value: 'max-age=63072000; includeSubDomains; preload',
            })
        }

        // Content Security Policy
        // - 'unsafe-inline' required for script-src: Next.js emits inline <script>
        //   tags for data serialization, hydration bootstrap, and chunk manifests.
        // - 'unsafe-eval' added in dev only for Turbopack/HMR hot-reload.
        // - upgrade-insecure-requests only in production (breaks plain-HTTP dev).
        const scriptSrc = isProd
            ? "script-src 'self' 'unsafe-inline'"
            : "script-src 'self' 'unsafe-inline' 'unsafe-eval'"

        const cspDirectives = [
            "default-src 'self'",
            scriptSrc,
            "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
            "style-src-elem 'self' 'unsafe-inline' https://fonts.googleapis.com",
            "font-src 'self' data: https://fonts.gstatic.com",
            "img-src 'self' blob: data: https://freeimage.host https://iili.io",
            "connect-src 'self' https://*.supabase.co wss://*.supabase.co",
            "frame-ancestors 'none'",
            "base-uri 'self'",
            "form-action 'self'",
            "object-src 'none'",
        ]

        // Only upgrade insecure requests when actually serving over HTTPS
        if (isProd) {
            cspDirectives.push('upgrade-insecure-requests')
        }

        securityHeaders.push({
            key: 'Content-Security-Policy',
            value: cspDirectives.join('; '),
        })

        return [
            {
                source: '/(.*)',
                headers: securityHeaders,
            },
        ]
    },
}

module.exports = nextConfig
