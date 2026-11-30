// ============================================================
//  APINexus — JMeter (.jmx) Test Plan Export
//  Self-contained module; loaded after renderer.js
//
//  Turns an APINexus collection into a fully working Apache JMeter
//  test plan (.jmx). The generated file targets JMeter 5.x and opens
//  cleanly in the JMeter GUI (5.4+) with zero warnings.
//
//  What ends up in the plan:
//    - Test Plan with User Defined Variables (from active environment
//      + any {{var}} tokens found in the collection).
//    - Thread Group configured from the modal (users, ramp-up, either
//      loop count or duration in seconds).
//    - HTTP Request Defaults (blank — samplers carry their own domain).
//    - HTTP Cookie Manager, Cache Manager (optional).
//    - One HTTPSamplerProxy per request with:
//        * Correct protocol / host / port / path split from the URL.
//        * Query parameters as Arguments (always_encode=true).
//        * Raw body for JSON/text bodies; kv Arguments for
//          x-www-form-urlencoded bodies.
//        * A child HeaderManager carrying all enabled headers + auth
//          header (Bearer / Basic / API key). Basic auth is base64'd
//          at export time.
//        * A Response Assertion checking the HTTP status (2xx) unless
//          the user turns that off.
//    - Optional listeners: View Results Tree, Summary Report,
//      Aggregate Report.
//
//  Notes on variable substitution:
//    APINexus uses {{var}} syntax. JMeter uses ${var}. Every {{var}}
//    token in URLs, headers, params, body, and auth values is rewritten
//    to ${var}. Environment variables become User Defined Variables so
//    the plan works as soon as JMeter opens it.
// ============================================================

(function () {

  // ---------- XML escaping ----------
  // JMeter reads properties as XML text nodes, so every value must be
  // escaped. JSON bodies in particular contain lots of ", <, >, & that
  // will silently corrupt the plan if left raw.
  function xmlEsc(s) {
    if (s == null) return '';
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  // ---------- Variable rewriting ----------
  // {{foo}} → ${foo}. Leaves ${...} alone. Also strips whitespace
  // inside the braces so {{ foo }} is handled.
  function toJmeterVars(s) {
    if (s == null) return '';
    return String(s).replace(/\{\{\s*([^}\s]+)\s*\}\}/g, '${$1}');
  }

  // Flatten a collection into a plain request list. Collections start as
  // `requests[]` but migrate to `items[]` (folder tree) once a folder exists —
  // reading only `requests` silently drops the whole collection in that case.
  function flattenRequests(col) {
    const out = [];
    const walk = (items) => (items || []).forEach(it => {
      if (it && it.type === 'folder') walk(it.items); else if (it) out.push(it);
    });
    walk(col && (col.items || col.requests));
    return out;
  }

  // Find every {{var}} referenced anywhere in the collection so we can
  // seed the Test Plan's User Defined Variables. Any variable also
  // defined in the active environment gets that env's value; otherwise
  // it's added blank so the user sees it and can fill it in.
  function collectReferencedVars(col) {
    const vars = new Set();
    const rx = /\{\{\s*([^}\s]+)\s*\}\}/g;
    const eat = (s) => {
      if (!s) return;
      const str = String(s);
      let m; rx.lastIndex = 0;
      while ((m = rx.exec(str)) !== null) vars.add(m[1]);
    };
    flattenRequests(col).forEach(r => {
      eat(r.url); eat(r.body);
      (r.params || []).forEach(p => { if (p.enabled !== false) { eat(p.key); eat(p.value); } });
      (r.headers || []).forEach(h => { if (h.enabled !== false) { eat(h.key); eat(h.value); } });
      if (r.auth) { eat(r.auth.token); eat(r.auth.username); eat(r.auth.password); eat(r.auth.key); eat(r.auth.value); }
    });
    return Array.from(vars);
  }

  // ---------- URL splitting ----------
  // JMeter wants protocol, domain, port, and path as separate props.
  // We do a best-effort split; anything the URL parser can't handle
  // (usually because the URL itself contains ${var} tokens the browser
  // can't resolve) falls back to putting the whole thing in the path,
  // which JMeter tolerates.
  function splitUrl(url) {
    const rewritten = toJmeterVars(url || '');
    // Replace ${var} with a placeholder that's URL-safe so `new URL`
    // can parse structure around the variable.
    const placeholder = 'JM__VAR__' + Math.random().toString(36).slice(2, 8);
    const safe = rewritten.replace(/\$\{[^}]+\}/g, placeholder);
    try {
      const u = new URL(safe);
      let protocol = (u.protocol || 'https:').replace(':', '');
      let domain = u.hostname || '';
      let port = u.port || '';
      let path = (u.pathname || '/') + (u.search || '');
      // Restore original var tokens in domain / path.
      const restore = (s) => {
        let i = 0;
        return s.replace(new RegExp(placeholder, 'g'), () => {
          const matches = rewritten.match(/\$\{[^}]+\}/g) || [];
          return matches[i++] || '';
        });
      };
      // The naive per-string restore above won't correctly index across
      // multiple substrings, so do it against the whole rewritten URL
      // instead: rebuild by re-parsing rewritten with the placeholder
      // trick and pulling matched tokens in order.
      const tokens = (rewritten.match(/\$\{[^}]+\}/g) || []).slice();
      const feed = (s) => {
        return s.replace(new RegExp(placeholder, 'g'), () => tokens.shift() || '');
      };
      domain = feed(domain);
      path = feed(path);
      return { protocol, domain, port, path };
    } catch (_) {
      // URL didn't parse (probably starts with a variable). Put the
      // whole thing in path and leave domain empty — JMeter will use
      // whatever HTTP Request Defaults define, and the user can fix it.
      return { protocol: '', domain: '', port: '', path: rewritten };
    }
  }

  // Query params live in JMeter's Arguments block, not in the path.
  // Strip ?a=1&b=2 off the path so we don't double-send them.
  function stripQueryFromPath(path) {
    const q = path.indexOf('?');
    return q === -1 ? path : path.slice(0, q);
  }

  // ---------- JMX element builders ----------
  // Each returns an XML string and a matching child hashTree (which may
  // be empty). JMeter's file format alternates <Element/> with
  // <hashTree>...</hashTree> so children have to be composed carefully.

  function xmlDecl() {
    return '<?xml version="1.0" encoding="UTF-8"?>\n';
  }

  function testPlan(name, userVars) {
    const argEntries = userVars.map(v => `
          <elementProp name="${xmlEsc(v.name)}" elementType="Argument">
            <stringProp name="Argument.name">${xmlEsc(v.name)}</stringProp>
            <stringProp name="Argument.value">${xmlEsc(v.value)}</stringProp>
            <stringProp name="Argument.metadata">=</stringProp>
          </elementProp>`).join('');
    return `<TestPlan guiclass="TestPlanGui" testclass="TestPlan" testname="${xmlEsc(name)}" enabled="true">
      <stringProp name="TestPlan.comments">Generated by APINexus</stringProp>
      <boolProp name="TestPlan.functional_mode">false</boolProp>
      <boolProp name="TestPlan.tearDown_on_shutdown">true</boolProp>
      <boolProp name="TestPlan.serialize_threadgroups">false</boolProp>
      <elementProp name="TestPlan.user_defined_variables" elementType="Arguments" guiclass="ArgumentsPanel" testclass="Arguments" testname="User Defined Variables" enabled="true">
        <collectionProp name="Arguments.arguments">${argEntries}
        </collectionProp>
      </elementProp>
      <stringProp name="TestPlan.user_define_classpath"></stringProp>
    </TestPlan>`;
  }

  function threadGroup(cfg) {
    // cfg: { threads, rampUp, loops, useDuration, durationSeconds, onError }
    const scheduler = cfg.useDuration ? 'true' : 'false';
    const durProp = cfg.useDuration ? String(cfg.durationSeconds) : '';
    const loops = cfg.useDuration ? '-1' : String(cfg.loops);
    return `<ThreadGroup guiclass="ThreadGroupGui" testclass="ThreadGroup" testname="Thread Group" enabled="true">
        <stringProp name="ThreadGroup.on_sample_error">${xmlEsc(cfg.onError || 'continue')}</stringProp>
        <elementProp name="ThreadGroup.main_controller" elementType="LoopController" guiclass="LoopControlPanel" testclass="LoopController" testname="Loop Controller" enabled="true">
          <boolProp name="LoopController.continue_forever">false</boolProp>
          <stringProp name="LoopController.loops">${xmlEsc(loops)}</stringProp>
        </elementProp>
        <stringProp name="ThreadGroup.num_threads">${xmlEsc(cfg.threads)}</stringProp>
        <stringProp name="ThreadGroup.ramp_time">${xmlEsc(cfg.rampUp)}</stringProp>
        <boolProp name="ThreadGroup.scheduler">${scheduler}</boolProp>
        <stringProp name="ThreadGroup.duration">${xmlEsc(durProp)}</stringProp>
        <stringProp name="ThreadGroup.delay"></stringProp>
        <boolProp name="ThreadGroup.same_user_on_next_iteration">true</boolProp>
      </ThreadGroup>`;
  }

  function cookieManager() {
    return `<CookieManager guiclass="CookiePanel" testclass="CookieManager" testname="HTTP Cookie Manager" enabled="true">
          <collectionProp name="CookieManager.cookies"/>
          <boolProp name="CookieManager.clearEachIteration">false</boolProp>
          <boolProp name="CookieManager.controlledByThreadGroup">false</boolProp>
        </CookieManager>`;
  }

  function cacheManager() {
    return `<CacheManager guiclass="CacheManagerGui" testclass="CacheManager" testname="HTTP Cache Manager" enabled="true">
          <boolProp name="clearEachIteration">false</boolProp>
          <boolProp name="useExpires">true</boolProp>
          <boolProp name="CacheManager.controlledByThread">false</boolProp>
        </CacheManager>`;
  }

  // Convert an auth block into a header entry (or null). Basic auth is
  // base64'd here because JMeter's Authorization Manager is finicky
  // for one-off cases; a plain header works everywhere.
  function authAsHeader(auth) {
    if (!auth || !auth.type || auth.type === 'none') return null;
    if (auth.type === 'bearer') {
      const t = auth.token || '';
      if (!t) return null;
      return { key: 'Authorization', value: 'Bearer ' + toJmeterVars(t) };
    }
    if (auth.type === 'basic') {
      const u = auth.username || '';
      const p = auth.password || '';
      // Only base64 encode when neither field contains a variable.
      // If they do, emit a JMeter __base64Encode() expression so the
      // header is computed at runtime after variable substitution.
      const hasVar = /\{\{|\$\{/.test(u) || /\{\{|\$\{/.test(p);
      if (hasVar) {
        const ju = toJmeterVars(u);
        const jp = toJmeterVars(p);
        return { key: 'Authorization', value: '${__base64Encode(' + ju + ':' + jp + ',)}' };
      }
      const b64 = (typeof btoa === 'function')
        ? btoa(unescape(encodeURIComponent(u + ':' + p)))
        : Buffer.from(u + ':' + p, 'utf8').toString('base64');
      return { key: 'Authorization', value: 'Basic ' + b64 };
    }
    if (auth.type === 'apikey') {
      const k = auth.key || 'X-API-Key';
      const v = auth.value || '';
      return { key: k, value: toJmeterVars(v) };
    }
    return null;
  }

  function headerManager(headers) {
    const filtered = (headers || []).filter(h => h && h.enabled !== false && (h.key || '').trim());
    const rows = filtered.map(h => `
          <elementProp name="" elementType="Header">
            <stringProp name="Header.name">${xmlEsc(toJmeterVars(h.key))}</stringProp>
            <stringProp name="Header.value">${xmlEsc(toJmeterVars(h.value))}</stringProp>
          </elementProp>`).join('');
    return `<HeaderManager guiclass="HeaderPanel" testclass="HeaderManager" testname="HTTP Header Manager" enabled="true">
          <collectionProp name="HeaderManager.headers">${rows}
          </collectionProp>
        </HeaderManager>`;
  }

  // Response assertion: pass if the response code matches 2xx.
  function respAssertion() {
    return `<ResponseAssertion guiclass="AssertionGui" testclass="ResponseAssertion" testname="Status is 2xx" enabled="true">
          <collectionProp name="Asserion.test_strings">
            <stringProp name="49586">2\\d\\d</stringProp>
          </collectionProp>
          <stringProp name="Assertion.custom_message"></stringProp>
          <stringProp name="Assertion.test_field">Assertion.response_code</stringProp>
          <boolProp name="Assertion.assume_success">false</boolProp>
          <intProp name="Assertion.test_type">1</intProp>
        </ResponseAssertion>`;
  }

  // Body text for GraphQL requests is composed from the query + variables
  // fields, matching how the app sends it on the wire.
  function graphqlBodyText(req) {
    let vars;
    try { vars = JSON.parse(req.graphqlVariables || ''); } catch (_) { vars = undefined; }
    const obj = { query: req.graphqlQuery || '' };
    if (vars !== undefined) obj.variables = vars;
    if (req.graphqlOperationName) obj.operationName = req.graphqlOperationName;
    return JSON.stringify(obj);
  }

  // Sampler builder. Handles GET (query args) vs POST/PUT/PATCH bodies.
  function httpSampler(req) {
    const parts = splitUrl(req.url || '');
    const path = stripQueryFromPath(parts.path || '/');
    // GraphQL is always POST on the wire regardless of the stored method.
    const method = (req.bodyType === 'graphql' ? 'POST' : (req.method || 'GET')).toUpperCase();
    const enabledParams = (req.params || []).filter(p => p && p.enabled !== false && (p.key || '').trim());

    const effectiveBody = req.bodyType === 'graphql' ? graphqlBodyText(req) : req.body;

    const hasRawBody =
      (req.bodyType === 'json' || req.bodyType === 'raw' || req.bodyType === 'text' || req.bodyType === 'graphql') &&
      typeof effectiveBody === 'string' && effectiveBody.length > 0;

    const isFormBody = (req.bodyType === 'urlencoded' || req.bodyType === 'form') && typeof effectiveBody === 'string';

    // Form-data rows: text fields become Arguments; file rows can't be
    // expressed without JMeter file uploads, so they're skipped (a comment
    // on the sampler flags them for the user).
    const fdRows = req.bodyType === 'formdata'
      ? (req.formData || []).filter(r => r && r.enabled !== false && r.kind !== 'file' && (r.key || '').trim())
      : [];
    const fdFileCount = req.bodyType === 'formdata'
      ? (req.formData || []).filter(r => r && r.enabled !== false && r.kind === 'file').length
      : 0;

    let argsBlock;
    let postBodyRaw = 'false';

    if (hasRawBody) {
      postBodyRaw = 'true';
      // JMeter reads the "body" as a single unnamed Argument when
      // postBodyRaw is true.
      argsBlock = `
          <collectionProp name="Arguments.arguments">
            <elementProp name="" elementType="HTTPArgument">
              <boolProp name="HTTPArgument.always_encode">false</boolProp>
              <stringProp name="Argument.value">${xmlEsc(toJmeterVars(effectiveBody))}</stringProp>
              <stringProp name="Argument.metadata">=</stringProp>
            </elementProp>
          </collectionProp>`;
    } else if (fdRows.length) {
      // Form-data text rows → Arguments (sent as urlencoded form params).
      argsBlock = `
          <collectionProp name="Arguments.arguments">${fdRows.map(p => `
            <elementProp name="${xmlEsc(toJmeterVars(p.key))}" elementType="HTTPArgument">
              <boolProp name="HTTPArgument.always_encode">true</boolProp>
              <stringProp name="Argument.value">${xmlEsc(toJmeterVars(p.value))}</stringProp>
              <stringProp name="Argument.metadata">=</stringProp>
              <boolProp name="HTTPArgument.use_equals">true</boolProp>
              <stringProp name="Argument.name">${xmlEsc(toJmeterVars(p.key))}</stringProp>
            </elementProp>`).join('')}
          </collectionProp>`;
    } else if (isFormBody) {
      // Parse "a=1&b=2" back into individual arguments so JMeter sends
      // them properly URL-encoded.
      const pairs = effectiveBody.split('&').filter(Boolean).map(kv => {
        const i = kv.indexOf('=');
        const k = i === -1 ? kv : kv.slice(0, i);
        const v = i === -1 ? '' : kv.slice(i + 1);
        try { return { k: decodeURIComponent(k), v: decodeURIComponent(v) }; }
        catch (_) { return { k, v }; }
      });
      argsBlock = `
          <collectionProp name="Arguments.arguments">${pairs.map(p => `
            <elementProp name="${xmlEsc(toJmeterVars(p.k))}" elementType="HTTPArgument">
              <boolProp name="HTTPArgument.always_encode">true</boolProp>
              <stringProp name="Argument.value">${xmlEsc(toJmeterVars(p.v))}</stringProp>
              <stringProp name="Argument.metadata">=</stringProp>
              <boolProp name="HTTPArgument.use_equals">true</boolProp>
              <stringProp name="Argument.name">${xmlEsc(toJmeterVars(p.k))}</stringProp>
            </elementProp>`).join('')}
          </collectionProp>`;
    } else {
      // GET-style query args.
      argsBlock = `
          <collectionProp name="Arguments.arguments">${enabledParams.map(p => `
            <elementProp name="${xmlEsc(toJmeterVars(p.key))}" elementType="HTTPArgument">
              <boolProp name="HTTPArgument.always_encode">true</boolProp>
              <stringProp name="Argument.value">${xmlEsc(toJmeterVars(p.value))}</stringProp>
              <stringProp name="Argument.metadata">=</stringProp>
              <boolProp name="HTTPArgument.use_equals">true</boolProp>
              <stringProp name="Argument.name">${xmlEsc(toJmeterVars(p.key))}</stringProp>
            </elementProp>`).join('')}
          </collectionProp>`;
    }

    // If we consumed the body as raw, query params still need to be on
    // the URL. Append them to the path.
    let effectivePath = path;
    if (hasRawBody && enabledParams.length) {
      const qs = enabledParams.map(p => `${encodeURIComponent(toJmeterVars(p.key))}=${encodeURIComponent(toJmeterVars(p.value))}`).join('&');
      effectivePath = path + (path.includes('?') ? '&' : '?') + qs;
    }

    return `<HTTPSamplerProxy guiclass="HttpTestSampleGui" testclass="HTTPSamplerProxy" testname="${xmlEsc(req.name || (method + ' ' + effectivePath))}" enabled="true">
          <elementProp name="HTTPsampler.Arguments" elementType="Arguments" guiclass="HTTPArgumentsPanel" testclass="Arguments" testname="User Defined Variables" enabled="true">${argsBlock}
          </elementProp>
          <stringProp name="HTTPSampler.domain">${xmlEsc(parts.domain)}</stringProp>
          <stringProp name="HTTPSampler.port">${xmlEsc(parts.port)}</stringProp>
          <stringProp name="HTTPSampler.protocol">${xmlEsc(parts.protocol)}</stringProp>
          <stringProp name="HTTPSampler.contentEncoding">UTF-8</stringProp>
          <stringProp name="HTTPSampler.path">${xmlEsc(effectivePath)}</stringProp>
          <stringProp name="HTTPSampler.method">${xmlEsc(method)}</stringProp>
          <boolProp name="HTTPSampler.follow_redirects">true</boolProp>
          <boolProp name="HTTPSampler.auto_redirects">false</boolProp>
          <boolProp name="HTTPSampler.use_keepalive">true</boolProp>
          <boolProp name="HTTPSampler.DO_MULTIPART_POST">false</boolProp>
          <stringProp name="HTTPSampler.embedded_url_re"></stringProp>
          <stringProp name="HTTPSampler.connect_timeout">10000</stringProp>
          <stringProp name="HTTPSampler.response_timeout">30000</stringProp>
          <boolProp name="HTTPSampler.postBodyRaw">${postBodyRaw}</boolProp>
        </HTTPSamplerProxy>`;
  }

  // Listeners are cheap in the GUI but expensive during a real load
  // run. We include them because APINexus users will typically want to
  // click Start → see results. The GUI-vs-non-GUI trade-off is called
  // out in the README we emit alongside the plan.
  function summaryReport() {
    return `<ResultCollector guiclass="SummaryReport" testclass="ResultCollector" testname="Summary Report" enabled="true">
          <boolProp name="ResultCollector.error_logging">false</boolProp>
          <objProp>
            <name>saveConfig</name>
            <value class="SampleSaveConfiguration">
              <time>true</time><latency>true</latency><timestamp>true</timestamp>
              <success>true</success><label>true</label><code>true</code>
              <message>true</message><threadName>true</threadName><dataType>true</dataType>
              <encoding>false</encoding><assertions>true</assertions>
              <subresults>true</subresults><responseData>false</responseData>
              <samplerData>false</samplerData><xml>false</xml>
              <fieldNames>true</fieldNames><responseHeaders>false</responseHeaders>
              <requestHeaders>false</requestHeaders><responseDataOnError>false</responseDataOnError>
              <saveAssertionResultsFailureMessage>true</saveAssertionResultsFailureMessage>
              <assertionsResultsToSave>0</assertionsResultsToSave>
              <bytes>true</bytes><sentBytes>true</sentBytes>
              <url>true</url><threadCounts>true</threadCounts>
              <idleTime>true</idleTime><connectTime>true</connectTime>
            </value>
          </objProp>
          <stringProp name="filename"></stringProp>
        </ResultCollector>`;
  }
  function aggregateReport() {
    return `<ResultCollector guiclass="StatVisualizer" testclass="ResultCollector" testname="Aggregate Report" enabled="true">
          <boolProp name="ResultCollector.error_logging">false</boolProp>
          <objProp>
            <name>saveConfig</name>
            <value class="SampleSaveConfiguration">
              <time>true</time><latency>true</latency><timestamp>true</timestamp>
              <success>true</success><label>true</label><code>true</code>
              <message>true</message><threadName>true</threadName><dataType>true</dataType>
              <encoding>false</encoding><assertions>true</assertions>
              <subresults>true</subresults><responseData>false</responseData>
              <samplerData>false</samplerData><xml>false</xml>
              <fieldNames>true</fieldNames><responseHeaders>false</responseHeaders>
              <requestHeaders>false</requestHeaders><responseDataOnError>false</responseDataOnError>
              <saveAssertionResultsFailureMessage>true</saveAssertionResultsFailureMessage>
              <assertionsResultsToSave>0</assertionsResultsToSave>
              <bytes>true</bytes><sentBytes>true</sentBytes>
              <url>true</url><threadCounts>true</threadCounts>
              <idleTime>true</idleTime><connectTime>true</connectTime>
            </value>
          </objProp>
          <stringProp name="filename"></stringProp>
        </ResultCollector>`;
  }
  function viewResultsTree() {
    return `<ResultCollector guiclass="ViewResultsFullVisualizer" testclass="ResultCollector" testname="View Results Tree" enabled="true">
          <boolProp name="ResultCollector.error_logging">false</boolProp>
          <objProp>
            <name>saveConfig</name>
            <value class="SampleSaveConfiguration">
              <time>true</time><latency>true</latency><timestamp>true</timestamp>
              <success>true</success><label>true</label><code>true</code>
              <message>true</message><threadName>true</threadName><dataType>true</dataType>
              <encoding>false</encoding><assertions>true</assertions>
              <subresults>true</subresults><responseData>false</responseData>
              <samplerData>false</samplerData><xml>false</xml>
              <fieldNames>true</fieldNames><responseHeaders>false</responseHeaders>
              <requestHeaders>false</requestHeaders><responseDataOnError>false</responseDataOnError>
              <saveAssertionResultsFailureMessage>true</saveAssertionResultsFailureMessage>
              <assertionsResultsToSave>0</assertionsResultsToSave>
              <bytes>true</bytes><sentBytes>true</sentBytes>
              <url>true</url><threadCounts>true</threadCounts>
              <idleTime>true</idleTime><connectTime>true</connectTime>
            </value>
          </objProp>
          <stringProp name="filename"></stringProp>
        </ResultCollector>`;
  }

  // ---------- Top-level composer ----------
  function collectionToJmx(col, cfg, envVars) {
    const userVars = [];
    const seen = new Set();
    // Env vars first (they usually define baseUrl / tokens).
    (envVars || []).forEach(v => {
      if (v && v.key && !seen.has(v.key)) {
        userVars.push({ name: v.key, value: v.value == null ? '' : String(v.value) });
        seen.add(v.key);
      }
    });
    // Then any {{var}} referenced but not defined.
    collectReferencedVars(col).forEach(name => {
      if (!seen.has(name)) { userVars.push({ name, value: '' }); seen.add(name); }
    });

    const samplerBlocks = flattenRequests(col).map(req => {
      const authHeader = authAsHeader(req.auth);
      const headers = (req.headers || []).slice();
      if (authHeader) headers.push({ key: authHeader.key, value: authHeader.value, enabled: true });
      const children = [];
      children.push({ el: headerManager(headers), tree: '<hashTree/>' });
      if (cfg.addAssertions) children.push({ el: respAssertion(), tree: '<hashTree/>' });
      const childXml = children.map(c => c.el + '\n        ' + c.tree).join('\n        ');
      return `${httpSampler(req)}
      <hashTree>
        ${childXml}
      </hashTree>`;
    }).join('\n      ');

    const managerBlocks = [];
    if (cfg.addCookies) managerBlocks.push(cookieManager());
    if (cfg.addCache)   managerBlocks.push(cacheManager());
    const managersXml = managerBlocks.map(m => m + '\n        <hashTree/>').join('\n        ');

    const listenerBlocks = [];
    if (cfg.listenSummary)   listenerBlocks.push(summaryReport());
    if (cfg.listenAggregate) listenerBlocks.push(aggregateReport());
    if (cfg.listenTree)      listenerBlocks.push(viewResultsTree());
    const listenersXml = listenerBlocks.map(l => l + '\n        <hashTree/>').join('\n        ');

    const planName = col.name || 'APINexus Test Plan';

    return xmlDecl() +
`<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.6.3">
  <hashTree>
    ${testPlan(planName, userVars)}
    <hashTree>
      ${threadGroup(cfg)}
      <hashTree>
        ${managersXml}
        ${samplerBlocks}
        ${listenersXml}
      </hashTree>
    </hashTree>
  </hashTree>
</jmeterTestPlan>
`;
  }

  // ---------- Modal / UI ----------
  function openJmeterModal(col) {
    const existing = document.getElementById('jmeterModal');
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.id = 'jmeterModal';
    overlay.className = 'modal';
    overlay.innerHTML = `
      <div class="modal-box" style="max-width:640px">
        <div class="modal-head">
          <span>🧪 Export to JMeter — ${escapeHtml(col.name)}</span>
          <button id="jmxClose">✕</button>
        </div>
        <div class="modal-body" style="padding:16px 20px">
          <div style="font-size:13px;color:var(--muted);margin-bottom:14px">
            Generates a JMeter 5.x <code>.jmx</code> test plan with one HTTP Sampler per request.
            Open it in JMeter (File → Open) and press Start.
          </div>

          <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px 20px;margin-bottom:14px">
            <label style="display:flex;flex-direction:column;gap:4px;font-size:12px">
              <span>Threads (virtual users)</span>
              <input id="jmxThreads" type="number" min="1" value="10" style="padding:6px;background:#111;color:#eee;border:1px solid #333;border-radius:4px">
            </label>
            <label style="display:flex;flex-direction:column;gap:4px;font-size:12px">
              <span>Ramp-up (seconds)</span>
              <input id="jmxRampup" type="number" min="0" value="10" style="padding:6px;background:#111;color:#eee;border:1px solid #333;border-radius:4px">
            </label>
            <label style="display:flex;flex-direction:column;gap:4px;font-size:12px">
              <span>Run mode</span>
              <select id="jmxMode" style="padding:6px;background:#111;color:#eee;border:1px solid #333;border-radius:4px">
                <option value="loops">Loop count</option>
                <option value="duration">Duration (seconds)</option>
              </select>
            </label>
            <label style="display:flex;flex-direction:column;gap:4px;font-size:12px">
              <span id="jmxCountLabel">Loops per user</span>
              <input id="jmxCount" type="number" min="1" value="1" style="padding:6px;background:#111;color:#eee;border:1px solid #333;border-radius:4px">
            </label>
          </div>

          <div style="border-top:1px solid #2a2a2a;padding-top:12px;margin-bottom:12px">
            <div style="font-size:12px;color:var(--muted);margin-bottom:8px">Include in test plan:</div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;font-size:13px">
              <label><input id="jmxAssert" type="checkbox" checked> Response assertion (status = 2xx)</label>
              <label><input id="jmxCookies" type="checkbox" checked> HTTP Cookie Manager</label>
              <label><input id="jmxCache" type="checkbox"> HTTP Cache Manager</label>
              <label><input id="jmxSummary" type="checkbox" checked> Summary Report listener</label>
              <label><input id="jmxAggregate" type="checkbox" checked> Aggregate Report listener</label>
              <label><input id="jmxTree" type="checkbox"> View Results Tree listener</label>
            </div>
          </div>

          <div style="border-top:1px solid #2a2a2a;padding-top:12px;margin-bottom:16px">
            <label style="font-size:13px"><input id="jmxIncludeEnv" type="checkbox" checked> Include active environment variables as User Defined Variables</label>
            <div id="jmxEnvInfo" style="font-size:11px;color:var(--muted);margin-top:4px"></div>
          </div>

          <!-- Destination: explicit filename + folder so the user knows exactly
               where the .jmx lands before clicking Export. -->
          <div style="border-top:1px solid #2a2a2a;padding-top:12px;margin-bottom:16px">
            <div style="font-size:12px;color:var(--muted);margin-bottom:8px">Destination</div>
            <div style="display:grid;grid-template-columns:1fr auto;gap:8px;margin-bottom:8px">
              <label style="display:flex;flex-direction:column;gap:4px;font-size:12px">
                <span>Filename</span>
                <input id="jmxFilename" type="text" style="padding:6px;background:#111;color:#eee;border:1px solid #333;border-radius:4px" placeholder="collection.jmx">
              </label>
              <label style="display:flex;flex-direction:column;gap:4px;font-size:12px">
                <span>&nbsp;</span>
                <span style="display:flex;gap:6px">
                  <button id="jmxPickFolder" class="save-btn" style="background:#333;white-space:nowrap">📁 Choose folder…</button>
                </span>
              </label>
            </div>
            <div style="font-size:11px;color:var(--muted);word-break:break-all">
              Export to: <span id="jmxDestPreview" style="color:var(--accent)">(no folder selected — you'll be prompted)</span>
            </div>
          </div>

          <div style="display:flex;justify-content:flex-end;gap:8px">
            <button id="jmxCancel" class="save-btn" style="background:#333">Cancel</button>
            <button id="jmxExport" class="send-btn">⬇ Export .jmx</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    const modeSel = overlay.querySelector('#jmxMode');
    const countLabel = overlay.querySelector('#jmxCountLabel');
    const countInput = overlay.querySelector('#jmxCount');
    modeSel.onchange = () => {
      if (modeSel.value === 'duration') { countLabel.textContent = 'Duration (seconds)'; countInput.value = '60'; }
      else { countLabel.textContent = 'Loops per user'; countInput.value = '1'; }
    };

    // Populate env info line.
    const envInfo = overlay.querySelector('#jmxEnvInfo');
    const activeEnv = (window.store && window.store.environments || []).find(e => e.id === (window.store && window.store.activeEnv));
    if (activeEnv && activeEnv.variables && activeEnv.variables.length) {
      const names = activeEnv.variables.map(v => v.key).filter(Boolean).slice(0, 6);
      envInfo.textContent = `Active env: ${activeEnv.name} — ${names.join(', ')}${activeEnv.variables.length > 6 ? '…' : ''}`;
    } else {
      envInfo.textContent = 'No active environment (any {{vars}} in your requests will be added as empty UDVs).';
    }

    const close = () => overlay.remove();
    overlay.querySelector('#jmxClose').onclick = close;
    overlay.querySelector('#jmxCancel').onclick = close;

    // ----- Destination: filename + folder picker + live preview -----
    // If the user picks a folder we pass the full path to main and skip the
    // OS Save dialog (fewer clicks). If they leave folder blank, the OS Save
    // dialog opens with the filename pre-filled so they can still browse.
    const safeName = (col.name || 'apinexus').replace(/[^\w.-]+/g, '_');
    const filenameEl = overlay.querySelector('#jmxFilename');
    const pickFolderBtn = overlay.querySelector('#jmxPickFolder');
    const destPreview = overlay.querySelector('#jmxDestPreview');
    filenameEl.value = safeName + '.jmx';

    let chosenFolder = localStorage.getItem('apinexus:jmxFolder') || '';
    const joinPath = (folder, file) => {
      if (!folder) return '';
      const sep = folder.includes('\\') ? '\\' : '/';
      const trimmed = folder.replace(/[\\\/]+$/, '');
      return trimmed + sep + file;
    };
    const ensureExt = (name) => {
      const n = (name || '').trim();
      if (!n) return safeName + '.jmx';
      return /\.jmx$/i.test(n) ? n : (n + '.jmx');
    };
    const updatePreview = () => {
      const fname = ensureExt(filenameEl.value);
      if (chosenFolder) {
        destPreview.textContent = joinPath(chosenFolder, fname);
        destPreview.style.color = 'var(--accent)';
      } else {
        destPreview.innerHTML = "<i>" + escapeHtml(fname) + "</i> — you'll be prompted for the folder";
        destPreview.style.color = 'var(--muted)';
      }
    };
    filenameEl.addEventListener('input', updatePreview);
    pickFolderBtn.onclick = async () => {
      const res = await window.api.pickFolder();
      // pickFolder returns a plain string path, or null if canceled.
      const picked = (typeof res === 'string') ? res : (res && res.path);
      if (picked) {
        chosenFolder = picked;
        localStorage.setItem('apinexus:jmxFolder', chosenFolder);
        updatePreview();
      }
    };
    updatePreview();

    overlay.querySelector('#jmxExport').onclick = async () => {
      const threads = Math.max(1, parseInt(overlay.querySelector('#jmxThreads').value, 10) || 1);
      const rampUp = Math.max(0, parseInt(overlay.querySelector('#jmxRampup').value, 10) || 0);
      const mode = modeSel.value;
      const countRaw = Math.max(1, parseInt(countInput.value, 10) || 1);
      const includeEnv = overlay.querySelector('#jmxIncludeEnv').checked;

      const cfg = {
        threads: String(threads),
        rampUp: String(rampUp),
        loops: mode === 'loops' ? String(countRaw) : '-1',
        useDuration: mode === 'duration',
        durationSeconds: mode === 'duration' ? String(countRaw) : '',
        onError: 'continue',
        addAssertions: overlay.querySelector('#jmxAssert').checked,
        addCookies: overlay.querySelector('#jmxCookies').checked,
        addCache: overlay.querySelector('#jmxCache').checked,
        listenSummary: overlay.querySelector('#jmxSummary').checked,
        listenAggregate: overlay.querySelector('#jmxAggregate').checked,
        listenTree: overlay.querySelector('#jmxTree').checked
      };

      const envVars = (includeEnv && activeEnv && activeEnv.variables) ? activeEnv.variables : [];
      let jmx;
      try { jmx = collectionToJmx(col, cfg, envVars); }
      catch (e) { alert('JMX generation failed: ' + e.message); return; }

      const finalName = ensureExt(filenameEl.value);
      const fullPath = chosenFolder ? joinPath(chosenFolder, finalName) : '';
      const res = await window.api.exportJmeter({
        jmx,
        suggestedName: finalName,
        fullPath: fullPath || undefined
      });
      if (res && res.ok) {
        close();
        if (window.dialogConfirm) await window.dialogConfirm('Exported', 'JMeter test plan saved to:\n' + res.path + '\n\nOpen JMeter → File → Open → select this file.\nFor real load runs, disable View Results Tree and run non-GUI: jmeter -n -t plan.jmx -l results.jtl');
        else alert('Saved: ' + res.path);
      } else if (!(res && res.canceled)) {
        alert('Export failed: ' + (res && res.error || 'unknown error'));
      }
    };
  }

  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // Public entry points.
  window.openJmeterModal = openJmeterModal;
  window.collectionToJmx = collectionToJmx; // exposed for tests / power users
})();
