import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

/**
 * Authentication gate for every page and API route.
 *
 * The service used to be reachable by anyone on the internet: it sits on the shared `edge`
 * Docker network, so an unauthenticated /api/test-connection was both a password oracle for
 * internal hosts and a pivot into the staging network. This middleware fails CLOSED — when no
 * credential is configured it answers 503 rather than allowing traffic.
 *
 * Configure ONE of:
 *   UDM_ADMIN_TOKEN=...                      (Bearer token for API clients, also accepted as ?token= never)
 *   UDM_BASIC_USER=... UDM_BASIC_PASS=...    (HTTP Basic — the browser shows a login prompt)
 * Both may be set; either credential is accepted.
 */

function safeEqual(a: string, b: string): boolean {
    const left = new TextEncoder().encode(a);
    const right = new TextEncoder().encode(b);
    if (left.length !== right.length) return false;
    let diff = 0;
    for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
    return diff === 0;
}

function parseBasic(header: string | null): { user: string; pass: string } | null {
    if (!header || !header.startsWith('Basic ')) return null;
    try {
        const decoded = atob(header.slice(6));
        const index = decoded.indexOf(':');
        if (index < 0) return null;
        return { user: decoded.slice(0, index), pass: decoded.slice(index + 1) };
    } catch {
        return null;
    }
}

export function middleware(request: NextRequest) {
    const token = process.env.UDM_ADMIN_TOKEN ?? '';
    const basicUser = process.env.UDM_BASIC_USER ?? '';
    const basicPass = process.env.UDM_BASIC_PASS ?? '';

    if (!token && !(basicUser && basicPass)) {
        return new NextResponse(
            'UDM is not configured. Set UDM_ADMIN_TOKEN (or UDM_BASIC_USER and UDM_BASIC_PASS) and restart. Failing closed.\n',
            { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } },
        );
    }

    const authorization = request.headers.get('authorization');

    if (token) {
        if (authorization && authorization.startsWith('Bearer ')) {
            if (safeEqual(authorization.slice(7).trim(), token)) return withSecurityHeaders(NextResponse.next());
        }
        const headerToken = request.headers.get('x-udm-token');
        if (headerToken && safeEqual(headerToken, token)) return withSecurityHeaders(NextResponse.next());
    }

    if (basicUser && basicPass) {
        const credentials = parseBasic(authorization);
        if (credentials && safeEqual(credentials.user, basicUser) && safeEqual(credentials.pass, basicPass)) {
            return withSecurityHeaders(NextResponse.next());
        }
    }

    const response = new NextResponse('Authentication required.\n', {
        status: 401,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    });
    if (basicUser && basicPass) {
        response.headers.set('WWW-Authenticate', 'Basic realm="UDM", charset="UTF-8"');
    }
    return response;
}

function withSecurityHeaders(response: NextResponse): NextResponse {
    response.headers.set('X-Frame-Options', 'DENY');
    response.headers.set('X-Content-Type-Options', 'nosniff');
    response.headers.set('Referrer-Policy', 'no-referrer');
    response.headers.set('Cache-Control', 'no-store');
    return response;
}

export const config = {
    // Everything except Next's static assets; the favicon stays public so the login prompt looks sane.
    matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
