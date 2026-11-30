// ============================================================
//  APINexus — Extended Code Generators
//  Loaded after renderer.js. Registers additional languages into
//  CODE_GENS (declared in renderer.js) so the Generate Code modal
//  reaches Postman-grade language coverage.
//
//  Every generator receives the raw `req` and uses the shared
//  resolvedRequest(req) → { method, url, headers, body, bodyType }.
//  Multipart (formdata) rows and binary files are read from
//  req.formData / req.binaryFile via cgFormFields().
// ============================================================

// ─────────────────────────────────────────────────────────────
// Shared helpers
// ─────────────────────────────────────────────────────────────

// Double-quoted literals for C-family languages whose escape rules
// are JSON-compatible (Java, C#, Go, Swift, Rust, C, R, Objective-C).
const cgJ = (s) => JSON.stringify(String(s));
// Single-quoted literal, escapes only ' and \ (Python/PHP/Ruby/Perl).
const cgS = (s) => "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
// Dart single-quoted: also escape $ (string interpolation).
const cgDart = (s) => "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\$/g, '\\$') + "'";
// Kotlin double-quoted: escape " \ $ and control chars.
const cgKt = (s) => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$')
  .replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t') + '"';
// PowerShell single-quoted: escape ' by doubling.
const cgPs = (s) => "'" + String(s).replace(/'/g, "''") + "'";

// Enabled multipart rows → uniform field list for all generators.
function cgFormFields(req) {
  return (req.formData || [])
    .filter(r => r.enabled !== false && r.key)
    .map(r => r.kind === 'file'
      ? { kind: 'file', key: substitute(r.key), path: r.filePath || '', name: r.fileName || 'file' }
      : { kind: 'text', key: substitute(r.key), value: substitute(r.value || '') });
}

// Resolved bundle for generators that need multipart/binary too.
function cgResolve(req) {
  const r = resolvedRequest(req);
  r.fields = r.bodyType === 'formdata' ? cgFormFields(req) : null;
  r.file = r.bodyType === 'binary' && req.binaryFile ? req.binaryFile.path : null;
  return r;
}

// JSON body as an escaped double-quoted literal (C-family), or a
// Java/Kotlin text block when the payload contains no """ sequence.
function cgJsonOrRaw(r) { return r.body != null ? r.body : null; }

// Pretty JSON literal for JS-family object literals (safe re-parse).
function cgJsObj(r) {
  if (r.body == null) return null;
  if (r.bodyType === 'json' || r.bodyType === 'graphql') {
    try { return JSON.stringify(JSON.parse(r.body), null, 2); } catch { /* raw */ }
  }
  return null;
}

// ─────────────────────────────────────────────────────────────
// HTTP — raw request text
// ─────────────────────────────────────────────────────────────
function genHttpRaw(req) {
  const r = cgResolve(req);
  let target = '/';
  try { const u = new URL(r.url); target = (u.pathname || '/') + (u.search || ''); } catch { target = r.url; }
  const lines = [`${r.method} ${target} HTTP/1.1`];
  try { lines.push(`Host: ${new URL(r.url).host}`); } catch {}
  hdrEntries(r).forEach(([k, v]) => lines.push(`${k}: ${v}`));
  if (r.fields) {
    const B = '----APINexusBoundary';
    lines.push(`Content-Type: multipart/form-data; boundary=${B}`, '');
    r.fields.forEach(f => {
      if (f.kind === 'file') lines.push(`--${B}`, `Content-Disposition: form-data; name="${f.key}"; filename="${f.name}"`, 'Content-Type: application/octet-stream', '', `<file contents — ${f.path || 'pick a file'}>`);
      else lines.push(`--${B}`, `Content-Disposition: form-data; name="${f.key}"`, '', f.value);
    });
    lines.push(`--${B}--`);
  } else if (r.file) {
    lines.push('', `<binary file contents — ${r.file}>`);
  } else if (r.body != null) {
    lines.push('', r.body);
  }
  return '// Raw HTTP request\n' + lines.join('\n') + '\n';
}

// ─────────────────────────────────────────────────────────────
// JavaScript (browser) — fetch / XMLHttpRequest / jQuery
// ─────────────────────────────────────────────────────────────
function cgJsFetchSetup(r) {
  // returns {pre, bodyExpr} — code before options + expression for body
  if (r.fields) {
    const adds = r.fields.map(f => f.kind === 'file'
      ? `formData.append(${cgJ(f.key)}, fileInput.files[0], ${cgJ(f.name)}); // ${f.path || 'choose file via <input type="file">'}`
      : `formData.append(${cgJ(f.key)}, ${cgJ(f.value)});`).join('\n');
    return { pre: `const formData = new FormData();\n${adds}\n\n`, bodyExpr: 'formData' };
  }
  if (r.file) return { pre: `// Load the file bytes — browsers cannot read ${r.file} directly;\n// use an <input type="file"> or fetch the asset, then put the bytes in fileBytes (Uint8Array)\n`, bodyExpr: 'fileBytes /* Uint8Array */' };
  const obj = cgJsObj(r);
  if (obj) return { pre: `const body = ${obj};\n\n`, bodyExpr: 'JSON.stringify(body)' };
  if (r.body != null) return { pre: `const body = ${cgJ(r.body)};\n\n`, bodyExpr: 'body' };
  return { pre: '', bodyExpr: null };
}

function genJsFetch(req) {
  const r = cgResolve(req);
  const { pre, bodyExpr } = cgJsFetchSetup(r);
  const headers = JSON.stringify(r.headers, null, 2).replace(/\n/g, '\n  ');
  return `// JavaScript — fetch (browser)
${pre}const options = {
  method: ${cgJ(r.method)},
  headers: ${headers},${bodyExpr ? `\n  body: ${bodyExpr},` : ''}
};

const res = await fetch(${cgJ(r.url)}, options);
console.log('Status:', res.status);
console.log(await res.text());
`;
}

function genJsXhr(req) {
  const r = cgResolve(req);
  const { pre, bodyExpr } = cgJsFetchSetup(r);
  const hdrLines = hdrEntries(r).map(([k, v]) => `xhr.setRequestHeader(${cgJ(k)}, ${cgJ(v)});`).join('\n');
  return `// JavaScript — XMLHttpRequest (browser)
${pre}const xhr = new XMLHttpRequest();
xhr.open(${cgJ(r.method)}, ${cgJ(r.url)});
${hdrLines}
xhr.onload = () => { console.log('Status:', xhr.status); console.log(xhr.responseText); };
xhr.send(${bodyExpr || 'null'});
`;
}

function genJsJquery(req) {
  const r = cgResolve(req);
  const { pre, bodyExpr } = cgJsFetchSetup(r);
  const headers = JSON.stringify(r.headers, null, 2).replace(/\n/g, '\n  ');
  const extra = r.fields ? '\n  processData: false,\n  contentType: false,' : '';
  return `// JavaScript — jQuery   (ajax)
${pre}$.ajax({
  url: ${cgJ(r.url)},
  method: ${cgJ(r.method)},
  headers: ${headers},${bodyExpr ? `\n  data: ${bodyExpr},` : ''}${extra}
}).done(res => { console.log(res); });
`;
}

// ─────────────────────────────────────────────────────────────
// Node.js — native http/https module (adds to existing variants)
// ─────────────────────────────────────────────────────────────
function genNodeHttp(req) {
  const r = cgResolve(req);
  let u; try { u = new URL(r.url); } catch { u = { protocol: 'https:', hostname: r.url, pathname: '/', search: '', port: '' }; }
  const mod = u.protocol === 'http:' ? 'http' : 'https';
  const extraHdr = [];
  let dataPre = '', write = '';
  if (r.fields) {
    const B = '----APINexusBoundary' + Math.random().toString(36).slice(2, 8);
    const parts = r.fields.map(f => f.kind === 'file'
      ? `  '--${B}\\r\\nContent-Disposition: form-data; name="${f.key}"; filename="${f.name}"\\r\\nContent-Type: application/octet-stream\\r\\n\\r\\n' + fs.readFileSync(${cgJ(f.path || 'file.bin')}) + '\\r\\n'`
      : `  '--${B}\\r\\nContent-Disposition: form-data; name="${f.key}"\\r\\n\\r\\n${f.value.replace(/'/g, "\\'")}\\r\\n'`).join(',\n');
    dataPre = `const fs = require('fs');\nconst body = [\n${parts},\n  '--${B}--\\r\\n'\n].join('');\n\n`;
    extraHdr.push(`    'Content-Type': 'multipart/form-data; boundary=${B}',`);
    write = 'req.write(body);\n';
  } else if (r.file) {
    dataPre = `const fs = require('fs');\nconst body = fs.readFileSync(${cgJ(r.file)});\n\n`;
    write = 'req.write(body);\n';
  } else if (r.body != null) {
    dataPre = `const body = ${cgJ(r.body)};\n\n`;
    extraHdr.push(`    'Content-Length': Buffer.byteLength(body),`);
    write = 'req.write(body);\n';
  }
  const hdrLines = [extraHdr.join('\n'), hdrEntries(r).map(([k, v]) => `    ${cgJ(k)}: ${cgJ(v)},`).join('\n')].filter(Boolean).join('\n');
  return `// Node.js — native ${mod} module (no dependencies)
${dataPre}const ${mod} = require('${mod}');

const options = {
  method: ${cgJ(r.method)},
  hostname: ${cgJ(u.hostname)},${u.port ? `\n  port: ${cgJ(u.port)},` : ''}
  path: ${cgJ((u.pathname || '/') + (u.search || ''))},
  headers: {
${hdrLines}
  }
};

const req = ${mod}.request(options, res => {
  let data = '';
  res.on('data', c => data += c);
  res.on('end', () => { console.log('Status:', res.statusCode); console.log(data); });
});
req.on('error', console.error);
${write}req.end();
`;
}

// ─────────────────────────────────────────────────────────────
// Java — OkHttp / java.net.http / Unirest
// ─────────────────────────────────────────────────────────────
function genJavaOkhttp(req) {
  const r = cgResolve(req);
  let bodyDecl = '';
  if (r.fields) {
    const parts = r.fields.map(f => f.kind === 'file'
      ? `      .addFormDataPart(${cgJ(f.key)}, ${cgJ(f.name)}, RequestBody.create(new File(${cgJ(f.path || 'file.bin')}), MediaType.parse("application/octet-stream")))`
      : `      .addFormDataPart(${cgJ(f.key)}, ${cgJ(f.value)})`).join('\n');
    bodyDecl = `RequestBody body = new MultipartBody.Builder()\n    .setType(MultipartBody.FORM)\n${parts}\n    .build();`;
  } else if (r.file) {
    bodyDecl = `RequestBody body = RequestBody.create(new File(${cgJ(r.file)}), MediaType.parse("application/octet-stream"));`;
  } else if (r.body != null) {
    const mt = r.bodyType === 'json' || r.bodyType === 'graphql' ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8';
    bodyDecl = `MediaType mediaType = MediaType.parse(${cgJ(mt)});\nRequestBody body = RequestBody.create(${cgJ(r.body)}, mediaType);`;
  } else {
    bodyDecl = `RequestBody body = ${['GET','HEAD','DELETE','OPTIONS'].includes(r.method) ? 'null' : 'RequestBody.create(new byte[0], null)'};`;
  }
  const hdr = hdrEntries(r).map(([k, v]) => `      .addHeader(${cgJ(k)}, ${cgJ(v)})`).join('\n');
  const verb = (r.body != null || r.fields || r.file) ? `.method(${cgJ(r.method)}, body)` : `.method(${cgJ(r.method)}, ${['GET','HEAD','DELETE','OPTIONS'].includes(r.method) ? 'null' : 'body'})`;
  return `// Java — OkHttp   (com.squareup.okhttp3:okhttp)
import okhttp3.*;
import java.io.File;

OkHttpClient client = new OkHttpClient();

${bodyDecl}
Request request = new Request.Builder()
    .url(${cgJ(r.url)})
    ${verb}
${hdr}
    .build();

try (Response response = client.newCall(request).execute()) {
  System.out.println("Status: " + response.code());
  System.out.println(response.body().string());
}
`;
}

function genJavaHttpClient(req) {
  const r = cgResolve(req);
  const hdr = hdrEntries(r).map(([k, v]) => `    .header(${cgJ(k)}, ${cgJ(v)})`).join('\n');
  let pub = `HttpRequest.BodyPublishers.noBody()`;
  let extra = '';
  if (r.fields) {
    const adds = r.fields.map(f => f.kind === 'file'
      ? `parts.add(("--" + boundary + "\\r\\nContent-Disposition: form-data; name=\\"${f.key}\\"; filename=\\"${f.name}\\"\\r\\nContent-Type: application/octet-stream\\r\\n\\r\\n").getBytes());\nparts.add(Files.readAllBytes(Path.of(${cgJ(f.path || 'file.bin')})));\nparts.add("\\r\\n".getBytes());`
      : `parts.add(("--" + boundary + "\\r\\nContent-Disposition: form-data; name=\\"${f.key}\\"\\r\\n\\r\\n${f.value.replace(/"/g, '\\"').replace(/\\/g, '\\\\')}\\r\\n").getBytes());`).join('\n');
    extra = `String boundary = "----APINexusBoundary";\njava.util.List<byte[]> parts = new java.util.ArrayList<>();\n${adds}\nparts.add(("--" + boundary + "--\\r\\n").getBytes());\n\n`;
    pub = 'HttpRequest.BodyPublishers.ofByteArrays(parts)';
  } else if (r.file) {
    pub = `HttpRequest.BodyPublishers.ofFile(Path.of(${cgJ(r.file)}))`;
    extra = '';
  } else if (r.body != null) {
    pub = `HttpRequest.BodyPublishers.ofString(${cgJ(r.body)})`;
  }
  return `// Java — HttpClient (java.net.http, Java 11+)
import java.net.URI;
import java.net.http.*;
${(r.fields || r.file) ? 'import java.nio.file.*;\n' : ''}${extra}
HttpClient client = HttpClient.newHttpClient();

HttpRequest request = HttpRequest.newBuilder()
    .uri(URI.create(${cgJ(r.url)}))
    .method(${cgJ(r.method)}, ${pub})
${hdr}
    .build();

HttpResponse<String> response = client.send(request, HttpResponse.BodyHandlers.ofString());
System.out.println("Status: " + response.statusCode());
System.out.println(response.body());
`;
}

function genJavaUnirest(req) {
  const r = cgResolve(req);
  const hdr = hdrEntries(r).map(([k, v]) => `    .header(${cgJ(k)}, ${cgJ(v)})`).join('\n');
  const m = r.method.toLowerCase();
  const call = ['get','head','options','delete','patch','post','put'].includes(m)
    ? `Unirest.${m}(${cgJ(r.url)})`
    : `Unirest.request(${cgJ(r.method)}, ${cgJ(r.url)})`;
  let fieldLines = '', bodyLine = '';
  if (r.fields) {
    fieldLines = r.fields.map(f => f.kind === 'file'
      ? `\n    .field(${cgJ(f.key)}, new File(${cgJ(f.path || 'file.bin')}))`
      : `\n    .field(${cgJ(f.key)}, ${cgJ(f.value)})`).join('');
  } else if (r.file) {
    bodyLine = `\n    .body(Files.readAllBytes(Path.of(${cgJ(r.file)})))`;
  } else if (r.body != null) {
    bodyLine = `\n    .body(${cgJ(r.body)})`;
  }
  return `// Java — Unirest   (com.konghq:unirest-java)
import kong.unirest.*;
${r.file ? 'import java.nio.file.*;\n' : ''}
HttpResponse<String> response = ${call}
${hdr}${fieldLines}${bodyLine}
    .asString();

System.out.println("Status: " + response.getStatus());
System.out.println(response.getBody());
`;
}

// ─────────────────────────────────────────────────────────────
// Kotlin — OkHttp
// ─────────────────────────────────────────────────────────────
function genKotlinOkhttp(req) {
  const r = cgResolve(req);
  let bodyDecl = '';
  if (r.fields) {
    const parts = r.fields.map(f => f.kind === 'file'
      ? `      .addFormDataPart(${cgKt(f.key)}, ${cgKt(f.name)}, File(${cgKt(f.path || 'file.bin')}).asRequestBody("application/octet-stream".toMediaType()))`
      : `      .addFormDataPart(${cgKt(f.key)}, ${cgKt(f.value)})`).join('\n');
    bodyDecl = `val body = MultipartBody.Builder()\n    .setType(MultipartBody.FORM)\n${parts}\n    .build()`;
  } else if (r.file) {
    bodyDecl = `val body = File(${cgKt(r.file)}).asRequestBody("application/octet-stream".toMediaType())`;
  } else if (r.body != null) {
    bodyDecl = `val body = ${cgKt(r.body)}.toRequestBody("application/json; charset=utf-8".toMediaType())`;
  } else {
    bodyDecl = `val body = null`;
  }
  const hdr = hdrEntries(r).map(([k, v]) => `    .addHeader(${cgKt(k)}, ${cgKt(v)})`).join('\n');
  const verb = (r.body != null || r.fields || r.file) ? `.method(${cgKt(r.method)}, body)` : `.method(${cgKt(r.method)}, null)`;
  return `// Kotlin — OkHttp   (com.squareup.okhttp3:okhttp)
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.File

val client = OkHttpClient()

${bodyDecl}
val request = Request.Builder()
    .url(${cgKt(r.url)})
    ${verb}
${hdr}
    .build()

client.newCall(request).execute().use { response ->
  println("Status: " + response.code)
  println(response.body?.string())
}
`;
}

// ─────────────────────────────────────────────────────────────
// C# — HttpClient / RestSharp
// ─────────────────────────────────────────────────────────────
function genCSharpHttpClient(req) {
  const r = cgResolve(req);
  const hdr = hdrEntries(r).map(([k, v]) => `request.Headers.Add(${cgJ(k)}, ${cgJ(v)});`).join('\n');
  let content = '';
  if (r.fields) {
    const adds = r.fields.map(f => f.kind === 'file'
      ? `content.Add(new ByteArrayContent(File.ReadAllBytes(${cgJ(f.path || 'file.bin')})), ${cgJ(f.key)}, ${cgJ(f.name)});`
      : `content.Add(new StringContent(${cgJ(f.value)}), ${cgJ(f.key)});`).join('\n');
    content = `var content = new MultipartFormDataContent();\n${adds}\n`;
  } else if (r.file) {
    content = `var content = new ByteArrayContent(File.ReadAllBytes(${cgJ(r.file)}));\n`;
  } else if (r.body != null) {
    content = `var content = new StringContent(${cgJ(r.body)}, Encoding.UTF8, ${cgJ(r.bodyType === 'json' || r.bodyType === 'graphql' ? 'application/json' : 'text/plain')});\n`;
  }
  const assign = content ? `request.Content = content;\n` : '';
  return `// C# — HttpClient (System.Net.Http)
using System.Net.Http;
using System.Text;
using System.IO;

var client = new HttpClient();
var request = new HttpRequestMessage(HttpMethod.${r.method.charAt(0) + r.method.slice(1).toLowerCase()}, ${cgJ(r.url)});
${hdr}
${content}${assign}var response = await client.SendAsync(request);
Console.WriteLine("Status: " + (int)response.StatusCode);
Console.WriteLine(await response.Content.ReadAsStringAsync());
`;
}

function genCSharpRestSharp(req) {
  const r = cgResolve(req);
  const hdr = hdrEntries(r).map(([k, v]) => `request.AddHeader(${cgJ(k)}, ${cgJ(v)});`).join('\n');
  let body = '';
  if (r.fields) {
    body = r.fields.map(f => f.kind === 'file'
      ? `request.AddFile(${cgJ(f.key)}, ${cgJ(f.path || 'file.bin')});`
      : `request.AddParameter(${cgJ(f.key)}, ${cgJ(f.value)});`).join('\n') + '\n';
  } else if (r.file) {
    body = `request.AddParameter("", File.ReadAllBytes(${cgJ(r.file)}), ParameterType.RequestBody);\n`;
  } else if (r.body != null) {
    body = `request.AddStringBody(${cgJ(r.body)}, DataFormat.None);\n`;
  }
  return `// C# — RestSharp   (NuGet: RestSharp)
using RestSharp;
using System.IO;

var options = new RestClientOptions(${cgJ(r.url)});
var client = new RestClient(options);
var request = new RestRequest("", Method.${r.method.charAt(0) + r.method.slice(1).toLowerCase()});
${hdr}
${body}var response = await client.ExecuteAsync(request);
Console.WriteLine("Status: " + (int)response.StatusCode);
Console.WriteLine(response.Content);
`;
}

// ─────────────────────────────────────────────────────────────
// Go — net/http
// ─────────────────────────────────────────────────────────────
function genGo(req) {
  const r = cgResolve(req);
  const hdr = hdrEntries(r).map(([k, v]) => `\treq.Header.Set(${cgJ(k)}, ${cgJ(v)})`).join('\n');
  let imports = '"fmt"\n\t"io"\n\t"net/http"\n\t"strings"';
  let bodySetup = 'body := strings.NewReader("")';
  if (r.fields) {
    imports = '"fmt"\n\t"io"\n\t"mime/multipart"\n\t"net/http"\n\t"os"\n\t"bytes"';
    const adds = r.fields.map(f => f.kind === 'file'
      ? `\tfile, _ := os.Open(${cgJ(f.path || 'file.bin')})\n\tdefer file.Close()\n\tpart, _ := writer.CreateFormFile(${cgJ(f.key)}, ${cgJ(f.name)})\n\tio.Copy(part, file)`
      : `\twriter.WriteField(${cgJ(f.key)}, ${cgJ(f.value)})`).join('\n');
    bodySetup = `buf := &bytes.Buffer{}\n\twriter := multipart.NewWriter(buf)\n${adds}\n\twriter.Close()\n\tbody := buf`;
  } else if (r.file) {
    imports = '"fmt"\n\t"io"\n\t"net/http"\n\t"os"';
    bodySetup = `file, _ := os.Open(${cgJ(r.file)})\n\tdefer file.Close()\n\tbody := file`;
  } else if (r.body != null) {
    bodySetup = `body := strings.NewReader(${cgJ(r.body)})`;
  }
  const mt = r.fields ? `\treq.Header.Set("Content-Type", writer.FormDataContentType())\n` : '';
  return `// Go — net/http (standard library)
package main

import (
\t${imports}
)

func main() {
\t${bodySetup}

\treq, err := http.NewRequest(${cgJ(r.method)}, ${cgJ(r.url)}, body)
\tif err != nil { panic(err) }
${mt}${hdr}

\tresp, err := http.DefaultClient.Do(req)
\tif err != nil { panic(err) }
\tdefer resp.Body.Close()

\tb, _ := io.ReadAll(resp.Body)
\tfmt.Println("Status:", resp.StatusCode)
\tfmt.Println(string(b))
}
`;
}

// ─────────────────────────────────────────────────────────────
// PHP — cURL / Guzzle
// ─────────────────────────────────────────────────────────────
function genPhpCurl(req) {
  const r = cgResolve(req);
  const hdrArr = hdrEntries(r).map(([k, v]) => `    ${cgS(k + ': ' + v)},`).join('\n');
  let bodySetup = '';
  if (r.fields) {
    const adds = r.fields.map(f => f.kind === 'file'
      ? `    ${cgS(f.key)} => new CURLFile(${cgS(f.path || 'file.bin')}, 'application/octet-stream', ${cgS(f.name)}),`
      : `    ${cgS(f.key)} => ${cgS(f.value)},`).join('\n');
    bodySetup = `$fields = [\n${adds}\n];\ncurl_setopt($ch, CURLOPT_POSTFIELDS, $fields);\n`;
  } else if (r.file) {
    bodySetup = `curl_setopt($ch, CURLOPT_POSTFIELDS, file_get_contents(${cgS(r.file)}));\n`;
  } else if (r.body != null) {
    bodySetup = `curl_setopt($ch, CURLOPT_POSTFIELDS, ${cgS(r.body)});\n`;
  }
  return `<?php
// PHP — cURL
$ch = curl_init();

curl_setopt($ch, CURLOPT_URL, ${cgS(r.url)});
curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
curl_setopt($ch, CURLOPT_CUSTOMREQUEST, ${cgS(r.method)});
curl_setopt($ch, CURLOPT_HTTPHEADER, [
${hdrArr}
]);
${bodySetup}
$response = curl_exec($ch);
echo 'Status: ' . curl_getinfo($ch, CURLINFO_HTTP_CODE) . "\\n";
echo $response;
curl_close($ch);
`;
}

function genPhpGuzzle(req) {
  const r = cgResolve(req);
  const hdrArr = hdrEntries(r).map(([k, v]) => `    ${cgS(k)} => ${cgS(v)},`).join('\n');
  let opt = '';
  if (r.fields) {
    const adds = r.fields.map(f => f.kind === 'file'
      ? `        ['name' => ${cgS(f.key)}, 'contents' => fopen(${cgS(f.path || 'file.bin')}, 'r'), 'filename' => ${cgS(f.name)}],`
      : `        ['name' => ${cgS(f.key)}, 'contents' => ${cgS(f.value)}],`).join('\n');
    opt = `    'multipart' => [\n${adds}\n    ],\n`;
  } else if (r.file) {
    opt = `    'body' => fopen(${cgS(r.file)}, 'r'),\n`;
  } else if (r.body != null) {
    opt = `    'body' => ${cgS(r.body)},\n`;
  }
  return `<?php
// PHP — Guzzle   (composer require guzzlehttp/guzzle)
require 'vendor/autoload.php';
use GuzzleHttp\\Client;

$client = new Client();
$response = $client->request(${cgS(r.method)}, ${cgS(r.url)}, [
    'headers' => [
${hdrArr}
    ],
${opt}]);

echo 'Status: ' . $response->getStatusCode() . "\\n";
echo $response->getBody();
`;
}

// ─────────────────────────────────────────────────────────────
// Ruby — net::http
// ─────────────────────────────────────────────────────────────
function genRuby(req) {
  const r = cgResolve(req);
  const hdr = hdrEntries(r).map(([k, v]) => `request[${cgJ(k)}] = ${cgJ(v)}`).join('\n');
  const klass = { GET: 'Get', POST: 'Post', PUT: 'Put', PATCH: 'Patch', DELETE: 'Delete', HEAD: 'Head', OPTIONS: 'Options' }[r.method] || 'Get';
  let body = '';
  if (r.fields) {
    const adds = r.fields.map(f => f.kind === 'file'
      ? `  [${cgJ(f.key)}, File.open(${cgJ(f.path || 'file.bin')})]`
      : `  [${cgJ(f.key)}, ${cgJ(f.value)}]`).join(',\n');
    body = `request.set_form([\n${adds}\n], 'multipart/form-data')\n`;
  } else if (r.file) {
    body = `request.body = File.binread(${cgJ(r.file)})\n`;
  } else if (r.body != null) {
    body = `request.body = ${cgJ(r.body)}\n`;
  }
  return `# Ruby — net::http (standard library)
require 'uri'
require 'net/http'

uri = URI(${cgJ(r.url)})
http = Net::HTTP.new(uri.host, uri.port)
http.use_ssl = uri.scheme == 'https'

request = Net::HTTP::${klass}.new(uri)
${hdr}
${body}response = http.request(request)
puts "Status: " + response.code
puts response.body
`;
}

// ─────────────────────────────────────────────────────────────
// Swift — URLSession
// ─────────────────────────────────────────────────────────────
function genSwift(req) {
  const r = cgResolve(req);
  const hdr = hdrEntries(r).map(([k, v]) => `request.addValue(${cgJ(v)}, forHTTPHeaderField: ${cgJ(k)})`).join('\n');
  let body = '';
  if (r.fields) {
    const parts = r.fields.map(f => f.kind === 'file'
      ? `  ("${f.key}", "${f.name}", try? Data(contentsOf: URL(fileURLWithPath: ${cgJ(f.path || 'file.bin')})), "application/octet-stream")`
      : `  ("${f.key}", "${f.value}", nil, nil)`).join(',\n');
    body = `let boundary = "----APINexusBoundary"
var bodyData = Data()
for (name, value, fileData, mime) in [
${parts}
] {
  if let data = fileData {
    bodyData.append("--\\(boundary)\\r\\nContent-Disposition: form-data; name=\\"\\(name)\\"; filename=\\"\\(value)\\"\\r\\nContent-Type: \\(mime!)\\r\\n\\r\\n".data(using: .utf8)!)
    bodyData.append(data)
    bodyData.append("\\r\\n".data(using: .utf8)!)
  } else {
    bodyData.append("--\\(boundary)\\r\\nContent-Disposition: form-data; name=\\"\\(name)\\"\\r\\n\\r\\n\\(value)\\r\\n".data(using: .utf8)!)
  }
}
bodyData.append("--\\(boundary)--\\r\\n".data(using: .utf8)!)
request.setValue("multipart/form-data; boundary=\\(boundary)", forHTTPHeaderField: "Content-Type")
request.httpBody = bodyData`;
  } else if (r.file) {
    body = `request.httpBody = try? Data(contentsOf: URL(fileURLWithPath: ${cgJ(r.file)}))`;
  } else if (r.body != null) {
    body = `request.httpBody = ${cgJ(r.body)}.data(using: .utf8)`;
  }
  return `// Swift — URLSession
import Foundation

var request = URLRequest(url: URL(string: ${cgJ(r.url)})!)
request.httpMethod = ${cgJ(r.method)}
${hdr}
${body}
let task = URLSession.shared.dataTask(with: request) { data, response, error in
  if let response = response as? HTTPURLResponse { print("Status:", response.statusCode) }
  if let data = data { print(String(data: data, encoding: .utf8) ?? "") }
}
task.resume()
`;
}

// ─────────────────────────────────────────────────────────────
// PowerShell — Invoke-RestMethod / Invoke-WebRequest
// ─────────────────────────────────────────────────────────────
function genPsRest(req) {
  const r = cgResolve(req);
  const hdr = hdrEntries(r).map(([k, v]) => `  ${cgPs(k)} = ${cgPs(v)}`).join('\n');
  let body = '';
  if (r.fields) {
    const adds = r.fields.map(f => f.kind === 'file'
      ? `  ${cgPs(f.key)} = Get-Item -Path ${cgPs(f.path || 'file.bin')}`
      : `  ${cgPs(f.key)} = ${cgPs(f.value)}`).join('\n');
    body = `$form = @{\n${adds}\n}\n`;
  } else if (r.file) {
    body = `$body = [System.IO.File]::ReadAllBytes(${cgPs(r.file)})\n`;
  } else if (r.body != null) {
    body = `$body = ${cgPs(r.body)}\n`;
  }
  const arg = r.fields ? '-Form $form' : (r.body != null || r.file ? '-Body $body' : '');
  return `# PowerShell — Invoke-RestMethod (PS 6+ for -Form)
$headers = @{
${hdr}
}
${body}$response = Invoke-RestMethod -Uri ${cgPs(r.url)} -Method ${r.method} -Headers $headers ${arg}
$response
`;
}

function genPsWebRequest(req) {
  const r = cgResolve(req);
  const hdr = hdrEntries(r).map(([k, v]) => `  ${cgPs(k)} = ${cgPs(v)}`).join('\n');
  let body = '';
  if (r.fields) {
    const adds = r.fields.map(f => f.kind === 'file'
      ? `  ${cgPs(f.key)} = Get-Item -Path ${cgPs(f.path || 'file.bin')}`
      : `  ${cgPs(f.key)} = ${cgPs(f.value)}`).join('\n');
    body = `$form = @{\n${adds}\n}\n`;
  } else if (r.file) {
    body = `$body = [System.IO.File]::ReadAllBytes(${cgPs(r.file)})\n`;
  } else if (r.body != null) {
    body = `$body = ${cgPs(r.body)}\n`;
  }
  const arg = r.fields ? '-Form $form' : (r.body != null || r.file ? '-Body $body' : '');
  return `# PowerShell — Invoke-WebRequest (full response object)
$headers = @{
${hdr}
}
${body}$response = Invoke-WebRequest -Uri ${cgPs(r.url)} -Method ${r.method} -Headers $headers ${arg}
Write-Output "Status: $($response.StatusCode)"
Write-Output $response.Content
`;
}

// ─────────────────────────────────────────────────────────────
// Rust — reqwest
// ─────────────────────────────────────────────────────────────
function genRust(req) {
  const r = cgResolve(req);
  const hdr = hdrEntries(r).map(([k, v]) => `    .header(${cgJ(k)}, ${cgJ(v)})`).join('\n');
  let body = '';
  if (r.fields) {
    const parts = r.fields.map(f => f.kind === 'file'
      ? `    .part(${cgJ(f.key)}, reqwest::multipart::Part::file(${cgJ(f.path || 'file.bin')}).await?.file_name(${cgJ(f.name)}))`
      : `    .text(${cgJ(f.key)}, ${cgJ(f.value)})`).join('\n');
    body = `let form = reqwest::multipart::Form::new()\n${parts};\n  let res = client.request(reqwest::Method::${r.method}, url)\n${hdr}\n    .multipart(form)`;
    return `// Rust — reqwest   (reqwest = { version = "0.12", features = ["multipart", "json"] })
#[tokio::main]
async fn main() -> Result<(), reqwest::Error> {
  let client = reqwest::Client::new();
  let url = ${cgJ(r.url)};

  ${body}
    .send()
    .await?;

  println!("Status: {}", res.status());
  println!("{}", res.text().await?);
  Ok(())
}
`;
  }
  let send = `client.request(reqwest::Method::${r.method}, url)\n${hdr}`;
  if (r.file) send += `\n    .body(std::fs::read(${cgJ(r.file)}).unwrap())`;
  else if (r.body != null) send += `\n    .body(${cgJ(r.body)})`;
  return `// Rust — reqwest   (reqwest = "0.12")
#[tokio::main]
async fn main() -> Result<(), reqwest::Error> {
  let client = reqwest::Client::new();
  let url = ${cgJ(r.url)};

  let res = ${send}
    .send()
    .await?;

  println!("Status: {}", res.status());
  println!("{}", res.text().await?);
  Ok(())
}
`;
}

// ─────────────────────────────────────────────────────────────
// Dart — http package
// ─────────────────────────────────────────────────────────────
function genDart(req) {
  const r = cgResolve(req);
  const hdr = hdrEntries(r).map(([k, v]) => `  ${cgDart(k)}: ${cgDart(v)},`).join('\n');
  if (r.fields) {
    const adds = r.fields.map(f => f.kind === 'file'
      ? `request.files.add(await http.MultipartFile.fromPath(${cgDart(f.key)}, ${cgDart(f.path || 'file.bin')}, filename: ${cgDart(f.name)}));`
      : `request.fields[${cgDart(f.key)}] = ${cgDart(f.value)};`).join('\n');
    return `// Dart — http   (dart pub add http)
import 'package:http/http.dart' as http;

Future<void> main() async {
  final request = http.MultipartRequest(${cgDart(r.method)}, Uri.parse(${cgDart(r.url)}));
  request.headers.addAll({
${hdr}
  });
${adds}
  final res = await request.send();
  print('Status: ' + res.statusCode.toString());
  print(await res.stream.bytesToString());
}
`;
  }
  const verb = { GET: 'get', POST: 'post', PUT: 'put', PATCH: 'patch', DELETE: 'delete', HEAD: 'head' }[r.method];
  if (verb && !r.file) {
    const bodyArg = (r.method === 'GET' || r.method === 'HEAD') ? '' : `,\n    body: ${r.body != null ? cgDart(r.body) : 'null'}`;
    return `// Dart — http   (dart pub add http)
import 'package:http/http.dart' as http;

Future<void> main() async {
  final res = await http.${verb}(
    Uri.parse(${cgDart(r.url)}),
    headers: {
${hdr}
    }${bodyArg},
  );
  print('Status: ' + res.statusCode.toString());
  print(res.body);
}
`;
  }
  // generic verb or binary → streamed request
  const bodyLine = r.file
    ? `  request.bodyBytes = await File(${cgDart(r.file)}).readAsBytes();`
    : (r.body != null ? `  request.body = ${cgDart(r.body)};` : '');
  return `// Dart — http   (dart pub add http)
import 'dart:io';
import 'package:http/http.dart' as http;

Future<void> main() async {
  final request = http.Request(${cgDart(r.method)}, Uri.parse(${cgDart(r.url)}));
  request.headers.addAll({
${hdr}
  });
${bodyLine}
  final res = await request.send();
  print('Status: ' + res.statusCode.toString());
  print(await res.stream.bytesToString());
}
`;
}

// ─────────────────────────────────────────────────────────────
// C — libcurl
// ─────────────────────────────────────────────────────────────
function genC(req) {
  const r = cgResolve(req);
  const hdr = hdrEntries(r).map(([k, v]) => `  headers = curl_slist_append(headers, ${cgJ(k + ': ' + v)});`).join('\n');
  let body = '';
  if (r.fields) {
    const adds = r.fields.map(f => f.kind === 'file'
      ? `  curl_mime_name(part, ${cgJ(f.key)}); curl_mime_filedata(part, ${cgJ(f.path || 'file.bin')});`
      : `  curl_mime_name(part, ${cgJ(f.key)}); curl_mime_data(part, ${cgJ(f.value)}, CURL_ZERO_TERMINATED);`)
      .map(s => `  part = curl_mime_addpart(mime);\n${s}`).join('\n');
    body = `curl_mime *mime = curl_mime_init(curl);\n  curl_mimepart *part;\n${adds}\n  curl_easy_setopt(curl, CURLOPT_MIMEPOST, mime);\n`;
  } else if (r.file) {
    body = `FILE *fp = fopen(${cgJ(r.file)}, "rb");\n  curl_easy_setopt(curl, CURLOPT_READDATA, fp);\n  curl_easy_setopt(curl, CURLOPT_UPLOAD, 1L);\n`;
  } else if (r.body != null) {
    body = `curl_easy_setopt(curl, CURLOPT_POSTFIELDS, ${cgJ(r.body)});\n`;
  }
  return `// C — libcurl
#include <stdio.h>
#include <curl/curl.h>

int main(void) {
  CURL *curl = curl_easy_init();
  if (!curl) return 1;

  struct curl_slist *headers = NULL;
${hdr}
  curl_easy_setopt(curl, CURLOPT_HTTPHEADER, headers);
  curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, ${cgJ(r.method)});
  curl_easy_setopt(curl, CURLOPT_URL, ${cgJ(r.url)});
  curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 1L);
${body}
  CURLcode res = curl_easy_perform(curl);
  if (res != CURLE_OK) fprintf(stderr, "curl failed: %s\n", curl_easy_strerror(res));

  curl_slist_free_all(headers);
  curl_easy_cleanup(curl);
  return 0;
}
`;
}

// ─────────────────────────────────────────────────────────────
// R — httr
// ─────────────────────────────────────────────────────────────
function genR(req) {
  const r = cgResolve(req);
  const hdr = hdrEntries(r).map(([k, v]) => `  ${cgJ(k)} = ${cgJ(v)},`).join('\n');
  let body = '';
  if (r.fields) {
    const adds = r.fields.map(f => f.kind === 'file'
      ? `  ${cgJ(f.key)} = upload_file(${cgJ(f.path || 'file.bin')}),`
      : `  ${cgJ(f.key)} = ${cgJ(f.value)},`).join('\n');
    body = `body = list(\n${adds}\n)`;
  } else if (r.file) {
    body = `body = upload_file(${cgJ(r.file)})`;
  } else if (r.body != null) {
    body = `body = ${cgJ(r.body)}`;
  } else {
    body = 'body = NULL';
  }
  return `# R — httr   (install.packages("httr"))
library(httr)

url <- ${cgJ(r.url)}
${body}

response <- VERB(${cgJ(r.method)}, url,
  add_headers(
${hdr}
  ),
  body = body,
  encode = ${r.fields ? '"multipart"' : '"raw"'}
)
cat("Status:", status_code(response), "\n")
cat(content(response, "text", encoding = "UTF-8"))
`;
}

// Returns warning comment lines (using the language's comment char)
// for configs that would otherwise produce silently half-baked code:
//   - auth scheme selected but no credentials filled in
//   - unresolved {{variables}} with no environment active
function cgWarnings(req, comment) {
  const r = resolvedRequest(req);
  const a = req.auth || {};
  const warns = [];
  // Per-type credential check — an auth header can exist but be useless
  // (e.g. 'Authorization: Basic Og==' from empty basic credentials).
  const missingCreds =
    (a.type === 'bearer' && !a.token) ||
    (a.type === 'basic' && (!a.username || !a.password)) ||
    (a.type === 'apikey' && (!a.key || !a.value)) ||
    (a.type === 'oauth2' && !(a.oauth && a.oauth.accessToken));
  const noAuthHeader = a.type && a.type !== 'none' &&
    !Object.keys(r.headers).some(k => k.toLowerCase() === 'authorization' || k === a.key);
  if (missingCreds || noAuthHeader) {
    warns.push(`${comment} WARNING: ${a.type} auth is configured but has no valid credentials — fill them in APINexus, or add the auth header yourself before running this code.`);
  }
  const unresolved = [r.url, ...Object.values(r.headers), r.body].filter(v => typeof v === 'string' && /\{\{[^}]+\}\}/.test(v));
  if (unresolved.length) warns.push(`${comment} WARNING: unresolved {{variables}} remain below — select an environment in APINexus, or replace them manually.`);
  return warns.length ? warns.join('\n') + '\n' : '';
}

// ─────────────────────────────────────────────────────────────
// Registration — extend CODE_GENS + reorder for display
// ─────────────────────────────────────────────────────────────
CODE_GENS.http        = { label: 'HTTP',        variants: [ { label: 'Raw request', fn: genHttpRaw } ] };
CODE_GENS.javascript  = { label: 'JavaScript',  variants: [ { label: 'fetch', fn: genJsFetch }, { label: 'XMLHttpRequest', fn: genJsXhr }, { label: 'jQuery', fn: genJsJquery } ] };
CODE_GENS.java        = { label: 'Java',        variants: [ { label: 'OkHttp', fn: genJavaOkhttp }, { label: 'HttpClient (11+)', fn: genJavaHttpClient }, { label: 'Unirest', fn: genJavaUnirest } ] };
CODE_GENS.kotlin      = { label: 'Kotlin',      variants: [ { label: 'OkHttp', fn: genKotlinOkhttp } ] };
CODE_GENS.csharp      = { label: 'C#',          variants: [ { label: 'HttpClient', fn: genCSharpHttpClient }, { label: 'RestSharp', fn: genCSharpRestSharp } ] };
CODE_GENS.go          = { label: 'Go',          variants: [ { label: 'net/http', fn: genGo } ] };
CODE_GENS.php         = { label: 'PHP',         variants: [ { label: 'cURL', fn: genPhpCurl }, { label: 'Guzzle', fn: genPhpGuzzle } ] };
CODE_GENS.ruby        = { label: 'Ruby',        variants: [ { label: 'net::http', fn: genRuby } ] };
CODE_GENS.swift       = { label: 'Swift',       variants: [ { label: 'URLSession', fn: genSwift } ] };
CODE_GENS.powershell  = { label: 'PowerShell',  variants: [ { label: 'Invoke-RestMethod', fn: genPsRest }, { label: 'Invoke-WebRequest', fn: genPsWebRequest } ] };
CODE_GENS.rust        = { label: 'Rust',        variants: [ { label: 'reqwest', fn: genRust } ] };
CODE_GENS.dart        = { label: 'Dart',        variants: [ { label: 'http', fn: genDart } ] };
CODE_GENS.c           = { label: 'C',           variants: [ { label: 'libcurl', fn: genC } ] };
CODE_GENS.rlang       = { label: 'R',           variants: [ { label: 'httr', fn: genR } ] };
CODE_GENS.nodejs.variants.push({ label: 'Native http', fn: genNodeHttp });

// Reorder tabs: mainstays first, alphabetical-ish tail.
(function reorderCodeGens() {
  const ORDER = ['curl','http','javascript','nodejs','typescript','python','java','kotlin','csharp','go','php','ruby','swift','powershell','rust','dart','c','rlang'];
  const sorted = {};
  ORDER.forEach(k => { if (CODE_GENS[k]) sorted[k] = CODE_GENS[k]; });
  Object.keys(CODE_GENS).forEach(k => { if (!sorted[k]) sorted[k] = CODE_GENS[k]; });
  Object.keys(CODE_GENS).forEach(k => delete CODE_GENS[k]);
  Object.assign(CODE_GENS, sorted);
})();
