import { describe, expect, it } from 'vitest';
import { assertAllowedUrl, assertPublicResolution, isBlockedAddress, UrlPolicyError } from '../../src/http/url-policy.ts';

const hosts = ['export.arxiv.org'];

describe('assertAllowedUrl', () => {
  it('accepts approved https and http hosts', () => {
    expect(assertAllowedUrl('https://export.arxiv.org/api/query?x=1', hosts).hostname).toBe('export.arxiv.org');
    expect(assertAllowedUrl('http://export.arxiv.org/api/query', hosts).protocol).toBe('http:');
  });

  it.each([
    ['file:///etc/passwd', 'protocol'],
    ['ftp://export.arxiv.org/x', 'protocol'],
    ['https://user:pw@export.arxiv.org/', 'credentials'],
    ['https://export.arxiv.org:8443/', 'port'],
    ['https://127.0.0.1/', 'IP-literal'],
    ['https://[::1]/', 'IP-literal'],
    ['https://localhost/', 'local host'],
    ['https://evil.example/', 'not approved'],
    ['https://export.arxiv.org.evil.example/', 'not approved'],
    ['not a url', 'invalid URL'],
  ])('rejects %s', (url, message) => {
    expect(() => assertAllowedUrl(url, hosts)).toThrow(UrlPolicyError);
    expect(() => assertAllowedUrl(url, hosts)).toThrow(message);
  });
});

describe('isBlockedAddress', () => {
  it.each(['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', 'garbage'])(
    'blocks %s', (address) => { expect(isBlockedAddress(address)).toBe(true); },
  );
  it.each(['151.101.1.1', '2606:4700::1'])('allows public %s', (address) => {
    expect(isBlockedAddress(address)).toBe(false);
  });
});

describe('assertPublicResolution', () => {
  it('refuses hosts that resolve to private addresses (DNS rebinding)', async () => {
    await expect(assertPublicResolution('export.arxiv.org', () => Promise.resolve(['151.101.1.1', '10.0.0.5']))).rejects.toThrow('blocked address');
    await expect(assertPublicResolution('export.arxiv.org', () => Promise.resolve([]))).rejects.toThrow('did not resolve');
    await expect(assertPublicResolution('export.arxiv.org', () => Promise.resolve(['151.101.1.1']))).resolves.toBeUndefined();
  });
});
