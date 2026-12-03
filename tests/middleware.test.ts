import { afterEach, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { middleware } from '@/middleware';

const ORIGINAL = { ...process.env };

function request(headers: Record<string, string> = {}): NextRequest {
    return new NextRequest('http://localhost/api/migrate', { method: 'POST', headers });
}

function basic(user: string, pass: string): string {
    return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

afterEach(() => {
    process.env = { ...ORIGINAL };
});

describe('UDM auth middleware', () => {
    it('fails closed when no credential is configured', () => {
        delete process.env.UDM_ADMIN_TOKEN;
        delete process.env.UDM_BASIC_USER;
        delete process.env.UDM_BASIC_PASS;
        const response = middleware(request());
        expect(response.status).toBe(503);
    });

    it('rejects an unauthenticated request when a token is set', () => {
        process.env.UDM_ADMIN_TOKEN = 'test-token';
        const response = middleware(request());
        expect(response.status).toBe(401);
    });

    it('rejects a wrong bearer token', () => {
        process.env.UDM_ADMIN_TOKEN = 'test-token';
        const response = middleware(request({ authorization: 'Bearer wrong-token' }));
        expect(response.status).toBe(401);
    });

    it('accepts the configured bearer token', () => {
        process.env.UDM_ADMIN_TOKEN = 'test-token';
        const response = middleware(request({ authorization: 'Bearer test-token' }));
        expect(response.headers.get('x-middleware-next')).toBe('1');
    });

    it('accepts the x-udm-token header', () => {
        process.env.UDM_ADMIN_TOKEN = 'test-token';
        const response = middleware(request({ 'x-udm-token': 'test-token' }));
        expect(response.headers.get('x-middleware-next')).toBe('1');
    });

    it('supports HTTP Basic and advertises the challenge', () => {
        delete process.env.UDM_ADMIN_TOKEN;
        process.env.UDM_BASIC_USER = 'admin';
        process.env.UDM_BASIC_PASS = 's3cret';
        const unauthorized = middleware(request());
        expect(unauthorized.status).toBe(401);
        expect(unauthorized.headers.get('www-authenticate')).toContain('Basic');

        const authorized = middleware(request({ authorization: basic('admin', 's3cret') }));
        expect(authorized.headers.get('x-middleware-next')).toBe('1');
    });

    it('rejects a wrong Basic password', () => {
        process.env.UDM_BASIC_USER = 'admin';
        process.env.UDM_BASIC_PASS = 's3cret';
        expect(middleware(request({ authorization: basic('admin', 'nope') })).status).toBe(401);
    });

    it('adds no-store and anti-framing headers on success', () => {
        process.env.UDM_ADMIN_TOKEN = 'test-token';
        const response = middleware(request({ authorization: 'Bearer test-token' }));
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(response.headers.get('x-frame-options')).toBe('DENY');
    });
});
