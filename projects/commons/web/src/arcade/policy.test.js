// @vitest-environment node
import {it,expect} from 'vitest';
import {contentSecurityPolicies, documentKind} from '../../csp.js';
it('allows only the API player frame on general, adds web_bundle framing on arcade, and keeps credential documents frame-free',()=>{
 const policies=contentSecurityPolicies('https://api.example.test','https://auth.example.test');
 expect(policies.general).toContain('frame-src https://api.example.test/arcade/frame https://api.example.test/arcade/bo1/web/keep https://api.example.test/arcade/mw2/web/preload https://api.example.test/arcade/openbf/web/preload;');
 expect(policies.canvas).not.toContain('/arcade/');
 expect(policies.general).not.toContain('wasm-unsafe-eval');
 expect(policies.arcade).toContain('frame-src https://api.example.test/arcade/frame https://api.example.test/arcade/w/;');
 expect(policies.credentials).toContain("frame-src 'none'");
 expect(policies.credentials).not.toContain('/arcade');
 expect(documentKind('/arcade')).toBe('arcade');
 expect(documentKind('/arcade/kids')).toBe('arcade');
});
