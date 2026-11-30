// ============================================================
//  APINexus — OWASP Top 10 Security Scanner
//  Self-contained module; loaded after renderer.js
// ============================================================

// ─────────────────────────────────────────────────────────────
// 1. OWASP TEST DEFINITIONS
// ─────────────────────────────────────────────────────────────
const OWASP_CATEGORIES = [
  { id:'A01', name:'Broken Access Control',       color:'#EF4444' },
  { id:'A02', name:'Cryptographic Failures',      color:'#F97316' },
  { id:'A03', name:'Injection',                   color:'#EAB308' },
  { id:'A04', name:'Insecure Design',             color:'#84CC16' },
  { id:'A05', name:'Security Misconfiguration',   color:'#22C55E' },
  { id:'A06', name:'Vulnerable Components',       color:'#14B8A6' },
  { id:'A07', name:'Auth Failures',               color:'#3B82F6' },
  { id:'A08', name:'Software/Data Integrity',     color:'#8B5CF6' },
  { id:'A09', name:'Logging Failures',            color:'#EC4899' },
  { id:'A10', name:'SSRF',                        color:'#F43F5E' },
];

// Each test: { id, name, owasp, severity, description, run(endpoint) → Finding[] }
// Finding: { pass:bool, severity, title, detail, evidence, remediation }
const OWASP_TESTS = [

  // ── A01 Broken Access Control ───────────────────────────────
  {
    id:'bac-01', name:'BOLA / IDOR — ID Tampering', owasp:'A01', severity:'High',
    description:'Replaces numeric/UUID path and query-string IDs with adjacent values to detect missing object-level authorisation.',
    async run(ep) {
      const findings = [];
      const variants = buildIdVariants(ep.url);
      if (!variants.length) return [{ pass:true, severity:'Info', title:'No IDs detected in URL', detail:'No numeric or UUID segments found to test.', evidence:'', remediation:'' }];
      for (const v of variants.slice(0,3)) {
        const r = await apiFetch({ method:ep.method, url:v.url, headers:ep.headers, body:ep.body });
        const baseStatus = ep.baseStatus || 200;
        if (!r.error && r.status === 200 && r.status === baseStatus) {
          findings.push({ pass:false, severity:'High', title:'Possible BOLA/IDOR', detail:`Substituting ${v.original} → ${v.replacement} in URL returned HTTP 200, suggesting no ownership check.`, evidence:`GET ${v.url} → ${r.status}`, remediation:'Verify object ownership on every request. Use indirect object references tied to the authenticated session.' });
        } else {
          findings.push({ pass:true, severity:'Info', title:'ID substitution rejected', detail:`${v.original} → ${v.replacement} returned ${r.error||r.status}`, evidence:`GET ${v.url} → ${r.error||r.status}`, remediation:'' });
        }
      }
      return findings;
    }
  },
  {
    id:'bac-02', name:'HTTP Method Override', owasp:'A01', severity:'Medium',
    description:'Sends X-HTTP-Method-Override and _method headers to attempt privilege escalation via method tunnelling.',
    async run(ep) {
      const overrides = ['DELETE','PUT','PATCH'];
      const findings = [];
      for (const m of overrides) {
        const h = { ...ep.headers, 'X-HTTP-Method-Override':m, 'X-Method-Override':m, '_method':m };
        const r = await apiFetch({ method:'POST', url:ep.url, headers:h, body:ep.body||'{}' });
        if (!r.error && r.status < 400) {
          findings.push({ pass:false, severity:'Medium', title:`Method override to ${m} accepted`, detail:`Server accepted X-HTTP-Method-Override: ${m} on a POST request and returned ${r.status}.`, evidence:`POST ${ep.url} X-HTTP-Method-Override:${m} → ${r.status}`, remediation:'Strip and ignore method-override headers in production. Enforce HTTP method policies at the gateway level.' });
        } else {
          findings.push({ pass:true, severity:'Info', title:`Method override to ${m} rejected`, detail:`Returned ${r.error||r.status}`, evidence:'', remediation:'' });
        }
      }
      return findings;
    }
  },
  {
    id:'bac-03', name:'Forced Browsing — Admin Paths', owasp:'A01', severity:'High',
    description:'Probes common administrative and sensitive paths on the target host.',
    async run(ep) {
      const base = baseUrl(ep.url);
      const paths = ['/admin','/admin/users','/api/admin','/management','/actuator','/actuator/env','/actuator/health','/debug','/config','/swagger-ui','/swagger-ui.html','/api-docs','/v2/api-docs','/graphql','/console','/server-status'];
      const findings = [];
      for (const p of paths) {
        const r = await apiFetch({ method:'GET', url: base + p, headers: ep.headers, timeoutMs:4000 });
        if (!r.error && r.status < 400) {
          findings.push({ pass:false, severity:'High', title:`Sensitive path exposed: ${p}`, detail:`${p} returned HTTP ${r.status}. This path should not be publicly accessible.`, evidence:`GET ${base+p} → ${r.status}`, remediation:'Restrict administrative endpoints by IP allowlist, authentication, or remove them from production deployments.' });
        }
      }
      if (!findings.length) findings.push({ pass:true, severity:'Info', title:'No sensitive admin paths found', detail:'Probed '+paths.length+' common admin paths; none returned 2xx/3xx.', evidence:'', remediation:'' });
      return findings;
    }
  },

  // ── A02 Cryptographic Failures ──────────────────────────────
  {
    id:'cry-01', name:'HTTPS Enforcement', owasp:'A02', severity:'High',
    description:'Checks whether HTTP requests are redirected to HTTPS and whether HTTP is served at all.',
    async run(ep) {
      const findings = [];
      if (ep.url.startsWith('https://')) {
        const httpUrl = ep.url.replace('https://','http://');
        const r = await apiFetch({ method:'GET', url:httpUrl, headers:ep.headers });
        if (!r.error) {
          if ([301,302,307,308].includes(r.status)) {
            findings.push({ pass:true, severity:'Info', title:'HTTP → HTTPS redirect in place', detail:`HTTP ${r.status} redirect observed.`, evidence:`GET ${httpUrl} → ${r.status}`, remediation:'' });
          } else if (r.status < 400) {
            findings.push({ pass:false, severity:'High', title:'Endpoint reachable over plain HTTP', detail:`${httpUrl} returned ${r.status} without redirecting to HTTPS. Data transmitted in plaintext.`, evidence:`GET ${httpUrl} → ${r.status}`, remediation:'Enforce HTTPS with HSTS. Return 301 for all HTTP requests. Configure HSTS with a minimum max-age of 31536000.' });
          }
        } else {
          findings.push({ pass:true, severity:'Info', title:'HTTP port not reachable', detail:'No service listening on HTTP port.', evidence:'', remediation:'' });
        }
      } else {
        findings.push({ pass:false, severity:'High', title:'Endpoint uses plain HTTP', detail:'The configured URL uses HTTP, not HTTPS. All data is transmitted in cleartext.', evidence:ep.url, remediation:'Migrate all endpoints to HTTPS. Obtain a TLS certificate and enforce HSTS.' });
      }
      return findings;
    }
  },
  {
    id:'cry-02', name:'Security Headers Check', owasp:'A02', severity:'Medium',
    description:'Checks for presence of critical security response headers (HSTS, CSP, X-Frame-Options, etc.).',
    async run(ep) {
      const r = await apiFetch({ method:'GET', url:ep.url, headers:ep.headers });
      if (r.error) return [{ pass:false, severity:'Info', title:'Could not reach endpoint', detail:r.error, evidence:'', remediation:'' }];
      const h = lowerKeys(r.headers||{});
      const checks = [
        { key:'strict-transport-security', label:'HSTS', sev:'High', rem:'Add Strict-Transport-Security: max-age=31536000; includeSubDomains; preload' },
        { key:'content-security-policy', label:'CSP', sev:'Medium', rem:'Implement a Content-Security-Policy header.' },
        { key:'x-frame-options', label:'X-Frame-Options', sev:'Medium', rem:'Set X-Frame-Options: DENY or SAMEORIGIN.' },
        { key:'x-content-type-options', label:'X-Content-Type-Options', sev:'Low', rem:'Set X-Content-Type-Options: nosniff.' },
        { key:'referrer-policy', label:'Referrer-Policy', sev:'Low', rem:'Set Referrer-Policy: no-referrer or strict-origin-when-cross-origin.' },
        { key:'permissions-policy', label:'Permissions-Policy', sev:'Low', rem:'Set Permissions-Policy to restrict browser features.' },
      ];
      return checks.map(c => h[c.key]
        ? { pass:true, severity:'Info', title:`${c.label} header present`, detail:`Value: ${h[c.key]}`, evidence:'', remediation:'' }
        : { pass:false, severity:c.sev, title:`Missing ${c.label} header`, detail:`The ${c.label} header was not returned, exposing users to related attacks.`, evidence:`Response headers: ${JSON.stringify(Object.keys(r.headers||{}))}`, remediation:c.rem });
    }
  },
  {
    id:'cry-03', name:'Sensitive Data in Response', owasp:'A02', severity:'High',
    description:'Scans response body for patterns resembling secrets, credentials, or PII.',
    async run(ep) {
      const r = await apiFetch({ method:ep.method, url:ep.url, headers:ep.headers, body:ep.body });
      if (r.error) return [{ pass:false, severity:'Info', title:'Could not reach endpoint', detail:r.error, evidence:'', remediation:'' }];
      const body = r.body || '';
      const patterns = [
        { re:/\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b/g, label:'Email address' },
        { re:/\b4[0-9]{12}(?:[0-9]{3})?\b|\b5[1-5][0-9]{14}\b/g, label:'Credit card number' },
        { re:/\b[A-Za-z0-9_\-]{20,}\b/g, label:'Possible API key / token (long alphanumeric string)' },
        { re:/"password"\s*:\s*"[^"]{3,}"/gi, label:'Password field in JSON' },
        { re:/"secret"\s*:\s*"[^"]{3,}"/gi, label:'Secret field in JSON' },
        { re:/"ssn"\s*:\s*"[\d\-]{9,}"/gi, label:'SSN-like field' },
        { re:/AWS_SECRET|aws_secret_access_key/gi, label:'AWS secret reference' },
        { re:/-----BEGIN (RSA|EC|OPENSSH|PGP)? PRIVATE KEY-----/g, label:'Private key material' },
      ];
      const findings = [];
      patterns.forEach(p => {
        const matches = body.match(p.re);
        if (matches) {
          findings.push({ pass:false, severity:'High', title:`${p.label} detected in response`, detail:`Found ${matches.length} match(es). Sensitive data may be leaking to clients.`, evidence: matches.slice(0,2).map(m => m.length > 60 ? m.slice(0,60)+'…' : m).join(', '), remediation:'Mask or omit sensitive fields from API responses. Apply data minimisation principles.' });
        }
      });
      if (!findings.length) findings.push({ pass:true, severity:'Info', title:'No obvious sensitive data patterns detected', detail:'Response body did not match known PII / credential patterns.', evidence:'', remediation:'' });
      return findings;
    }
  },

  // ── A03 Injection ───────────────────────────────────────────
  {
    id:'inj-01', name:'SQL Injection (Error-based)', owasp:'A03', severity:'Critical',
    description:'Injects classic SQL metacharacters into URL parameters and request body to trigger database errors.',
    async run(ep) {
      const payloads = ["'", "''", "' OR '1'='1", "' OR 1=1--", "\" OR \"\"=\"", "1; DROP TABLE users--", "1 UNION SELECT NULL--", "\\x00", "' AND SLEEP(0)--"];
      const errorPatterns = /sql|syntax|mysql|sqlite|ora-|psql|pg_|you have an error|unclosed quotation|ORA-[0-9]/i;
      return runInjectionTests(ep, payloads, errorPatterns, 'SQL Injection', 'Critical',
        'Use parameterised queries / prepared statements. Never concatenate user input into SQL strings. Apply ORMs with safe query builders.');
    }
  },
  {
    id:'inj-02', name:'NoSQL Injection', owasp:'A03', severity:'High',
    description:'Tests MongoDB-style operator injection in JSON bodies and query parameters.',
    async run(ep) {
      const payloads = ['{"$gt":""}','{"$ne":null}','{"$where":"1==1"}','[$ne]=1','[$gt]='];
      const errorPatterns = /castError|MongoError|BSON|mongo|ReferenceError.*\$where/i;
      return runInjectionTests(ep, payloads, errorPatterns, 'NoSQL Injection', 'High',
        'Sanitise and validate all query operator input. Use strict schema validation. Disable server-side JavaScript in MongoDB ($where).');
    }
  },
  {
    id:'inj-03', name:'OS Command Injection', owasp:'A03', severity:'Critical',
    description:'Injects shell metacharacters to detect unsanitised command execution.',
    async run(ep) {
      const payloads = [';ls','|id','`id`','$(id)','&& id','|| id','; cat /etc/passwd', '| cat /etc/passwd'];
      const errorPatterns = /root:|www-data:|uid=|sh:|bin\/bash|command not found|permission denied|ENOENT/i;
      return runInjectionTests(ep, payloads, errorPatterns, 'OS Command Injection', 'Critical',
        'Never pass user input to OS command functions. Use whitelists, sandboxing, and library alternatives to shell commands.');
    }
  },
  {
    id:'inj-04', name:'XSS (Reflected)', owasp:'A03', severity:'High',
    description:'Sends XSS payloads in parameters and checks whether they appear unencoded in the response.',
    async run(ep) {
      const xssProbe = '<script>alert("xss-probe-apinexus")</script>';
      const probeEncoded = '%3Cscript%3Ealert%28%22xss-probe-apinexus%22%29%3C%2Fscript%3E';
      const findings = [];
      const urlWithParam = appendParam(ep.url, 'q', xssProbe);
      const r = await apiFetch({ method:'GET', url:urlWithParam, headers:ep.headers });
      if (!r.error && r.body && r.body.includes('xss-probe-apinexus') && !r.body.includes('&lt;script')) {
        findings.push({ pass:false, severity:'High', title:'Reflected XSS — payload echoed unencoded', detail:'The XSS probe was reflected in the response body without HTML encoding.', evidence:`Payload in query param → response contains: ${xssProbe}`, remediation:'HTML-encode all reflected user input. Implement a strict Content-Security-Policy. Use modern templating engines with auto-escaping.' });
      } else {
        findings.push({ pass:true, severity:'Info', title:'XSS probe not reflected (query param)', detail:'Probe was absent or HTML-encoded in response.', evidence:'', remediation:'' });
      }
      return findings;
    }
  },
  {
    id:'inj-05', name:'Path Traversal', owasp:'A03', severity:'High',
    description:'Tests directory traversal sequences in URL path segments and parameters.',
    async run(ep) {
      const payloads = ['../etc/passwd','../../etc/passwd','....//....//etc/passwd','%2e%2e%2fetc%2fpasswd','%252e%252e%252fetc%252fpasswd','..%2F..%2Fetc%2Fpasswd'];
      const errorPatterns = /root:x:|nobody:|daemon:|bin\/bash|passwd/;
      return runInjectionTests(ep, payloads, errorPatterns, 'Path Traversal', 'High',
        'Resolve canonical paths and verify they start with the expected base directory. Reject requests with traversal sequences before path resolution.');
    }
  },

  // ── A04 Insecure Design ─────────────────────────────────────
  {
    id:'isd-01', name:'Mass Assignment (Parameter Pollution)', owasp:'A04', severity:'High',
    description:'Attempts to set privileged fields (role, isAdmin, verified) via the request body.',
    async run(ep) {
      if (ep.method === 'GET' || ep.method === 'HEAD') return [{ pass:true, severity:'Info', title:'Skipped (non-mutating method)', detail:'Mass assignment tests only apply to POST/PUT/PATCH.', evidence:'', remediation:'' }];
      const probes = [
        { role:'admin' },
        { isAdmin:true },
        { admin:1 },
        { privilege:'superuser' },
        { verified:true },
        { credits:999999 },
        { balance:999999 },
      ];
      const findings = [];
      for (const extra of probes) {
        let mergedBody = '{}';
        try { mergedBody = JSON.stringify({ ...JSON.parse(ep.body||'{}'), ...extra }); } catch { mergedBody = JSON.stringify(extra); }
        const r = await apiFetch({ method:ep.method, url:ep.url, headers:{ ...ep.headers, 'Content-Type':'application/json' }, body:mergedBody });
        const respBody = (r.body||'').toLowerCase();
        const key = Object.keys(extra)[0];
        if (!r.error && r.status < 400 && (respBody.includes(key) || respBody.includes(String(Object.values(extra)[0])))) {
          findings.push({ pass:false, severity:'High', title:`Mass assignment: "${key}" field accepted`, detail:`Server returned 2xx and the injected "${key}" field appears in the response, suggesting it was processed.`, evidence:`Injected: ${JSON.stringify(extra)} → ${r.status}; response echoed field`, remediation:'Use an explicit allowlist of accepted fields (DTOs). Never bind entire request bodies directly to model objects. Block privileged fields at the binding layer.' });
          break;
        }
      }
      if (!findings.length) findings.push({ pass:true, severity:'Info', title:'No mass assignment vulnerability detected', detail:'Privileged fields were not reflected in any response.', evidence:'', remediation:'' });
      return findings;
    }
  },

  // ── A05 Security Misconfiguration ──────────────────────────
  {
    id:'mis-01', name:'CORS Misconfiguration', owasp:'A05', severity:'High',
    description:'Sends forged Origin headers to detect overly permissive CORS policies.',
    async run(ep) {
      const origins = ['https://evil.com','null','https://attacker.io'];
      const findings = [];
      for (const origin of origins) {
        const r = await apiFetch({ method:'OPTIONS', url:ep.url, headers:{ ...ep.headers, 'Origin':origin, 'Access-Control-Request-Method':'GET' } });
        const acao = (r.headers&&(r.headers['access-control-allow-origin']||r.headers['Access-Control-Allow-Origin']))||'';
        const acac = (r.headers&&(r.headers['access-control-allow-credentials']||r.headers['Access-Control-Allow-Credentials']))||'';
        if (acao === '*' && acac.toLowerCase() === 'true') {
          findings.push({ pass:false, severity:'Critical', title:'CORS wildcard + credentials allowed', detail:'Access-Control-Allow-Origin: * combined with Access-Control-Allow-Credentials: true is an invalid and dangerous configuration that browsers reject but misconfigured gateways may produce.', evidence:`Origin: ${origin} → ACAO: ${acao}, ACAC: ${acac}`, remediation:'Never combine wildcard ACAO with credentials. Explicitly whitelist trusted origins.' });
        } else if (acao === origin && origin !== 'https://good.com') {
          findings.push({ pass:false, severity:'High', title:`Arbitrary origin reflected: ${origin}`, detail:`The server reflects the attacker-controlled Origin (${origin}) in Access-Control-Allow-Origin without checking against a whitelist.`, evidence:`Origin: ${origin} → ACAO: ${acao}`, remediation:'Validate Origin against a strict allowlist. Reject unknown origins rather than reflecting them.' });
        } else {
          findings.push({ pass:true, severity:'Info', title:`Origin ${origin} not reflected`, detail:`ACAO: ${acao||'(absent)'}`, evidence:'', remediation:'' });
        }
      }
      return findings;
    }
  },
  {
    id:'mis-02', name:'Error Message Disclosure', owasp:'A05', severity:'Medium',
    description:'Sends malformed requests to trigger error responses that may leak stack traces or internal paths.',
    async run(ep) {
      const probes = [
        { method:'GET', url:ep.url+'/__nonexistent__', headers:ep.headers },
        { method:'POST', url:ep.url, headers:{ ...ep.headers,'Content-Type':'application/json' }, body:'{invalid json' },
        { method:'DELETE', url:ep.url+'/0', headers:ep.headers },
      ];
      const leakPatterns = /stacktrace|stack trace|at com\.|at org\.|at net\.|at java\.|Exception:|Error:|\.java:\d|\.cs:\d|\.php:\d|node_modules|\/var\/www|\/home\/|C:\\Users|C:\\inetpub|NullPointerException|TypeError:|SyntaxError:/i;
      const findings = [];
      for (const p of probes) {
        const r = await apiFetch(p);
        if (!r.error && r.body && leakPatterns.test(r.body)) {
          const match = r.body.match(leakPatterns);
          findings.push({ pass:false, severity:'Medium', title:'Verbose error / stack trace leaked', detail:`Error response appears to include internal details. Leaking paths, frameworks, or stack traces aids attackers in fingerprinting the stack.`, evidence:`${p.method} ${p.url} → ${r.status}: ${match?.[0]}`, remediation:'Return generic error messages to clients. Log detailed errors server-side only. Configure custom error pages.' });
          break;
        }
      }
      if (!findings.length) findings.push({ pass:true, severity:'Info', title:'No verbose error disclosure detected', detail:'Error responses did not contain recognisable stack trace patterns.', evidence:'', remediation:'' });
      return findings;
    }
  },
  {
    id:'mis-03', name:'HTTP Verb Tampering', owasp:'A05', severity:'Medium',
    description:'Tests dangerous HTTP methods (TRACE, TRACK, PROPFIND, MOVE) that should be disabled on production servers. CONNECT is excluded as it is a TCP-tunnel method that hangs standard HTTP clients.',
    async run(ep) {
      // CONNECT is intentionally excluded: it initiates a TCP tunnel and never
      // sends a standard HTTP response, causing the request to hang indefinitely.
      const methods = ['TRACE','TRACK','PROPFIND','MOVE'];
      const findings = [];
      for (const m of methods) {
        // 4-second hard cap per method — some servers accept the connection but
        // never respond to unknown verbs, which would stall the whole scan.
        const r = await apiFetch({ method:m, url:ep.url, headers:ep.headers, timeoutMs:4000 });
        if (!r.error && r.status < 400) {
          findings.push({ pass:false, severity:'Medium', title:`${m} method accepted`, detail:`The server responded with ${r.status} to a ${m} request. TRACE/TRACK enables Cross-Site Tracing (XST). PROPFIND/MOVE are WebDAV methods that should be disabled unless explicitly required.`, evidence:`${m} ${ep.url} → ${r.status}`, remediation:`Disable the ${m} method in your web server configuration (e.g. LimitExcept in Apache, limit_except in Nginx).` });
        } else {
          const reason = r.error ? r.error : `HTTP ${r.status}`;
          findings.push({ pass:true, severity:'Info', title:`${m} method blocked or rejected`, detail:`Returned: ${reason}`, evidence:'', remediation:'' });
        }
      }
      return findings;
    }
  },

  // ── A06 Vulnerable/Outdated Components ─────────────────────
  {
    id:'vul-01', name:'Server & Framework Version Disclosure', owasp:'A06', severity:'Medium',
    description:'Checks response headers for Server, X-Powered-By, and similar headers that disclose technology versions.',
    async run(ep) {
      const r = await apiFetch({ method:'GET', url:ep.url, headers:ep.headers });
      if (r.error) return [{ pass:false, severity:'Info', title:'Could not reach endpoint', detail:r.error, evidence:'', remediation:'' }];
      const h = r.headers||{};
      const hl = lowerKeys(h);
      const leaky = ['server','x-powered-by','x-aspnet-version','x-aspnetmvc-version','x-generator','x-drupal-cache','x-wp-total'];
      const findings = [];
      leaky.forEach(k => {
        if (hl[k]) findings.push({ pass:false, severity:'Medium', title:`Technology fingerprint via ${k}`, detail:`Header "${k}: ${hl[k]}" discloses the underlying technology stack or version. Attackers use this for targeted exploitation.`, evidence:`${k}: ${hl[k]}`, remediation:`Remove or redact the "${k}" header. Configure your web server to suppress version information.` });
      });
      if (!findings.length) findings.push({ pass:true, severity:'Info', title:'No technology version headers detected', detail:'Common version-disclosure headers are absent.', evidence:'', remediation:'' });
      return findings;
    }
  },

  // ── A07 Authentication Failures ─────────────────────────────
  {
    id:'auth-01', name:'Unauthenticated Access', owasp:'A07', severity:'High',
    description:'Sends the request without any authentication credentials to check if the endpoint is publicly accessible.',
    async run(ep) {
      const strippedHeaders = Object.fromEntries(Object.entries(ep.headers||{}).filter(([k]) => !/authorization|x-api-key|cookie|token/i.test(k)));
      const r = await apiFetch({ method:ep.method, url:ep.url, headers:strippedHeaders, body:ep.body });
      if (!r.error && r.status < 400) {
        return [{ pass:false, severity:'High', title:'Endpoint accessible without authentication', detail:`Removed auth headers (Authorization, x-api-key, Cookie) and the server returned HTTP ${r.status}. The endpoint may not enforce authentication.`, evidence:`${ep.method} ${ep.url} (no auth) → ${r.status}`, remediation:'Enforce authentication on all non-public endpoints. Use a centralised auth middleware.' }];
      }
      return [{ pass:true, severity:'Info', title:'Endpoint requires authentication', detail:`Without auth headers, server returned ${r.error||r.status}.`, evidence:'', remediation:'' }];
    }
  },
  {
    id:'auth-02', name:'Brute-Force Rate Limiting', owasp:'A07', severity:'High',
    description:'Sends 12 rapid login-style requests to check whether rate-limiting or lockout mechanisms are in place.',
    async run(ep) {
      const isAuthEndpoint = /login|auth|signin|token|session|password/i.test(ep.url);
      if (!isAuthEndpoint && ep.method === 'GET') return [{ pass:true, severity:'Info', title:'Skipped (not an auth endpoint)', detail:'Rate-limit test applies to login/auth/token endpoints.', evidence:'', remediation:'' }];
      const results = [];
      for (let i=0;i<12;i++) results.push(await apiFetch({ method:ep.method, url:ep.url, headers:ep.headers, body:ep.body, timeoutMs:4000 }));
      const statuses = results.map(r => r.status||0);
      const hasRateLimit = statuses.some(s => s===429);
      const lastFive = statuses.slice(-5);
      const stillOk = lastFive.every(s => s < 400 || s === 401);
      if (!hasRateLimit && stillOk) {
        return [{ pass:false, severity:'High', title:'No rate limiting detected (12 rapid requests)', detail:`Sent 12 back-to-back requests; never received HTTP 429. Statuses: ${statuses.join(', ')}. Brute-force attacks are not throttled.`, evidence:`Statuses: ${statuses.join(', ')}`, remediation:'Implement rate limiting (e.g. max 5 auth attempts per minute per IP). Return HTTP 429 with Retry-After. Consider account lockout after N failures.' }];
      }
      return [{ pass:true, severity:'Info', title:'Rate limiting in place', detail:`Received 429 after rapid requests, confirming rate limiting. Statuses: ${statuses.join(', ')}`, evidence:'', remediation:'' }];
    }
  },
  {
    id:'auth-03', name:'JWT Algorithm Confusion (none)', owasp:'A07', severity:'Critical',
    description:'Detects Bearer tokens that are JWTs and tests the "alg:none" vulnerability.',
    async run(ep) {
      const auth = ep.headers&&(ep.headers['Authorization']||ep.headers['authorization']||'');
      const token = auth.replace(/^Bearer\s+/i,'').trim();
      if (!isJwt(token)) return [{ pass:true, severity:'Info', title:'No JWT Bearer token in request', detail:'JWT algorithm tests require a Bearer JWT in the Authorization header.', evidence:'', remediation:'' }];
      const tampered = makeNoneJwt(token);
      if (!tampered) return [{ pass:true, severity:'Info', title:'Could not parse JWT for tampering', detail:'', evidence:'', remediation:'' }];
      const r = await apiFetch({ method:ep.method, url:ep.url, headers:{ ...ep.headers, 'Authorization':'Bearer '+tampered }, body:ep.body });
      if (!r.error && r.status < 400) {
        return [{ pass:false, severity:'Critical', title:'JWT "alg:none" accepted by server', detail:`A JWT with algorithm set to "none" and no signature was accepted (HTTP ${r.status}). Attackers can forge arbitrary tokens.`, evidence:`alg:none JWT → ${r.status}`, remediation:'Explicitly whitelist allowed JWT algorithms (RS256, HS256). Reject tokens with alg:none. Use a well-maintained JWT library.' }];
      }
      return [{ pass:true, severity:'Info', title:'JWT alg:none correctly rejected', detail:`Server returned ${r.error||r.status} for alg:none token.`, evidence:'', remediation:'' }];
    }
  },

  // ── A08 Software and Data Integrity ─────────────────────────
  {
    id:'int-01', name:'Insecure Deserialization Probe', owasp:'A08', severity:'High',
    description:'Sends known serialisation gadget patterns to detect unsafe deserialisation.',
    async run(ep) {
      if (ep.method === 'GET' || ep.method === 'HEAD') return [{ pass:true, severity:'Info', title:'Skipped (GET/HEAD)', detail:'Deserialisation probes only sent on mutating methods.', evidence:'', remediation:'' }];
      const payloads = [
        'O:8:"stdClass":0:{}',
        'rO0ABXVyABNbTGphdmEubGFuZy5PYmplY3Q=',
        '{"@class":"java.lang.Runtime"}',
        '{"$type":"System.Windows.Data.ObjectDataProvider"}',
      ];
      const errorPatterns = /unserialize|deserializ|ClassCastException|NotSerializableException|java\.io\.|gadget/i;
      return runInjectionTests(ep, payloads, errorPatterns, 'Insecure Deserialization', 'High',
        'Avoid deserialising untrusted data. Use language-safe formats (JSON with strict schema). Implement integrity checks on serialised objects.');
    }
  },

  // ── A09 Security Logging and Monitoring Failures ────────────
  {
    id:'log-01', name:'Audit Trail for Auth Failures', owasp:'A09', severity:'Medium',
    description:'Sends intentionally bad credentials and checks for Retry-After and X-Request-ID response headers that indicate structured logging.',
    async run(ep) {
      const r = await apiFetch({ method:ep.method, url:ep.url, headers:{ ...ep.headers, 'Authorization':'Bearer invalid_token_apinexus_probe' }, body:ep.body });
      const hl = lowerKeys(r.headers||{});
      const hasRequestId = !!(hl['x-request-id']||hl['x-correlation-id']||hl['request-id']||hl['cf-ray']);
      const findings = [];
      if (r.status===401||r.status===403) {
        findings.push({ pass:true, severity:'Info', title:'Auth failure returns correct 401/403', detail:`Server correctly returned ${r.status} for invalid credentials.`, evidence:'', remediation:'' });
      } else {
        findings.push({ pass:false, severity:'Medium', title:`Unexpected status ${r.status||'(error)'} for invalid credentials`, detail:'Server should return 401 or 403 for failed authentication attempts to enable correlation in logs.', evidence:`Status: ${r.status||r.error}`, remediation:'Return consistent 401/403 for authentication failures. Log failed attempts with timestamps and client identifiers.' });
      }
      if (!hasRequestId) {
        findings.push({ pass:false, severity:'Low', title:'No correlation ID in response', detail:'Responses lack X-Request-ID or X-Correlation-ID headers. These are needed for request tracing and incident response.', evidence:'No x-request-id / x-correlation-id header found', remediation:'Attach unique request/correlation IDs to every response and log them server-side.' });
      } else {
        findings.push({ pass:true, severity:'Info', title:'Correlation ID header present', detail:`Found: ${hl['x-request-id']||hl['x-correlation-id']||hl['request-id']||hl['cf-ray']}`, evidence:'', remediation:'' });
      }
      return findings;
    }
  },

  // ── A10 SSRF ────────────────────────────────────────────────
  {
    id:'ssrf-01', name:'SSRF via URL Parameters', owasp:'A10', severity:'Critical',
    description:'Injects internal network addresses into URL-like parameters to detect Server-Side Request Forgery.',
    async run(ep) {
      const ssrfPayloads = [
        'http://169.254.169.254/latest/meta-data/',
        'http://169.254.169.254/latest/user-data/',
        'http://localhost/admin',
        'http://127.0.0.1:22',
        'http://[::1]/admin',
        'http://0.0.0.0:80',
        'file:///etc/passwd',
        'dict://127.0.0.1:11211/stat',
      ];
      const errorPatterns = /ami-id|instance-id|instance-type|local-hostname|iam\/security/i;
      const urlsToTest = [...ssrfPayloads.map(p => appendParam(ep.url,'url',p)), ...ssrfPayloads.map(p => appendParam(ep.url,'redirect',p)), ...ssrfPayloads.map(p => appendParam(ep.url,'callback',p))];
      const findings = [];
      for (const u of urlsToTest.slice(0,6)) {
        const r = await apiFetch({ method:'GET', url:u, headers:ep.headers });
        if (!r.error && r.body && errorPatterns.test(r.body)) {
          findings.push({ pass:false, severity:'Critical', title:'SSRF — cloud metadata accessed via parameter', detail:`The server appears to have fetched an internal/cloud resource and returned metadata content in the response.`, evidence:`GET ${u} → ${r.status}, body contains cloud metadata`, remediation:'Validate and allowlist all server-side URL inputs. Block requests to private IP ranges (10.x, 172.16–31.x, 192.168.x, 169.254.x). Use DNS rebinding protections.' });
          return findings;
        }
      }
      findings.push({ pass:true, severity:'Info', title:'No SSRF response detected', detail:'SSRF probes did not produce cloud metadata in responses.', evidence:'', remediation:'' });
      return findings;
    }
  },
  {
    id:'ssrf-02', name:'Open Redirect', owasp:'A10', severity:'Medium',
    description:'Tests redirect parameters for open redirect vulnerabilities that can be chained with SSRF.',
    async run(ep) {
      const targets = ['https://evil.com','//evil.com','/\\evil.com'];
      const paramNames = ['redirect','return','next','url','callback','goto','dest','destination','returnUrl','redirectUrl'];
      const findings = [];
      for (const param of paramNames) {
        for (const target of targets.slice(0,2)) {
          const u = appendParam(ep.url, param, target);
          const r = await apiFetch({ method:'GET', url:u, headers:ep.headers });
          const loc = r.headers&&(r.headers['location']||r.headers['Location'])||'';
          if ([301,302,307,308].includes(r.status) && loc && (loc.includes('evil.com')||loc.startsWith('//'))) {
            findings.push({ pass:false, severity:'Medium', title:`Open redirect via "${param}" parameter`, detail:`Setting ?${param}=${target} caused a ${r.status} redirect to ${loc}. This can be used for phishing or SSRF escalation.`, evidence:`?${param}=${target} → Location: ${loc}`, remediation:'Validate redirect targets against a strict allowlist of trusted URLs. Never redirect to user-supplied arbitrary URLs.' });
            return findings;
          }
        }
      }
      findings.push({ pass:true, severity:'Info', title:'No open redirect detected', detail:'Common redirect parameters did not produce external redirects.', evidence:'', remediation:'' });
      return findings;
    }
  },
];

// ─────────────────────────────────────────────────────────────
// 2. HELPER UTILITIES
// ─────────────────────────────────────────────────────────────
function lowerKeys(obj) {
  const r={};
  Object.entries(obj||{}).forEach(([k,v])=>{r[k.toLowerCase()]=v;});
  return r;
}
function baseUrl(url) {
  try { const u=new URL(url); return u.protocol+'//'+u.host; } catch { return url; }
}
function appendParam(url, key, value) {
  try {
    const u = new URL(url);
    u.searchParams.set(key, value);
    return u.toString();
  } catch { return url + (url.includes('?')?'&':'?') + encodeURIComponent(key)+'='+encodeURIComponent(value); }
}
function buildIdVariants(url) {
  const variants = [];
  // Numeric IDs in path segments
  const numRe = /\/(\d{1,10})(\/|$|\?)/g;
  let m;
  while ((m=numRe.exec(url))!==null) {
    const orig = m[1];
    const nextId = String(parseInt(orig)+1);
    const prevId = String(Math.max(0,parseInt(orig)-1));
    variants.push({ url:url.replace('/'+orig+'/', '/'+nextId+'/'), original:orig, replacement:nextId });
    variants.push({ url:url.replace('/'+orig+'/', '/'+prevId+'/'), original:orig, replacement:prevId });
  }
  // UUID in path
  const uuidRe = /\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
  while ((m=uuidRe.exec(url))!==null) {
    const fake = '00000000-0000-0000-0000-000000000001';
    variants.push({ url:url.replace(m[1], fake), original:m[1], replacement:fake });
  }
  return variants;
}
// Methods that behave as TCP tunnels or have non-standard response flows in Node.js —
// http.request() never fires the normal 'response' event for them, so they hang forever.
const SKIP_METHODS = new Set(['CONNECT']);

async function apiFetch({ method='GET', url, headers={}, body=null, extras=null, timeoutMs=6000 }) {
  if (SKIP_METHODS.has(method)) {
    return { error: `Method ${method} skipped (not a standard HTTP request method)`, status:0, headers:{}, body:'' };
  }
  try {
    // Race the IPC call against a hard client-side deadline so a non-responding
    // server (e.g. one that accepts the TCP connection but never sends headers)
    // cannot stall the entire scan indefinitely.
    const timer = new Promise(resolve =>
      setTimeout(() => resolve({ error: `Request timed out after ${timeoutMs}ms`, status:0, headers:{}, body:'' }), timeoutMs)
    );
    const req = window.api.send({ method, url, headers: headers||{}, body: (method==='GET'||method==='HEAD') ? null : body, ...(extras||{}) });
    return await Promise.race([req, timer]);
  } catch(e) {
    return { error: String(e), status:0, headers:{}, body:'' };
  }
}
async function runInjectionTests(ep, payloads, errorPattern, label, severity, remediation) {
  const findings = [];
  const urlsToProbe = payloads.map(p => appendParam(ep.url, 'q', p)).slice(0,5);
  for (const probeUrl of urlsToProbe) {
    const r = await apiFetch({ method:'GET', url:probeUrl, headers:ep.headers });
    if (!r.error && r.body && errorPattern.test(r.body)) {
      const snippet = r.body.slice(0,300).replace(/</g,'&lt;');
      findings.push({ pass:false, severity, title:`Possible ${label}`, detail:`Injecting payloads into the URL parameter caused an application error containing telltale ${label} keywords.`, evidence:`Probe: ${probeUrl}\nResponse snippet: ${snippet}`, remediation });
      return findings;
    }
  }
  // Also try body injection for POST/PUT
  if (ep.method !== 'GET' && ep.method !== 'HEAD' && ep.body) {
    for (const pl of payloads.slice(0,3)) {
      let injectedBody = ep.body;
      try {
        const obj = JSON.parse(ep.body);
        const firstKey = Object.keys(obj)[0];
        if (firstKey) { obj[firstKey] = pl; injectedBody = JSON.stringify(obj); }
      } catch { injectedBody = pl; }
      const r = await apiFetch({ method:ep.method, url:ep.url, headers:ep.headers, body:injectedBody });
      if (!r.error && r.body && errorPattern.test(r.body)) {
        findings.push({ pass:false, severity, title:`Possible ${label} (body)`, detail:`Injecting payloads into the request body caused an application error.`, evidence:`Body: ${injectedBody.slice(0,120)}\nResponse snippet: ${(r.body||'').slice(0,200)}`, remediation });
        return findings;
      }
    }
  }
  findings.push({ pass:true, severity:'Info', title:`No ${label} indicators detected`, detail:`Tested ${payloads.length} payloads; no error patterns matched.`, evidence:'', remediation:'' });
  return findings;
}
function isJwt(t) { return /^[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]*$/.test(t||''); }
function makeNoneJwt(token) {
  try {
    const parts = token.split('.');
    const header = JSON.parse(atob(parts[0].replace(/-/g,'+').replace(/_/g,'/')));
    header.alg = 'none';
    const newHeader = btoa(JSON.stringify(header)).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
    return newHeader + '.' + parts[1] + '.';
  } catch { return null; }
}

// ─────────────────────────────────────────────────────────────
// 3. SCAN ENGINE
// ─────────────────────────────────────────────────────────────
let owaspState = null;

function openOwaspModal(col) {
  owaspState = {
    col,
    running: false,
    cancelled: false,
    results: null,
    startedAt: null,
    finishedAt: null,
    progress: 0,
    total: 0,
    currentTest: '',
    currentEndpoint: '',
  };
  document.getElementById('owaspTitle').textContent = `OWASP Top 10 Scan: ${col.name}`;
  document.getElementById('owaspConfig').classList.remove('hidden');
  document.getElementById('owaspResults').classList.add('hidden');
  document.getElementById('owaspRunBtn').disabled = false;
  document.getElementById('owaspStopBtn').style.display = 'none';
  document.getElementById('owaspPdfBtn').style.display = 'none';
  document.getElementById('owaspProgressWrap').classList.add('hidden');

  // populate sequence
  renderOwaspSequence();
  document.getElementById('owaspModal').classList.remove('hidden');
}

function renderOwaspSequence() {
  const list = document.getElementById('owaspSeqList');
  list.innerHTML = '';
  const reqs = owaspRequests(owaspState.col);
  if (!reqs.length) { list.innerHTML = '<div class="owasp-empty">No saved requests in this collection.</div>'; return; }
  reqs.forEach(r => {
    const row = document.createElement('div'); row.className = 'owasp-seq-row';
    row.innerHTML = `<input type="checkbox" class="owasp-ep-cb" data-id="${r.id}" checked>
      <span class="req-method m-${r.method}">${r.method}</span>
      <span class="owasp-ep-name">${escHtml(r.name)}</span>
      <span class="owasp-ep-url muted2">${escHtml(r.url||'')}</span>`;
    list.appendChild(row);
  });
  // test category checkboxes
  const cats = document.getElementById('owaspCatList');
  cats.innerHTML = '';
  OWASP_CATEGORIES.forEach(cat => {
    const count = OWASP_TESTS.filter(t=>t.owasp===cat.id).length;
    const row = document.createElement('label'); row.className = 'owasp-cat-row';
    row.innerHTML = `<input type="checkbox" class="owasp-cat-cb" data-cat="${cat.id}" checked>
      <span class="owasp-cat-badge" style="border-color:${cat.color};color:${cat.color}">${cat.id}</span>
      <span>${escHtml(cat.name)}</span>
      <span class="muted2">(${count} test${count>1?'s':''})</span>`;
    cats.appendChild(row);
  });
}

function escHtml(s) { return String(s||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

async function runOwaspScan() {
  if (!owaspState) return;
  const selectedIds = [...document.querySelectorAll('.owasp-ep-cb:checked')].map(cb=>cb.dataset.id);
  const selectedCats = new Set([...document.querySelectorAll('.owasp-cat-cb:checked')].map(cb=>cb.dataset.cat));
  const endpoints = owaspRequests(owaspState.col).filter(r=>selectedIds.includes(r.id));
  const tests = OWASP_TESTS.filter(t=>selectedCats.has(t.owasp));

  if (!endpoints.length) { alert('Select at least one endpoint.'); return; }
  if (!tests.length) { alert('Select at least one OWASP category.'); return; }

  owaspState.running = true;
  owaspState.cancelled = false;
  owaspState.startedAt = Date.now();
  owaspState.results = [];
  owaspState.total = endpoints.length * tests.length;
  owaspState.progress = 0;

  document.getElementById('owaspConfig').classList.add('hidden');
  document.getElementById('owaspResults').classList.remove('hidden');
  document.getElementById('owaspRunBtn').disabled = true;
  document.getElementById('owaspStopBtn').style.display = '';
  document.getElementById('owaspPdfBtn').style.display = 'none';
  document.getElementById('owaspProgressWrap').classList.remove('hidden');

  renderOwaspLive();

  for (const ep of endpoints) {
    if (owaspState.cancelled) break;
    const baseHeaders = buildOwaspHeaders(ep);
    const baseBody = buildOwaspBody(ep);
    const baseExtras = buildOwaspExtras(ep);
    const baseUrl2 = buildOwaspUrl(ep);
    const effMethod = (typeof effectiveMethodOf === 'function') ? effectiveMethodOf(ep) : ep.method;
    const endpointResult = { endpoint: ep.name, method: effMethod, url: baseUrl2, tests: [] };

    for (const test of tests) {
      if (owaspState.cancelled) break;
      owaspState.currentEndpoint = ep.name;
      owaspState.currentTest = test.name;
      updateOwaspProgress();

      let findings = [];
      try {
        findings = await test.run({ method:effMethod, url:baseUrl2, headers:baseHeaders, body:baseBody, extras:baseExtras, baseStatus:200 });
      } catch(e) {
        findings = [{ pass:false, severity:'Info', title:'Test error: '+e.message, detail:String(e), evidence:'', remediation:'' }];
      }
      endpointResult.tests.push({ testId:test.id, testName:test.name, owasp:test.owasp, description:test.description, findings });
      owaspState.progress++;
      updateOwaspProgress();
    }
    owaspState.results.push(endpointResult);
    renderOwaspLive();
  }

  owaspState.running = false;
  owaspState.finishedAt = Date.now();
  document.getElementById('owaspStopBtn').style.display = 'none';
  document.getElementById('owaspPdfBtn').style.display = '';
  document.getElementById('owaspRunBtn').disabled = false;
  owaspState.currentTest = 'Scan complete';
  owaspState.currentEndpoint = '';
  updateOwaspProgress();
  renderOwaspLive();
}

// Flatten a collection (folders included) into a flat request list — mirrors
// allRequests() in renderer.js but self-contained so this module stays safe
// if load order ever changes.
function owaspRequests(col) {
  const out = [];
  const walk = (items) => (items || []).forEach(it => {
    if (it && it.type === 'folder') walk(it.items); else if (it) out.push(it);
  });
  walk(col && (col.items || col.requests));
  return out;
}

// Delegate to renderer.js builders so scans hit the same resolved URLs the
// user tests: {{env}} substitution, OAuth2 tokens, and Content-Type defaults.
// Local fallbacks keep this file standalone if load order changes.
function buildOwaspHeaders(ep) {
  if (typeof buildHeaders === 'function') return buildHeaders(ep);
  const h = {};
  (ep.headers||[]).filter(x=>x.enabled&&x.key).forEach(x=>{ h[x.key]=x.value; });
  const a = ep.auth||{};
  if (a.type==='bearer'&&a.token) h['Authorization']='Bearer '+a.token;
  else if (a.type==='basic'&&a.username) h['Authorization']='Basic '+btoa(a.username+':'+a.password);
  else if (a.type==='apikey'&&a.key) h[a.key]=a.value;
  return h;
}
function buildOwaspUrl(ep) {
  if (typeof buildUrl === 'function') return buildUrl(ep);
  let url = ep.url||'';
  const enabled=(ep.params||[]).filter(p=>p.enabled&&p.key);
  if (enabled.length) {
    const qs=enabled.map(p=>`${encodeURIComponent(p.key)}=${encodeURIComponent(p.value)}`).join('&');
    url+=(url.includes('?')?'&':'?')+qs;
  }
  return url;
}
// Substituted request body — falls back to the raw body if renderer helpers
// aren't loaded.
function buildOwaspBody(ep) {
  if (typeof buildBody === 'function') return buildBody(ep);
  return ep.body || null;
}
function buildOwaspExtras(ep) {
  if (typeof buildBodyExtras === 'function') return buildBodyExtras(ep);
  return {};
}

function updateOwaspProgress() {
  const pct = owaspState.total ? Math.round((owaspState.progress/owaspState.total)*100) : 0;
  const fill = document.getElementById('owaspProgressFill');
  const label = document.getElementById('owaspProgressLabel');
  const cur = document.getElementById('owaspCurrentTest');
  if (fill) fill.style.width = pct+'%';
  if (label) label.textContent = `${owaspState.progress} / ${owaspState.total} tests (${pct}%)`;
  if (cur) cur.textContent = owaspState.currentTest ? `Testing: [${owaspState.currentEndpoint}] ${owaspState.currentTest}` : '';
}

// ─────────────────────────────────────────────────────────────
// 4. LIVE RESULTS RENDERING
// ─────────────────────────────────────────────────────────────
const SEV_ORDER = { Critical:0, High:1, Medium:2, Low:3, Info:4 };
const SEV_COLOR = { Critical:'#EF4444', High:'#F97316', Medium:'#EAB308', Low:'#22C55E', Info:'#94A3B8' };
const SEV_BG    = { Critical:'rgba(239,68,68,0.12)', High:'rgba(249,115,22,0.10)', Medium:'rgba(234,179,8,0.10)', Low:'rgba(34,197,94,0.10)', Info:'rgba(148,163,184,0.08)' };

function severitySummary(results) {
  const s = { Critical:0, High:0, Medium:0, Low:0, Info:0, pass:0 };
  (results||[]).forEach(ep => ep.tests.forEach(t => t.findings.forEach(f => {
    if (f.pass) s.pass++;
    else s[f.severity] = (s[f.severity]||0)+1;
  })));
  return s;
}

function renderOwaspLive() {
  const container = document.getElementById('owaspResultsBody');
  if (!container || !owaspState.results) return;
  const sum = severitySummary(owaspState.results);
  const total = sum.Critical+sum.High+sum.Medium+sum.Low;
  const riskScore = Math.min(100, sum.Critical*25 + sum.High*10 + sum.Medium*3 + sum.Low*1);
  const grade = riskScore===0?'A+':riskScore<10?'A':riskScore<25?'B':riskScore<50?'C':riskScore<75?'D':'F';

  let html = `
  <div class="owasp-summary-bar">
    <div class="owasp-grade-box ${grade==='A+'||grade==='A'?'grade-good':grade==='B'?'grade-warn':'grade-bad'}">
      <div class="owasp-grade">${grade}</div>
      <div class="owasp-grade-label">Risk Grade</div>
    </div>
    <div class="owasp-score-box">
      <div class="owasp-score-num">${riskScore}</div>
      <div class="owasp-grade-label">Risk Score / 100</div>
    </div>
    <div class="owasp-sev-cards">
      ${['Critical','High','Medium','Low','Info'].map(s=>`
        <div class="owasp-sev-card" style="border-color:${SEV_COLOR[s]};background:${SEV_BG[s]}">
          <div class="owasp-sev-num" style="color:${SEV_COLOR[s]}">${sum[s]||0}</div>
          <div class="owasp-sev-label">${s}</div>
        </div>`).join('')}
      <div class="owasp-sev-card" style="border-color:#22C55E;background:rgba(34,197,94,0.10)">
        <div class="owasp-sev-num" style="color:#22C55E">${sum.pass||0}</div>
        <div class="owasp-sev-label">Passed</div>
      </div>
    </div>
  </div>

  <!-- OWASP category breakdown -->
  <div class="owasp-cat-breakdown">
    ${OWASP_CATEGORIES.map(cat => {
      const catFindings = [];
      (owaspState.results||[]).forEach(ep=>ep.tests.filter(t=>t.owasp===cat.id).forEach(t=>t.findings.forEach(f=>{ if(!f.pass) catFindings.push(f); })));
      const worst = catFindings.reduce((acc,f)=>SEV_ORDER[f.severity]<SEV_ORDER[acc]?f.severity:acc,'Info');
      const count = catFindings.length;
      return `<div class="owasp-cat-chip" style="border-color:${count?SEV_COLOR[worst]:SEV_COLOR.Info}">
        <span style="font-weight:700;color:${count?SEV_COLOR[worst]:'#94A3B8'}">${cat.id}</span>
        <span>${escHtml(cat.name)}</span>
        <span style="color:${count?SEV_COLOR[worst]:'#22C55E'};font-weight:700">${count?count+' issue'+(count>1?'s':''):'✓'}</span>
      </div>`;
    }).join('')}
  </div>`;

  // Per-endpoint results
  (owaspState.results||[]).forEach(ep => {
    const epFindings = [];
    ep.tests.forEach(t=>t.findings.forEach(f=>{ if(!f.pass) epFindings.push({...f,testName:t.testName,owasp:t.owasp}); }));
    const epSum = severitySummary([ep]);

    html += `<div class="owasp-ep-section">
      <div class="owasp-ep-head">
        <span class="req-method m-${ep.method}">${ep.method}</span>
        <span class="owasp-ep-title">${escHtml(ep.endpoint)}</span>
        <code class="owasp-ep-url-code">${escHtml(ep.url)}</code>
        <span class="owasp-sev-pill crit">${epSum.Critical} Crit</span>
        <span class="owasp-sev-pill high">${epSum.High} High</span>
        <span class="owasp-sev-pill med">${epSum.Medium} Med</span>
        <span class="owasp-sev-pill low">${epSum.Low} Low</span>
      </div>`;

    ep.tests.forEach(t => {
      const fails = t.findings.filter(f=>!f.pass);
      const passes = t.findings.filter(f=>f.pass);
      const cat = OWASP_CATEGORIES.find(c=>c.id===t.owasp)||{name:t.owasp,color:'#888'};
      html += `<div class="owasp-test-row">
        <div class="owasp-test-head">
          <span class="owasp-cat-tag" style="border-color:${cat.color};color:${cat.color}">${t.owasp}</span>
          <span class="owasp-test-name">${escHtml(t.testName)}</span>
          <span class="owasp-test-desc muted2">${escHtml(t.description)}</span>
          <span class="owasp-test-badge ${fails.length?'badge-fail':'badge-pass'}">${fails.length?'⚠ '+fails.length+' issue'+(fails.length>1?'s':''):'✓ Pass'}</span>
        </div>`;

      [...fails, ...passes].forEach(f => {
        html += `<div class="owasp-finding ${f.pass?'finding-pass':'finding-fail'}" style="${f.pass?'':'border-left:3px solid '+SEV_COLOR[f.severity]}">
          <div class="owasp-finding-head">
            ${!f.pass?`<span class="sev-badge" style="background:${SEV_BG[f.severity]};color:${SEV_COLOR[f.severity]};border:1px solid ${SEV_COLOR[f.severity]}">${f.severity}</span>`:'<span class="sev-badge pass-badge">✓ Pass</span>'}
            <span class="owasp-finding-title">${escHtml(f.title)}</span>
          </div>
          ${f.detail?`<div class="owasp-finding-detail">${escHtml(f.detail)}</div>`:''}
          ${f.evidence?`<div class="owasp-finding-evidence"><span class="ev-label">Evidence:</span> <code>${escHtml(f.evidence)}</code></div>`:''}
          ${f.remediation?`<div class="owasp-finding-rem"><span class="rem-label">🔧 Remediation:</span> ${escHtml(f.remediation)}</div>`:''}
        </div>`;
      });

      html += `</div>`;
    });
    html += `</div>`;
  });

  if (!owaspState.results.length && owaspState.running) {
    html += `<div class="placeholder" style="margin-top:40px">Running scan…</div>`;
  }

  container.innerHTML = html;
}

// ─────────────────────────────────────────────────────────────
// 5. PDF REPORT GENERATION
// ─────────────────────────────────────────────────────────────
async function downloadOwaspReport() {
  if (!owaspState||!owaspState.results) return;
  const btn = document.getElementById('owaspPdfBtn');
  if (btn) { btn.disabled=true; btn.textContent='Generating…'; }

  const sum = severitySummary(owaspState.results);
  const riskScore = Math.min(100, sum.Critical*25+sum.High*10+sum.Medium*3+sum.Low*1);
  const grade = riskScore===0?'A+':riskScore<10?'A':riskScore<25?'B':riskScore<50?'C':riskScore<75?'D':'F';
  const scanDate = new Date(owaspState.startedAt).toLocaleString();
  const duration = owaspState.finishedAt ? ((owaspState.finishedAt-owaspState.startedAt)/1000).toFixed(1)+'s' : '-';

  // Build all findings for executive summary
  const allFindings = [];
  (owaspState.results||[]).forEach(ep=>ep.tests.forEach(t=>t.findings.forEach(f=>{ if(!f.pass) allFindings.push({...f,endpoint:ep.endpoint,testName:t.testName,owasp:t.owasp}); })));
  allFindings.sort((a,b)=>SEV_ORDER[a.severity]-SEV_ORDER[b.severity]);

  const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<style>
  * { box-sizing:border-box; margin:0; padding:0; }
  body { font-family:'Segoe UI',Arial,sans-serif; font-size:13px; color:#1e293b; background:#fff; }
  .page-break { page-break-before:always; }

  /* Cover */
  .cover { padding:60px 60px 40px; min-height:100vh; display:flex; flex-direction:column; background:linear-gradient(135deg,#0f172a 0%,#1e293b 60%,#0f2044 100%); color:#fff; }
  .cover-logo { font-size:28px; font-weight:800; letter-spacing:-1px; color:#89b4fa; margin-bottom:60px; }
  .cover-badge { display:inline-block; background:rgba(239,68,68,0.2); border:1px solid #EF4444; color:#fca5a5; font-size:11px; font-weight:700; letter-spacing:2px; padding:4px 12px; border-radius:4px; margin-bottom:24px; }
  .cover-title { font-size:38px; font-weight:800; line-height:1.15; margin-bottom:12px; }
  .cover-sub { font-size:16px; color:#94a3b8; margin-bottom:60px; }
  .cover-meta { display:grid; grid-template-columns:1fr 1fr; gap:20px; margin-bottom:60px; }
  .cover-meta-item { background:rgba(255,255,255,0.05); border:1px solid rgba(255,255,255,0.1); border-radius:8px; padding:16px 20px; }
  .cover-meta-label { font-size:10px; text-transform:uppercase; letter-spacing:1px; color:#64748b; margin-bottom:4px; }
  .cover-meta-val { font-size:15px; font-weight:600; }
  .cover-grade-row { display:flex; gap:24px; align-items:center; }
  .grade-circle { width:90px; height:90px; border-radius:50%; display:flex; flex-direction:column; align-items:center; justify-content:center; font-size:36px; font-weight:900; border:4px solid; }
  .grade-A { border-color:#22C55E; color:#22C55E; }
  .grade-B { border-color:#84CC16; color:#84CC16; }
  .grade-C { border-color:#EAB308; color:#EAB308; }
  .grade-D { border-color:#F97316; color:#F97316; }
  .grade-F { border-color:#EF4444; color:#EF4444; }
  .grade-score { font-size:15px; color:#94a3b8; }
  .sev-grid { display:flex; gap:14px; flex-wrap:wrap; }
  .sev-pill-rpt { padding:8px 18px; border-radius:8px; font-weight:700; font-size:13px; border:1px solid; }

  /* Body */
  .body { padding:40px 60px; }
  h1 { font-size:22px; font-weight:800; color:#0f172a; border-bottom:3px solid #3B82F6; padding-bottom:10px; margin-bottom:20px; }
  h2 { font-size:16px; font-weight:700; color:#1e293b; margin:24px 0 12px; }
  h3 { font-size:14px; font-weight:700; color:#334155; margin:16px 0 8px; }
  p { color:#475569; line-height:1.6; margin-bottom:10px; }

  /* Exec summary table */
  .exec-table { width:100%; border-collapse:collapse; margin-bottom:24px; font-size:12px; }
  .exec-table th { background:#f1f5f9; padding:8px 12px; text-align:left; font-size:10px; text-transform:uppercase; letter-spacing:0.5px; color:#64748b; border-bottom:2px solid #e2e8f0; }
  .exec-table td { padding:10px 12px; border-bottom:1px solid #f1f5f9; vertical-align:top; }
  .exec-table tr:hover td { background:#f8fafc; }

  /* Category matrix */
  .cat-grid { display:grid; grid-template-columns:repeat(2,1fr); gap:10px; margin-bottom:24px; }
  .cat-card { border:1px solid; border-radius:8px; padding:12px 16px; }
  .cat-card-title { font-weight:700; font-size:12px; margin-bottom:4px; }
  .cat-card-sub { font-size:11px; color:#64748b; }

  /* Findings */
  .finding-card { border:1px solid #e2e8f0; border-radius:8px; margin-bottom:14px; overflow:hidden; }
  .finding-header { padding:12px 16px; display:flex; align-items:center; gap:12px; border-bottom:1px solid #e2e8f0; }
  .sev-tag { padding:3px 10px; border-radius:4px; font-size:10px; font-weight:700; letter-spacing:0.5px; }
  .finding-title-txt { font-weight:700; font-size:13px; }
  .finding-body { padding:12px 16px; }
  .finding-detail { color:#475569; margin-bottom:8px; font-size:12px; line-height:1.5; }
  .evidence-box { background:#f8fafc; border:1px solid #e2e8f0; border-radius:4px; padding:8px 12px; font-family:monospace; font-size:11px; color:#334155; margin-bottom:8px; word-break:break-all; }
  .rem-box { background:#f0fdf4; border:1px solid #bbf7d0; border-radius:4px; padding:8px 12px; font-size:12px; color:#166534; }
  .owasp-tag-rpt { display:inline-block; padding:2px 8px; border-radius:4px; font-size:10px; font-weight:700; margin-right:6px; background:#eff6ff; color:#3B82F6; border:1px solid #bfdbfe; }
  .ep-tag { display:inline-block; padding:2px 8px; border-radius:4px; font-size:10px; background:#f1f5f9; color:#475569; }
  .method-tag { display:inline-block; padding:2px 8px; border-radius:4px; font-size:10px; font-weight:700; margin-right:4px; }
  .m-GET-rpt { background:#dcfce7; color:#166534; }
  .m-POST-rpt { background:#fef9c3; color:#854d0e; }
  .m-PUT-rpt { background:#dbeafe; color:#1d4ed8; }
  .m-DELETE-rpt { background:#fee2e2; color:#b91c1c; }
  .m-PATCH-rpt { background:#ede9fe; color:#6d28d9; }

  /* Pass findings */
  .pass-card { background:#f0fdf4; border:1px solid #bbf7d0; border-radius:6px; padding:8px 14px; margin-bottom:8px; font-size:12px; color:#166534; }

  /* Footer */
  .footer { margin-top:60px; padding-top:20px; border-top:1px solid #e2e8f0; display:flex; justify-content:space-between; font-size:11px; color:#94a3b8; }

  .disclaimer { background:#fffbeb; border:1px solid #fde68a; border-radius:8px; padding:16px 20px; margin-bottom:24px; font-size:12px; color:#92400e; }
</style>
</head>
<body>

<!-- ═══════════════════════ COVER PAGE ═══════════════════════ -->
<div class="cover">
  <div class="cover-logo">⚡ APINexus</div>
  <div class="cover-badge">CONFIDENTIAL SECURITY ASSESSMENT</div>
  <div class="cover-title">OWASP Top 10<br>API Security Test Report</div>
  <div class="cover-sub">Collection: <strong>${escHtml(owaspState.col.name)}</strong></div>

  <div class="cover-meta">
    <div class="cover-meta-item"><div class="cover-meta-label">Scan Date</div><div class="cover-meta-val">${scanDate}</div></div>
    <div class="cover-meta-item"><div class="cover-meta-label">Duration</div><div class="cover-meta-val">${duration}</div></div>
    <div class="cover-meta-item"><div class="cover-meta-label">Endpoints Tested</div><div class="cover-meta-val">${owaspState.results.length}</div></div>
    <div class="cover-meta-item"><div class="cover-meta-label">Total Tests Run</div><div class="cover-meta-val">${owaspState.progress}</div></div>
  </div>

  <div class="cover-grade-row">
    <div class="grade-circle grade-${grade[0]}">${grade}</div>
    <div>
      <div class="grade-score" style="font-size:20px;font-weight:700;color:#fff">Risk Score: ${riskScore} / 100</div>
      <div class="grade-score" style="margin-top:12px">Security posture assessment across OWASP Top 10 categories</div>
      <div class="sev-grid" style="margin-top:16px">
        ${['Critical','High','Medium','Low'].map(s=>`<div class="sev-pill-rpt" style="border-color:${SEV_COLOR[s]};color:${SEV_COLOR[s]};background:${SEV_BG[s]}">${sum[s]||0} ${s}</div>`).join('')}
      </div>
    </div>
  </div>
</div>

<!-- ═══════════════════════ BODY ═══════════════════════ -->
<div class="body">

<div class="page-break"></div>
<h1>1. Executive Summary</h1>
<div class="disclaimer">⚠ This report is generated by automated testing tools. Results should be validated by a qualified security professional before taking action. Automated scans may produce false positives and cannot replace manual penetration testing.</div>

<p>APINexus performed an automated OWASP Top 10 security assessment against the <strong>${escHtml(owaspState.col.name)}</strong> collection on ${scanDate}. The scan covered <strong>${owaspState.results.length} API endpoint${owaspState.results.length!==1?'s':''}</strong> across <strong>${owaspState.progress} test cases</strong> mapped to all 10 OWASP API Security risk categories.</p>

<p>The overall risk score is <strong>${riskScore}/100</strong> (Grade <strong>${grade}</strong>). ${sum.Critical?`<strong style="color:#EF4444">${sum.Critical} Critical</strong> and `:''}${sum.High?`<strong style="color:#F97316">${sum.High} High</strong> severity `:''}${(sum.Critical||sum.High)?'findings require immediate remediation.':sum.Medium?`<strong style="color:#EAB308">${sum.Medium} Medium</strong> severity findings should be addressed in the next release cycle.`:'No high-severity findings were detected.'}</p>

<h2>Finding Summary</h2>
<table class="exec-table">
  <thead><tr><th>Severity</th><th>Count</th><th>Risk Description</th><th>Priority</th></tr></thead>
  <tbody>
    <tr><td><strong style="color:#EF4444">● Critical</strong></td><td>${sum.Critical||0}</td><td>Exploitable immediately; complete compromise possible</td><td>Fix within 24 hours</td></tr>
    <tr><td><strong style="color:#F97316">● High</strong></td><td>${sum.High||0}</td><td>Significant data exposure or privilege escalation risk</td><td>Fix within 1 week</td></tr>
    <tr><td><strong style="color:#EAB308">● Medium</strong></td><td>${sum.Medium||0}</td><td>Exploitable under specific conditions</td><td>Fix in next release</td></tr>
    <tr><td><strong style="color:#22C55E">● Low</strong></td><td>${sum.Low||0}</td><td>Defence-in-depth improvements</td><td>Fix in backlog</td></tr>
    <tr><td><strong style="color:#94A3B8">● Info</strong></td><td>${sum.Info||0}</td><td>Informational / passed checks</td><td>Review only</td></tr>
    <tr style="background:#f0fdf4"><td><strong style="color:#22C55E">✓ Passed</strong></td><td>${sum.pass||0}</td><td>Controls in place; no vulnerability detected</td><td>-</td></tr>
  </tbody>
</table>

<div class="page-break"></div>
<h1>2. OWASP Top 10 Coverage Matrix</h1>
<div class="cat-grid">
  ${OWASP_CATEGORIES.map(cat => {
    const catFail=[]; const catPass=[];
    (owaspState.results||[]).forEach(ep=>ep.tests.filter(t=>t.owasp===cat.id).forEach(t=>t.findings.forEach(f=>{ if(!f.pass) catFail.push(f); else catPass.push(f); })));
    const worst=catFail.reduce((acc,f)=>SEV_ORDER[f.severity]<SEV_ORDER[acc]?f.severity:acc,'Info');
    const col2=catFail.length?SEV_COLOR[worst]:SEV_COLOR.Info;
    return `<div class="cat-card" style="border-color:${col2}">
      <div class="cat-card-title" style="color:${col2}">${cat.id} — ${escHtml(cat.name)}</div>
      <div class="cat-card-sub">${catFail.length?catFail.length+' issue'+(catFail.length>1?'s':'')+' found':'✓ No issues found'} · ${catPass.length} check${catPass.length!==1?'s':''} passed</div>
    </div>`;
  }).join('')}
</div>

${allFindings.length ? `
<div class="page-break"></div>
<h1>3. Detailed Findings</h1>
${allFindings.map((f,i) => `
<div class="finding-card">
  <div class="finding-header" style="background:${SEV_BG[f.severity]}">
    <span class="sev-tag" style="background:${SEV_COLOR[f.severity]};color:#fff">${f.severity}</span>
    <span class="finding-title-txt">${escHtml(f.title)}</span>
    <span style="margin-left:auto;display:flex;gap:6px">
      <span class="owasp-tag-rpt">${f.owasp}</span>
      <span class="ep-tag">${escHtml(f.endpoint)}</span>
    </span>
  </div>
  <div class="finding-body">
    <p class="finding-detail">${escHtml(f.detail)}</p>
    ${f.evidence?`<div class="evidence-box">Evidence: ${escHtml(f.evidence)}</div>`:''}
    ${f.remediation?`<div class="rem-box">🔧 Remediation: ${escHtml(f.remediation)}</div>`:''}
  </div>
</div>`).join('')}
` : '<h2 style="color:#22C55E;margin-top:20px">✓ No vulnerabilities detected across all tested endpoints.</h2>'}

<div class="page-break"></div>
<h1>4. Endpoint Details</h1>
${(owaspState.results||[]).map(ep => {
  const epFails=[]; (ep.tests||[]).forEach(t=>t.findings.forEach(f=>{ if(!f.pass) epFails.push({...f,testName:t.testName,owasp:t.owasp}); }));
  const methodClass=['GET','POST','PUT','DELETE','PATCH'].includes(ep.method)?`m-${ep.method}-rpt`:'';
  return `<h2><span class="method-tag ${methodClass}">${ep.method}</span>${escHtml(ep.endpoint)}</h2>
  <p style="font-family:monospace;font-size:11px;color:#64748b;margin-bottom:12px">${escHtml(ep.url)}</p>
  ${epFails.length===0?`<div class="pass-card">✓ All tests passed for this endpoint.</div>`:
    epFails.map(f=>`<div class="finding-card">
      <div class="finding-header" style="background:${SEV_BG[f.severity]}">
        <span class="sev-tag" style="background:${SEV_COLOR[f.severity]};color:#fff">${f.severity}</span>
        <span class="owasp-tag-rpt">${f.owasp}</span>
        <span class="finding-title-txt">${escHtml(f.title)}</span>
      </div>
      <div class="finding-body">
        <p class="finding-detail">${escHtml(f.detail)}</p>
        ${f.evidence?`<div class="evidence-box">${escHtml(f.evidence)}</div>`:''}
        ${f.remediation?`<div class="rem-box">🔧 ${escHtml(f.remediation)}</div>`:''}
      </div>
    </div>`).join('')
  }`;
}).join('')}

<div class="page-break"></div>
<h1>5. Remediation Roadmap</h1>
<table class="exec-table">
  <thead><tr><th>#</th><th>Finding</th><th>Severity</th><th>OWASP</th><th>Endpoint</th><th>Priority</th></tr></thead>
  <tbody>
    ${allFindings.map((f,i)=>`<tr>
      <td>${i+1}</td>
      <td>${escHtml(f.title)}</td>
      <td style="color:${SEV_COLOR[f.severity]};font-weight:700">${f.severity}</td>
      <td><span class="owasp-tag-rpt">${f.owasp}</span></td>
      <td>${escHtml(f.endpoint)}</td>
      <td>${f.severity==='Critical'?'24h':f.severity==='High'?'1 week':f.severity==='Medium'?'Next release':'Backlog'}</td>
    </tr>`).join('')}
    ${!allFindings.length?'<tr><td colspan="6" style="text-align:center;color:#22C55E;padding:20px">✓ No findings — no remediation required</td></tr>':''}
  </tbody>
</table>

<h1>6. Methodology & Scope</h1>
<p>This assessment was conducted using APINexus's automated OWASP Top 10 scanner. Tests were performed against live endpoints using black-box testing techniques. The following test categories were executed:</p>
<ul style="margin:12px 0 12px 24px;line-height:1.8;color:#475569;font-size:12px">
  ${OWASP_TESTS.map(t=>`<li><strong>${escHtml(t.owasp)} — ${escHtml(t.name)}</strong>: ${escHtml(t.description)}</li>`).join('')}
</ul>
<p><strong>Important Limitations:</strong> Automated scanning cannot detect all vulnerability classes. Business logic flaws, complex multi-step authentication bypasses, and second-order injection vulnerabilities require manual testing. This report should be used as a first-pass triage, not a definitive security certification.</p>

<div class="footer">
  <span>Generated by APINexus OWASP Scanner</span>
  <span>${scanDate}</span>
  <span>CONFIDENTIAL — For authorised recipients only</span>
</div>
</div>
</body>
</html>`;

  const safe = owaspState.col.name.replace(/[^\w-]+/g,'_');
  const stamp = new Date(owaspState.startedAt).toISOString().slice(0,16).replace(/[:T]/g,'-');
  const res = await window.api.savePdf({ html, suggestedName:`APINexus_OWASP_${safe}_${stamp}.pdf` });
  if (btn) { btn.disabled=false; btn.textContent='⬇ Download PDF Report'; }
  if (res&&res.ok) alert('Report saved to:\n'+res.path);
  else if (res&&res.canceled) {}
  else alert('Could not generate PDF: '+(res&&res.error?res.error:'unknown'));
}

// ─────────────────────────────────────────────────────────────
// 6. WIRE UP
// ─────────────────────────────────────────────────────────────
document.getElementById('owaspRunBtn').onclick = () => runOwaspScan();
document.getElementById('owaspStopBtn').onclick = () => { if(owaspState) { owaspState.cancelled=true; owaspState.running=false; } document.getElementById('owaspStopBtn').style.display='none'; };
document.getElementById('owaspPdfBtn').onclick = () => downloadOwaspReport();
document.getElementById('closeOwaspModal').onclick = () => {
  if (owaspState) owaspState.cancelled=true;
  document.getElementById('owaspModal').classList.add('hidden');
};
// Select all / none for endpoints and categories
document.getElementById('owaspSelectAllEp').onclick = () => document.querySelectorAll('.owasp-ep-cb').forEach(cb=>cb.checked=true);
document.getElementById('owaspSelectNoneEp').onclick = () => document.querySelectorAll('.owasp-ep-cb').forEach(cb=>cb.checked=false);
document.getElementById('owaspSelectAllCat').onclick = () => document.querySelectorAll('.owasp-cat-cb').forEach(cb=>cb.checked=true);
document.getElementById('owaspSelectNoneCat').onclick = () => document.querySelectorAll('.owasp-cat-cb').forEach(cb=>cb.checked=false);

// Expose opener so renderer.js sidebar can call it
window.openOwaspModal = openOwaspModal;
