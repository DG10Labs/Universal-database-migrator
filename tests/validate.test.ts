import { describe, expect, it } from 'vitest';
import {
    assertHost,
    assertPort,
    assertProjectRef,
    assertRegion,
    parseConnectionString,
    redact,
    ValidationError,
} from '@/lib/utils/validate';

describe('assertProjectRef', () => {
    it('accepts a real 20-character ref', () => {
        expect(assertProjectRef('ryuectexzxhkadoxmhqf')).toBe('ryuectexzxhkadoxmhqf');
    });

    it('rejects shell metacharacters and wrong lengths', () => {
        expect(() => assertProjectRef('ryuectexzxhkadoxmhq')).toThrow(ValidationError);
        expect(() => assertProjectRef('ryuectexzxhkadoxmhqff')).toThrow(ValidationError);
        expect(() => assertProjectRef('ryuectexzxhkadoxmhq;')).toThrow(ValidationError);
        expect(() => assertProjectRef('$(touch /tmp/pwned)')).toThrow(ValidationError);
        expect(() => assertProjectRef('ryuectexzxhkadoxmhqf --dbname=postgres')).toThrow(ValidationError);
    });
});

describe('assertRegion / assertHost / assertPort', () => {
    it('accepts AWS-style regions', () => {
        expect(assertRegion('ap-south-1')).toBe('ap-south-1');
        expect(assertRegion('us-east-1')).toBe('us-east-1');
    });

    it('rejects regions with shell characters', () => {
        expect(() => assertRegion('ap-south-1; rm -rf /')).toThrow(ValidationError);
        expect(() => assertRegion('`id`')).toThrow(ValidationError);
    });

    it('rejects hosts that a shell or CLI would reinterpret', () => {
        expect(assertHost('db.example.com')).toBe('db.example.com');
        expect(() => assertHost('h"; touch /tmp/pwned; "')).toThrow(ValidationError);
        expect(() => assertHost('host name')).toThrow(ValidationError);
        expect(() => assertHost('-oProxyCommand=evil')).toThrow(ValidationError);
    });

    it('rejects out-of-range ports', () => {
        expect(assertPort(5432)).toBe(5432);
        expect(() => assertPort(0)).toThrow(ValidationError);
        expect(() => assertPort(70000)).toThrow(ValidationError);
        expect(() => assertPort('5432; id')).toThrow(ValidationError);
    });
});

describe('parseConnectionString', () => {
    it('parses a normal postgres URI', () => {
        const parsed = parseConnectionString('postgresql://postgres:secret@db.example.com:5432/app?sslmode=require', ['postgres', 'postgresql']);
        expect(parsed.host).toBe('db.example.com');
        expect(parsed.port).toBe(5432);
        expect(parsed.user).toBe('postgres');
        expect(parsed.database).toBe('app');
        expect(parsed.sslmode).toBe('require');
    });

    it('rejects a URI carrying shell syntax', () => {
        const payload = 'postgres://x@h/db"; touch /tmp/pwned; "';
        expect(() => parseConnectionString(payload, ['postgres', 'postgresql'])).toThrow(ValidationError);
    });

    it('rejects whitespace and non-allowed schemes', () => {
        expect(() => parseConnectionString('postgres://user:pass@host/db extra', ['postgres'])).toThrow(ValidationError);
        expect(() => parseConnectionString('file:///etc/passwd', ['postgres'])).toThrow(ValidationError);
    });
});

describe('redact', () => {
    it('removes passwords from every URI form and env-style secret', () => {
        const out = redact('postgresql://u:hunter2@h:5432/db PGPASSWORD=hunter2 mysql://u:hunter2@h/db --password=hunter2');
        expect(out).not.toContain('hunter2');
        expect(out).toContain('postgresql://u:***@h');
    });
});
