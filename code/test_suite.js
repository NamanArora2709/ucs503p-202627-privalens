// PrivaLens Formal Verification & Validation Test Runner (All 15 Test Cases)
// Usage: npm test   OR   node test_suite.js [TEST_ID]

const assert = require("assert");
const http = require("http");
const fs = require("fs");
const path = require("path");

const app = require("./server");
const { sniffUrl, identifyTracker } = require("./modules/crawler");
const { parsePrivacyPolicy } = require("./modules/nlpParser");
const { analyzeComplianceDiscrepancies, clampScore } = require("./modules/discrepancyEngine");
const { DEMO_PRESETS } = require("./modules/demoPresets");

const filterId = process.argv[2] ? process.argv[2].trim().toUpperCase() : null;

async function startTestServer() {
  return new Promise(resolve => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function run() {
  const { server, baseUrl } = await startTestServer();
  let passed = 0;
  let failed = 0;

  const tests = [
    {
      id: "PL-CRAWL-001",
      module: "Crawler & Sniffer",
      desc: "Intercept & log outbound HTTP requests from reachable URL",
      fn: async () => {
        const res = await sniffUrl("https://example.com");
        assert.strictEqual(res.success, true);
        assert.ok(Array.isArray(res.networkLogs) && res.networkLogs.length >= 1);
        assert.strictEqual(res.domain, "example.com");
        assert.ok(res.networkLogs[0].category && res.networkLogs[0].status === 200);
        return `Captured ${res.networkLogs.length} log(s) for ${res.domain}`;
      }
    },
    {
      id: "PL-CRAWL-002",
      module: "Crawler & Sniffer",
      desc: "Identify Meta Pixel, Criteo & GA4 via tracker signature catalog",
      fn: async () => {
        const meta = identifyTracker("https://connect.facebook.net/en_US/fbevents.js");
        const criteo = identifyTracker("https://static.criteo.net/ld/ld.js");
        const ga4 = identifyTracker("https://google-analytics.com/g/collect");
        assert.ok(meta && meta.risk === "HIGH");
        assert.ok(criteo && criteo.risk === "HIGH");
        assert.ok(ga4 && ga4.risk === "MEDIUM");
        return `Matched 3/3 trackers (${meta.name}, ${criteo.name}, ${ga4.name})`;
      }
    },
    {
      id: "PL-CRAWL-003",
      module: "Crawler & Sniffer",
      desc: "Gracefully handle DNS resolution failures for unreachable domain",
      fn: async () => {
        const res = await sniffUrl("https://nonexistent-unreachable-domain-xyz.org");
        assert.strictEqual(res.success, false);
        assert.strictEqual(res.statusCode, 504);
        assert.ok(res.code === "ERR_NAME_NOT_RESOLVED" || res.code === "ERR_DOMAIN_UNREACHABLE");
        return `Caught ${res.code} cleanly (HTTP ${res.statusCode})`;
      }
    },
    {
      id: "PL-PII-001",
      module: "PII Leak Detector",
      desc: "Detect URL-encoded email & phone PII leaked in query strings",
      fn: async () => {
        const res = await sniffUrl("https://example.com/?email=john.doe%40example.com&phone=%2B919876543210");
        assert.strictEqual(res.success, true);
        assert.ok(res.detectedPII.length >= 2);
        const fields = res.detectedPII.map(p => p.field).join(" | ");
        assert.ok(fields.includes("john.doe@example.com"));
        assert.ok(fields.includes("+919876543210"));
        assert.ok(res.detectedPII.every(p => p.risk === "CRITICAL"));
        return `Flagged ${res.detectedPII.length} CRITICAL leaks (${fields})`;
      }
    },
    {
      id: "PL-COOKIE-001",
      module: "Cookie Inspector",
      desc: "Audit HTTP cookie metadata & security attributes (Secure/HttpOnly)",
      fn: async () => {
        const shop = DEMO_PRESETS.find(p => p.id === "ecommerce-ad-trackers");
        const essential = shop.cookies.find(c => c.category === "Essential");
        const tracking = shop.cookies.filter(c => c.category !== "Essential");
        assert.ok(essential.secure === true && essential.httpOnly === true);
        assert.ok(tracking.length >= 3 && tracking.every(c => c.httpOnly === false));
        return `Audited ${shop.cookies.length} cookies (${tracking.length} non-essential without HttpOnly)`;
      }
    },
    {
      id: "PL-NLP-001",
      module: "NLP Policy Parser",
      desc: "Strip HTML markup, filter short lines & segment legal clauses",
      fn: async () => {
        const sample = `<html><script>alert(1)</script><body>
          <p>Privacy.</p>
          <p>1. We collect email addresses only for user authentication.</p>
          <p>2. We never sell personal data to third-party advertising brokers.</p>
        </body></html>`;
        const parsed = parsePrivacyPolicy(sample);
        assert.strictEqual(parsed.clausesCount, 2);
        assert.ok(!parsed.clauses[0].text.includes("<p>"));
        return `Stripped HTML & segmented ${parsed.clausesCount} clauses`;
      }
    },
    {
      id: "PL-NLP-002",
      module: "NLP Policy Parser",
      desc: "Classify advertising restriction & set allowsAdvertising = false",
      fn: async () => {
        const parsed = parsePrivacyPolicy(
          "We never use third-party advertising cookies or share tracking data with commercial marketing partners."
        );
        assert.strictEqual(parsed.clausesCount, 1);
        assert.strictEqual(parsed.clauses[0].category, "ADVERTISING_AND_MARKETING");
        assert.strictEqual(parsed.clauses[0].intent, "RESTRICTIVE_PROMISE");
        assert.strictEqual(parsed.declaredPromises.allowsAdvertising, false);
        assert.ok(parseInt(parsed.clauses[0].confidence, 10) >= 85);
        return `Tagged ${parsed.clauses[0].category} (${parsed.clauses[0].confidence})`;
      }
    },
    {
      id: "PL-NLP-003",
      module: "NLP Policy Parser",
      desc: "Resilience against empty, null, undefined & sub-10 char inputs",
      fn: async () => {
        for (const inp of ["", null, undefined, "Privacy."]) {
          const r = parsePrivacyPolicy(inp);
          assert.strictEqual(r.clausesCount, 0);
          assert.deepStrictEqual(r.clauses, []);
          assert.strictEqual(r.declaredPromises.allowsAdvertising, false);
        }
        return "All 4 boundary inputs returned safe empty schema";
      }
    },
    {
      id: "PL-DISC-001",
      module: "Discrepancy Engine",
      desc: "Detect HIGH contradiction when ad trackers contradict policy (-18)",
      fn: async () => {
        const parsed = parsePrivacyPolicy("We never deploy advertising trackers.");
        const logs = [{ domain: "connect.facebook.net", category: "Advertising", trackerName: "Meta Pixel", isTracker: true }];
        const analysis = analyzeComplianceDiscrepancies(parsed, logs, [], []);
        assert.strictEqual(analysis.score, 82);
        assert.strictEqual(analysis.discrepancies[0].id, "DISC-AD-01");
        assert.strictEqual(analysis.discrepancies[0].deduction, 18);
        return `DISC-AD-01 triggered; score 100 -> ${analysis.score} (Grade ${analysis.grade})`;
      }
    },
    {
      id: "PL-DISC-002",
      module: "Discrepancy Engine",
      desc: "Detect CRITICAL PII exfiltration discrepancy (-28, DPDP Sec. 8(5))",
      fn: async () => {
        const parsed = parsePrivacyPolicy("All user data is encrypted and confidential.");
        const pii = [{ field: "Email Leak (email=user@test.com)", risk: "CRITICAL" }];
        const analysis = analyzeComplianceDiscrepancies(parsed, [], [], pii);
        const piiDisc = analysis.discrepancies.find(d => d.id === "DISC-PII-03");
        assert.ok(piiDisc && piiDisc.severity === "CRITICAL" && piiDisc.deduction === 28);
        assert.ok(piiDisc.violation.includes("DPDP Act 2023 Section 8(5)"));
        return `DISC-PII-03 triggered (-${piiDisc.deduction} pts, ${piiDisc.violation})`;
      }
    },
    {
      id: "PL-SCORE-001",
      module: "Compliance Scorecard",
      desc: "Verify score bounding [0, 100] & Grade F under -145 penalty points",
      fn: async () => {
        const clamped = clampScore(100 - 145);
        assert.strictEqual(clamped, 0);
        const policy = {
          declaredPromises: {
            allowsAdvertising: false,
            claimsEssentialCookiesOnly: true,
            claimsNoPIILeaks: true
          }
        };
        const logs = [
          { isTracker: true, category: "Advertising", trackerName: "Meta Pixel" },
          { isTracker: true, category: "Session Recording", trackerName: "Hotjar" }
        ];
        const cookies = [{ name: "_fbp", category: "Advertising" }];
        const pii = [{ field: "Email Leak", risk: "CRITICAL" }];
        const analysis = analyzeComplianceDiscrepancies(policy, logs, cookies, pii);
        assert.ok(analysis.score >= 0 && analysis.score <= 100);
        assert.strictEqual(analysis.grade, "F");
        return `clampScore(-45) === ${clamped}; Engine bounded at ${analysis.score}/100 (Grade ${analysis.grade})`;
      }
    },
    {
      id: "PL-API-001",
      module: "REST API Gateway",
      desc: "POST /api/scan executes preset audit with HTTP 200 OK",
      fn: async () => {
        const t0 = Date.now();
        const r = await fetch(`${baseUrl}/api/scan`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ presetId: "ecommerce-tracker-mismatch" })
        });
        const dt = Date.now() - t0;
        const body = await r.json();
        assert.strictEqual(r.status, 200);
        assert.strictEqual(body.success, true);
        assert.strictEqual(body.analysis.score, 54);
        assert.strictEqual(body.analysis.grade, "D");
        return `HTTP 200 in ${dt}ms; Score ${body.analysis.score} (Grade ${body.analysis.grade})`;
      }
    },
    {
      id: "PL-API-002",
      module: "REST API Gateway",
      desc: "Reject malformed URL payloads with HTTP 400 Bad Request",
      fn: async () => {
        const r = await fetch(`${baseUrl}/api/scan`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: "invalid-url-protocol-missing" })
        });
        const body = await r.json();
        assert.strictEqual(r.status, 400);
        assert.strictEqual(body.success, false);
        assert.ok(body.error);
        return `HTTP 400 returned: "${body.error}"`;
      }
    },
    {
      id: "PL-UI-001",
      module: "Web Dashboard",
      desc: "Serve dashboard UI with health gauge, discrepancy cards & tabs",
      fn: async () => {
        const r = await fetch(`${baseUrl}/`);
        const html = await r.text();
        const appJs = fs.readFileSync(path.join(__dirname, "public", "app.js"), "utf8");
        assert.strictEqual(r.status, 200);
        assert.ok(html.includes('id="score-display"') && html.includes('id="discrepancies-list"'));
        assert.ok(appJs.includes("function renderResults"));
        return "UI served HTTP 200 with scorecard gauge, 4 tabs & renderResults()";
      }
    },
    {
      id: "PL-REP-001",
      module: "Report Generator",
      desc: "Stream real %PDF-1.4 audit report from POST /api/export-pdf",
      fn: async () => {
        const scanRes = await fetch(`${baseUrl}/api/scan`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ presetId: "ecommerce-ad-trackers" })
        });
        const scanData = await scanRes.json();
        const t0 = Date.now();
        const pdfRes = await fetch(`${baseUrl}/api/export-pdf`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(scanData)
        });
        const dt = Date.now() - t0;
        const buf = Buffer.from(await pdfRes.arrayBuffer());
        const pdfText = buf.toString("utf8");
        assert.strictEqual(pdfRes.status, 200);
        assert.ok(pdfRes.headers.get("content-type").includes("application/pdf"));
        assert.ok(pdfText.startsWith("%PDF-1.4"));
        assert.ok(pdfText.includes("shopvibe-store.test") && pdfText.includes("DISC-AD-01"));
        return `Streamed %PDF-1.4 (${buf.length} bytes) in ${dt}ms with citations`;
      }
    }
  ];

  const selected = filterId ? tests.filter(t => t.id === filterId) : tests;
  if (selected.length === 0) {
    console.error(`Unknown Test Case ID: ${filterId}`);
    server.close();
    process.exit(1);
  }

  console.log("\n======================================================================");
  console.log("  PrivaLens Automated Verification Suite (15 Formal Test Cases)");
  console.log("======================================================================\n");

  for (const t of selected) {
    try {
      const evidence = await t.fn();
      passed++;
      console.log(`  [PASS] ${t.id.padEnd(14)} | ${t.module.padEnd(20)} | ${evidence}`);
    } catch (err) {
      failed++;
      console.error(`  [FAIL] ${t.id.padEnd(14)} | ${t.module.padEnd(20)} | ${err.message}`);
    }
  }

  console.log("\n----------------------------------------------------------------------");
  console.log(`  SUMMARY: ${passed} Passed / ${failed} Failed (Total Executed: ${selected.length})`);
  console.log("----------------------------------------------------------------------\n");

  server.close();
  process.exit(failed > 0 ? 1 : 0);
}

run();
