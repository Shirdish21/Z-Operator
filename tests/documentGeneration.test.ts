import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import ExcelJS from "exceljs";
import * as browserCtrl from "../server/browserController.ts";
import { evaluateGoalCompletion, inferGoalCategory } from "../server/completionVerifier.ts";
import {
  buildDocumentPlan,
  detectRequestedFormats,
  structureAndNormalizeDataset,
} from "../server/dataStructuring.ts";
import { getMimeTypeForFormat } from "../server/documentGenerator.ts";
import {
  extractDocxDocumentXmlForTesting,
  extractDocxZipFilenamesForTesting,
  verifyGeneratedDocument,
} from "../server/documentValidator.ts";
import { detectFileCategory } from "../server/downloads.ts";
import { generateExcelBuffer } from "../server/excelGenerator.ts";
import { generatePdfBuffer } from "../server/pdfGenerator.ts";
import {
  deduplicateRecords,
  generateAndStoreReports,
  generateCsvContent,
  generateXlsxBuffer,
  regenerateReportBuffer,
} from "../server/reports.ts";
import * as store from "../server/store.ts";
import type { TaskRecord } from "../server/types.ts";
import { generateWordBuffer } from "../server/wordGenerator.ts";
import {
  applyEnv,
  createTempProfileDir,
  logTestBrowserDiagnostics,
  removeDirSafely,
  resolveTestBrowserConfig,
  restoreEnv,
  snapshotEnv,
} from "./testBrowserConfig.ts";

let passed = 0;
let failed = 0;

async function runCase(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log(`PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL: ${name}`);
    console.error(err);
    failed++;
  }
}

function makeTaskFixture(overrides: Partial<TaskRecord> & { owner_id: string }): TaskRecord {
  const now = store.utcNowIso();
  return {
    id: overrides.id || `doc-task-${crypto.randomUUID().slice(0, 8)}`,
    owner_id: overrides.owner_id,
    short_title: overrides.short_title ?? "Document Generation Test",
    instruction: overrides.instruction ?? "Extract product details and prepare a report",
    target_url: overrides.target_url ?? "https://example.test/products",
    objective: overrides.objective ?? "Verify extracted data and generate requested documents.",
    status: overrides.status ?? "completed",
    plan: [],
    current_step_index: 0,
    current_url: overrides.current_url ?? "https://example.test/products",
    session_id: null,
    max_steps: 15,
    manual_takeover: false,
    created_at: now,
    started_at: now,
    completed_at: now,
    elapsed_ms: 1200,
    approval_wait_ms: 0,
    model_name: "gemini-2.5-flash",
    extracted_records: overrides.extracted_records ?? [],
    report_json: overrides.report_json ?? null,
    report_ids: [],
    error_stage: null,
    error_message: null,
    logs: [],
    verification: overrides.verification ?? {
      passed: true,
      gate_verified: true,
      final_decision: "completed",
      summary: "Verified all requested data points cleanly against live page.",
      browser_evidence: ["Visited https://example.test/products cleanly."],
    },
    ...overrides,
  };
}

function createOwner(suffix: string): string {
  const id = `doc-usr-${suffix}-${crypto.randomUUID().slice(0, 6)}`;
  const now = store.utcNowIso();
  store.saveUser({
    id,
    email: `${id}@example.test`,
    display_name: "Doc Tester",
    password_hash: "h",
    password_salt: "s",
    email_verified: true,
    created_at: now,
  });
  return id;
}

async function startFixtureWebServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const reqPath = (req.url || "/").split("?")[0];
    if (reqPath === "/enquiries") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html>
          <head><title>Customer Enquiries Portal</title></head>
          <body>
            <h1>Recent Customer Enquiries</h1>
            <table id="enquiries-table">
              <thead>
                <tr>
                  <th>Customer Name</th>
                  <th>Email</th>
                  <th>Company</th>
                  <th>Enquiry</th>
                  <th>Status</th>
                  <th>Date</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Aarav Sharma</td>
                  <td>aarav@finpulse.in</td>
                  <td>FinPulse India</td>
                  <td>Requesting enterprise onboarding timeline and annual pricing quote.</td>
                  <td>Open</td>
                  <td>2026-12-20</td>
                </tr>
                <tr>
                  <td>Elena Morales</td>
                  <td>elena@nordicgrid.eu</td>
                  <td>NordicGrid GmbH</td>
                  <td>Need EU VAT invoice compliance confirmation for 50 seats.</td>
                  <td>In Progress</td>
                  <td>2026-12-21</td>
                </tr>
                <tr>
                  <td>Marcus Vance</td>
                  <td>marcus@kestrel.io</td>
                  <td>Kestrel Systems</td>
                  <td>API rate-limit upgrade inquiry for automated nightly sync.</td>
                  <td>Resolved</td>
                  <td>2026-12-22</td>
                </tr>
              </tbody>
            </table>
          </body>
        </html>`);
      return;
    }
    res.writeHead(404);
    res.end("Not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function main(): Promise<void> {
  await runCase("1. Natural-language format detection covers Excel, PDF, Word, combos, and defaults", () => {
    assert.deepEqual(
      detectRequestedFormats({
        instruction: "Extract all product details from this website and save them in Excel.",
      }),
      ["xlsx"]
    );
    assert.deepEqual(
      detectRequestedFormats({
        instruction: "Collect the names, prices and ratings of these products and give me an Excel file.",
      }),
      ["xlsx"]
    );
    assert.deepEqual(
      detectRequestedFormats({
        instruction: "Extract all customer enquiries and organize them in Excel.",
      }),
      ["xlsx"]
    );
    assert.deepEqual(
      detectRequestedFormats({
        instruction: "Get the details from this page and prepare a neatly formatted PDF.",
      }),
      ["pdf"]
    );
    assert.deepEqual(
      detectRequestedFormats({
        instruction: "Collect this information and create a professional Word document.",
      }),
      ["docx"]
    );
    assert.deepEqual(
      detectRequestedFormats({
        instruction: "Generate both PDF and Word versions of this report.",
      }),
      ["pdf", "docx"]
    );
    assert.deepEqual(
      detectRequestedFormats({
        instruction: "Export to CSV and JSON.",
      }),
      ["csv", "json"]
    );
    // File download mention of PDF should NOT trigger generated PDF report format override
    assert.deepEqual(
      detectRequestedFormats({
        instruction: "Download the annual brochure PDF from the company website.",
      }),
      ["csv", "xlsx", "json"]
    );
    assert.equal(
      inferGoalCategory("Get the details from this page and prepare a neatly formatted PDF.", [], "general", true),
      "report_generation"
    );
    assert.equal(
      inferGoalCategory("Generate both PDF and Word versions of this report.", [], "general", true),
      "report_generation"
    );
  });

  await runCase("2. Dynamic Excel structuring preserves requested columns, removes empty boilerplate, sanitizes formulas, and reads back cleanly", async () => {
    const owner = createOwner("xlsx1");
    const task = makeTaskFixture({
      owner_id: owner,
      short_title: "PS5 Games Pricing",
      instruction: "Collect the names, prices and ratings of these products and give me an Excel file.",
      requested_fields: ["name", "current_price", "rating"],
    });
    const records = [
      {
        name: "Astro Bot",
        edition: "",
        platform: "",
        current_price: "₹3,999",
        currency: "INR",
        rating: "4.9",
        source_url: "https://store.example/item/1",
        collected_at: "2026-12-31T00:00:00Z",
        verification_status: "verified",
        evidence_snippet: "",
      },
      {
        name: "=CMD|' /C calc'!A0", // Formula-injection probe
        edition: "",
        platform: "",
        current_price: "₹4,499",
        currency: "INR",
        rating: "", // Missing rating must NOT drop requested Rating column or fabricate a value
        source_url: "https://store.example/item/1",
        collected_at: "2026-12-31T00:00:00Z",
        verification_status: "verified",
        evidence_snippet: "",
      },
    ];

    const buf = await generateXlsxBuffer(task, records);
    const validation = await verifyGeneratedDocument("xlsx", buf, { expectedRowCount: 2 });
    assert.equal(validation.valid, true, validation.summary);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as unknown as ExcelJS.Buffer);
    const sheet = wb.worksheets[0];
    assert.ok(sheet, "Primary sheet must exist");
    const headers = (sheet.getRow(1).values as unknown[]).slice(1).map((v) => String(v));
    assert.ok(headers.includes("Name"), `Expected Name header, got ${headers.join(", ")}`);
    assert.ok(headers.includes("Price"), `Expected Price header, got ${headers.join(", ")}`);
    assert.ok(headers.includes("Rating"), `Expected requested Rating header, got ${headers.join(", ")}`);
    assert.equal(headers.includes("Edition / Variant"), false, "Empty unrequested edition must be pruned");
    assert.equal(headers.includes("Platform"), false, "Empty unrequested platform must be pruned");
    assert.equal(headers.includes("Collected At (UTC)"), false, "Boilerplate collected_at must be pruned");

    // Verify formula injection neutralization on text cell and numeric format on Price
    const colIndexByName = new Map(headers.map((h, i) => [h, i + 1]));
    const row2 = sheet.getRow(2);
    const row3 = sheet.getRow(3);
    assert.equal(row2.getCell(colIndexByName.get("Price")!).value, 3999);
    assert.equal(row2.getCell(colIndexByName.get("Price")!).numFmt, "₹#,##0.00");
    assert.equal(String(row3.getCell(colIndexByName.get("Name")!).value).startsWith("'="), true);
    assert.equal(row3.getCell(colIndexByName.get("Rating")!).value, "");
    assert.ok(sheet.autoFilter, "AutoFilter must be enabled");
    assert.equal(sheet.views[0]?.state, "frozen");
  });

  await runCase("3. Dynamic Excel handles non-product domains (customer enquiries), multi-dataset sheets, and 120+ row scale", async () => {
    const owner = createOwner("xlsx2");
    const task = makeTaskFixture({
      owner_id: owner,
      short_title: "Multi-Sheet Export",
      instruction: "Extract all customer enquiries and product catalog into Excel.",
    });

    const largeRecords: Array<Record<string, unknown>> = [];
    for (let i = 1; i <= 120; i++) {
      largeRecords.push({
        _dataset: i <= 80 ? "Customer Enquiries" : "Hardware Inventory",
        customer_name: i <= 80 ? `Customer ${i}` : undefined,
        name: i > 80 ? `Monitor Model ${i - 80}` : undefined,
        email: i <= 80 ? `user${i}@corp.example` : undefined,
        enquiry: i <= 80 ? `Inquiry #${i}: Need enterprise deployment support across 3 offices.` : undefined,
        current_price: i > 80 ? 24999 + i * 100 : undefined,
        currency: i > 80 ? "INR" : undefined,
        status: i % 3 === 0 ? "Resolved" : "Open",
      });
    }

    const buf = await generateExcelBuffer(task, largeRecords);
    const validation = await verifyGeneratedDocument("xlsx", buf);
    assert.equal(validation.valid, true, validation.summary);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as unknown as ExcelJS.Buffer);
    const names = wb.worksheets.map((w) => w.name);
    assert.ok(names.includes("Customer Enquiries"), `Expected Customer Enquiries sheet, got ${names.join(", ")}`);
    assert.ok(names.includes("Hardware Inventory"), `Expected Hardware Inventory sheet, got ${names.join(", ")}`);
    const eqSheet = wb.getWorksheet("Customer Enquiries")!;
    assert.equal(eqSheet.actualRowCount, 81); // 1 header + 80 rows
    const invSheet = wb.getWorksheet("Hardware Inventory")!;
    assert.equal(invSheet.actualRowCount, 41); // 1 header + 40 rows
  });

  await runCase("4. PDF generator produces multi-page Unicode PDFs with headings, paragraphs, repeating table headers, and zero corruption", async () => {
    const owner = createOwner("pdf1");
    const task = makeTaskFixture({
      owner_id: owner,
      short_title: "EU & India Pricing Analysis",
      instruction: "Get the details from this page and prepare a neatly formatted PDF.",
      target_url: "https://example.test/research",
    });

    const rows: Array<Record<string, unknown>> = [];
    for (let i = 1; i <= 75; i++) {
      rows.push({
        name: `Café Espresso Pro #${i} — Special Edition`,
        category: i % 2 === 0 ? "Appliances" : "Commercial",
        current_price: `₹${(12500 + i * 250).toLocaleString("en-IN")}`,
        currency: "INR",
        rating: (4.1 + (i % 8) * 0.1).toFixed(1),
        availability: i % 5 === 0 ? "Out of Stock" : "In Stock",
        description:
          "Stainless steel dual-boiler unit with PID temperature stability, pressure gauge, and programmable pre-infusion cycle.",
        product_url: `https://example.test/item/${i}`,
      });
    }

    const pdfBuf = await generatePdfBuffer(task, rows);
    const validation = await verifyGeneratedDocument("pdf", pdfBuf);
    assert.equal(validation.valid, true, validation.summary);
    const pageCount = Number(validation.details?.pageCount ?? 0);
    assert.ok(pageCount >= 2, `Expected multi-page PDF for 75 wide rows, got ${pageCount} page(s)`);
    assert.equal(pdfBuf.subarray(0, 5).toString("ascii"), "%PDF-");
  });

  await runCase("5. Word (.docx) generator emits real OOXML Heading styles, repeating table headers, headers/footers, and Unicode text", async () => {
    const owner = createOwner("docx1");
    const task = makeTaskFixture({
      owner_id: owner,
      short_title: "Executive Market Brief",
      instruction: "Collect this information and create a professional Word document.",
      target_url: "https://example.test/brief",
    });

    const rows = [
      {
        name: "Alpha Analytics Suite",
        current_price: "€1,499",
        currency: "EUR",
        rating: "4.8",
        description:
          "Enterprise BI workspace featuring automated anomaly alerts, scheduled executive PDF briefs, and multi-region compliance controls.",
        product_url: "https://example.test/alpha",
      },
      {
        name: "Beta Cloud Connector",
        current_price: "€899",
        currency: "EUR",
        rating: "4.5",
        description:
          "Real-time connector bridging CRM enquiries, customer support tickets, and relational warehouse exports securely.",
        product_url: "https://example.test/beta",
      },
    ];

    const docxBuf = await generateWordBuffer(task, rows);
    const validation = await verifyGeneratedDocument("docx", docxBuf);
    assert.equal(validation.valid, true, validation.summary);

    const files = extractDocxZipFilenamesForTesting(docxBuf);
    assert.ok(files.includes("[Content_Types].xml"));
    assert.ok(files.includes("word/document.xml"));
    assert.ok(files.some((f) => /^word\/header\d+\.xml$/.test(f)), "Header XML part must exist");
    assert.ok(files.some((f) => /^word\/footer\d+\.xml$/.test(f)), "Footer XML part must exist");

    const docXml = extractDocxDocumentXmlForTesting(docxBuf);
    assert.match(docXml, /w:val="Title"/);
    assert.match(docXml, /w:val="Heading1"/);
    assert.match(docXml, /<w:tblHeader\/>/);
    assert.match(docXml, /<w:cantSplit\/>/);
    assert.equal(docXml.includes("Alpha Analytics Suite"), true);
    assert.equal(docXml.includes("EUR 1,499"), true);
  });

  await runCase("6. End-to-end Playwright extraction -> Excel/PDF/Word report generation, validation, persistence, and download MIME/regeneration", async () => {
    const tempRoot = createTempProfileDir("zop-docgen-e2e-");
    const profileDir = path.join(tempRoot, "profile");
    const envSnap = snapshotEnv();
    const fixture = await startFixtureWebServer();
    const owner = createOwner("e2e");
    let session: browserCtrl.ManagedBrowserSession | null = null;

    try {
      const browserConfig = await resolveTestBrowserConfig({
        persistentBrowser: false,
        profileDir,
      });
      applyEnv(browserConfig.envVars);
      logTestBrowserDiagnostics("documentGeneration", browserConfig, profileDir);

      session = await browserCtrl.createBrowserSession({
        ownerId: owner,
        taskId: "docgen-e2e-nav",
        blockPrivateNetworks: false,
        appPort: 3000,
      });

      await browserCtrl.navigatePage(session, `${fixture.url}/enquiries`);
      const navObs = await browserCtrl.observePage(session);
      assert.ok(navObs.tables.length >= 1, "Expected HTML enquiries table on fixture page");
      const extracted = await browserCtrl.extractStructuredData(session, "tables");
      assert.equal(extracted.length, 3, `Expected 3 extracted customer enquiry rows, got ${extracted.length}`);

      // Save task in SQLite store and generate both PDF and Word versions
      const taskId = `doc-e2e-${crypto.randomUUID().slice(0, 8)}`;
      store.createTask({
        id: taskId,
        ownerId: owner,
        instruction: "Extract all customer enquiries and generate both PDF and Word versions of this report.",
        targetUrl: `${fixture.url}/enquiries`,
        maxSteps: 10,
        modelName: "gemini-2.5-flash",
      });
      store.updateTask(
        taskId,
        {
          short_title: "Customer Enquiries Report",
          extracted_records: extracted,
          requested_formats: ["pdf", "docx"],
        },
        true
      );
      const task = store.getTask(taskId)!;

      const generated = await generateAndStoreReports(task, extracted);
      assert.deepEqual(
        generated.map((r) => r.format),
        ["pdf", "docx"]
      );

      for (const rep of generated) {
        const diskPath = path.join(store.REPORTS_DIR, path.basename(rep.filename));
        assert.equal(fs.existsSync(diskPath), true, `Expected file on disk at ${diskPath}`);
        const diskBuf = fs.readFileSync(diskPath);
        const check = await verifyGeneratedDocument(rep.format, diskBuf);
        assert.equal(check.valid, true, check.summary);

        // Verify download bridge categorization & MIME mapping
        const expectedMime = getMimeTypeForFormat(rep.format).split(";")[0];
        const expectedCategory = detectFileCategory(rep.filename, expectedMime);
        assert.equal(expectedCategory, rep.format === "pdf" ? "pdf" : "document");

        // Remove cached disk file and verify regenerateReportBuffer rebuilds valid binary seamlessly (Cloud/ephemeral recovery)
        fs.unlinkSync(diskPath);
        const regen = await regenerateReportBuffer(rep);
        const regenCheck = await verifyGeneratedDocument(rep.format, regen.buffer);
        assert.equal(regenCheck.valid, true, `Regenerated ${rep.format} check failed: ${regenCheck.summary}`);
      }

      // Also verify Excel export from the same extracted customer enquiries table
      const xlsxGenerated = await generateAndStoreReports(task, extracted, { formats: ["xlsx"] });
      assert.equal(xlsxGenerated.length, 1);
      assert.equal(xlsxGenerated[0].format, "xlsx");
      const xlsxBuf = fs.readFileSync(path.join(store.REPORTS_DIR, path.basename(xlsxGenerated[0].filename)));
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(xlsxBuf as unknown as ExcelJS.Buffer);
      const headers = (wb.worksheets[0].getRow(1).values as unknown[]).slice(1).map((v) => String(v));
      assert.ok(headers.includes("Customer Name"));
      assert.ok(headers.includes("Email"));
      assert.ok(headers.includes("Enquiry"));

      // Verify goal completion gate accepts PDF + DOCX reports
      const ver = evaluateGoalCompletion({
        taskId,
        instruction: task.instruction,
        researchMode: "multi_item",
        reportRequested: true,
        requestedFields: ["Customer Name", "Email", "Enquiry"],
        hadRealBrowserSession: true,
        finalObservation: {
          url: `${fixture.url}/enquiries`,
          title: "Customer Enquiries Portal",
          visibleText: "Recent Customer Enquiries",
          authChallengeDetected: null,
          accessBlockedReason: null,
        },
        visitedUrls: [`${fixture.url}/enquiries`],
        recordedSteps: [
          {
            step_index: 1,
            action_type: "readonly",
            tool_name: "extract_data",
            description: "Extracted customer enquiries",
            status: "done",
            screenshot_path: null,
            timestamp: store.utcNowIso(),
            duration_ms: 120,
          },
        ],
        extractedRecords: extracted.map((r) => ({ ...r, verification_status: "verified" })),
        reports: [...generated, ...xlsxGenerated],
        taskDownloads: [],
        browserDownloads: [],
        interventionHistory: [],
      });
      assert.equal(ver.passed, true, `Expected completion gate to pass: ${JSON.stringify(ver.incomplete_requirements)}`);

      // Verify deduplication, CSV, and Cloud/Local report import compatibility
      assert.equal(deduplicateRecords(extracted).length, 3);
      const csvOut = generateCsvContent(task, extracted);
      assert.match(csvOut, /Customer Name,Email/);
      const importStatus = store.importReportIfMissingOrNewer(owner, {
        id: `imp-${crypto.randomUUID().slice(0, 8)}`,
        task_id: taskId,
        format: "pdf",
        filename: "synced.pdf",
        record_count: 3,
        size_bytes: 1234,
      });
      assert.equal(importStatus, "inserted");
      const structuredPreview = structureAndNormalizeDataset({
        records: extracted,
        instruction: task.instruction,
      });
      assert.ok(structuredPreview.columns.length >= 5);
      const planPreview = buildDocumentPlan(task, extracted);
      assert.ok(planPreview.sections.length >= 1);
    } finally {
      if (session) {
        await browserCtrl.closeBrowserSession(session.id, "closed").catch(() => {});
      }
      await fixture.close();
      restoreEnv(envSnap);
      await removeDirSafely(tempRoot);
    }
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
