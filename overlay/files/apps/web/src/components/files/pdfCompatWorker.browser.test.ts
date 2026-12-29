import { expect, it } from "vite-plus/test";
import { getDocument, PDFWorker } from "pdfjs-dist/legacy/build/pdf.mjs";
import { installWebCompatPolyfills } from "../../lib/webCompatPolyfills";
import { BinaryDataFactory } from "./pdfDocument";
import pdfWorkerUrl from "./pdf.worker.ts?worker&url";

function buildTextPdfBytes(): Uint8Array {
  const pages = [
    {
      box: "0 0 612 140",
      rotate: 0,
      text: "BT /F1 24 Tf 30 70 Td (Quarter) Tj /F2 24 Tf (ly outlook) Tj ET",
    },
    {
      box: "0 0 612 792",
      rotate: 90,
      text: "BT /F1 24 Tf 30 700 Td (Budget and risks) Tj ET",
    },
  ];
  const fonts = 3 + pages.length * 2;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, index) => `${3 + index * 2} 0 R`).join(" ")}] >>`,
    ...pages.flatMap(({ box, rotate, text }, index) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [${box}] /Rotate ${rotate} /Resources << /Font << /F1 ${fonts} 0 R /F2 ${fonts + 1} 0 R >> >> /Contents ${4 + index * 2} 0 R >>`,
      `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    ]),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>",
  ];
  let source = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(source.length);
    source += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = source.length;
  source += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(source);
}

it("renders PDF font glyphs and extracts searchable text when worker and main thread lack Chromium 103+ APIs", async () => {
  const rsProto = ReadableStream.prototype as unknown as Record<PropertyKey, unknown>;
  const origValues = Object.getOwnPropertyDescriptor(rsProto, "values");
  const origAsyncIter = Object.getOwnPropertyDescriptor(rsProto, Symbol.asyncIterator);
  expect(Reflect.deleteProperty(rsProto, "values")).toBe(true);
  expect(Reflect.deleteProperty(rsProto, Symbol.asyncIterator)).toBe(true);
  installWebCompatPolyfills(globalThis);
  expect(typeof rsProto[Symbol.asyncIterator]).toBe("function");

  const absoluteWorkerUrl = new URL(pdfWorkerUrl, window.location.href).href;
  const shimSource = [
    "delete Promise.withResolvers;",
    "delete ArrayBuffer.prototype.transferToFixedLength;",
    "delete ArrayBuffer.prototype.transfer;",
    "delete Array.prototype.toSorted;",
    "delete URL.parse;",
    "delete Uint8Array.prototype.toHex;",
    "delete Map.prototype.getOrInsertComputed;",
    "delete ReadableStream.prototype.values;",
    "delete ReadableStream.prototype[Symbol.asyncIterator];",
    `await import(${JSON.stringify(absoluteWorkerUrl)});`,
    'self.postMessage("__compat_worker_ready__");',
  ].join("\n");
  const shimUrl = URL.createObjectURL(new Blob([shimSource], { type: "text/javascript" }));
  const rawWorker = new Worker(shimUrl, { type: "module" });
  let pdfWorker: PDFWorker | undefined;
  let loadingTask: ReturnType<typeof getDocument> | undefined;

  try {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        rawWorker.removeEventListener("message", onMessage);
        rawWorker.removeEventListener("error", onError);
      };
      const onMessage = (event: MessageEvent) => {
        if (event.data === "__compat_worker_ready__") {
          cleanup();
          resolve();
        }
      };
      const onError = (event: ErrorEvent) => {
        cleanup();
        reject(new Error(event.message || "PDF compat worker failed to initialize"));
      };
      rawWorker.addEventListener("message", onMessage);
      rawWorker.addEventListener("error", onError);
    });

    pdfWorker = new PDFWorker({ port: rawWorker as unknown as null });
    loadingTask = getDocument({
      worker: pdfWorker,
      data: buildTextPdfBytes(),
      useSystemFonts: true,
      useWorkerFetch: false,
      BinaryDataFactory,
      canvasMaxAreaInBytes: 32 * 1024 * 1024,
    });

    const doc = await loadingTask.promise;
    expect(doc.numPages).toBe(2);

    const page = await doc.getPage(1);
    const viewport = page.getViewport({ scale: 1 });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("2d canvas context unavailable");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({ canvas, canvasContext: ctx, viewport }).promise;
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let nonWhitePixels = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i]! < 250 || pixels[i + 1]! < 250 || pixels[i + 2]! < 250) {
        nonWhitePixels += 1;
      }
    }
    expect(nonWhitePixels).toBeGreaterThan(500);

    const textContent = await page.getTextContent();
    const renderedText = textContent.items
      .map((item) => ("str" in item ? item.str : ""))
      .join("");
    expect(renderedText).toContain("Quarter");
    expect(renderedText).toContain("ly outlook");

    const page2 = await doc.getPage(2);
    const page2TextContent = await page2.getTextContent();
    const page2Text = page2TextContent.items
      .map((item) => ("str" in item ? item.str : ""))
      .join("");
    expect(page2Text).toContain("Budget and risks");
  } finally {
    await loadingTask?.destroy().catch(() => {});
    pdfWorker?.destroy();
    rawWorker.terminate();
    URL.revokeObjectURL(shimUrl);
    if (origValues) {
      Object.defineProperty(rsProto, "values", origValues);
    } else {
      Reflect.deleteProperty(rsProto, "values");
    }
    if (origAsyncIter) {
      Object.defineProperty(rsProto, Symbol.asyncIterator, origAsyncIter);
    } else {
      Reflect.deleteProperty(rsProto, Symbol.asyncIterator);
    }
  }
});
