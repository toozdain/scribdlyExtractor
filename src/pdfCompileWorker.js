const { parentPort, workerData } = require('worker_threads');
const { PDFDocument } = require('pdf-lib');

/**
 * Compile an ordered list of page items (JPEG/PNG buffers or blank dimensions)
 * into a serialized PDF byte array inside a dedicated worker thread.
 */
async function compilePages(items) {
  const pdfDoc = await PDFDocument.create();

  for (const item of items) {
    if (!item) continue;

    if (item.isBlank) {
      pdfDoc.addPage([item.width || 900, item.height || 1200]);
      continue;
    }

    if (!item.buffer || item.buffer.byteLength === 0) continue;

    try {
      const buf = item.buffer instanceof Uint8Array ? item.buffer : new Uint8Array(item.buffer);
      const embeddedImg = item.isPng
        ? await pdfDoc.embedPng(buf)
        : await pdfDoc.embedJpg(buf);

      const { width, height } = embeddedImg;
      const pdfPage = pdfDoc.addPage([width, height]);
      pdfPage.drawImage(embeddedImg, { x: 0, y: 0, width, height });
    } catch (err) {
      // Skip malformed page buffer rather than aborting the whole PDF
      console.warn(`[PdfCompileWorker] Skipped page ${item.pageNum || '?'}: ${err.message}`);
    }
  }

  return await pdfDoc.save();
}

(async () => {
  try {
    const items = (workerData && workerData.items) || [];
    const pdfBytes = await compilePages(items);
    // pdfDoc.save() returns a fresh unpooled Uint8Array; safe to transfer zero-copy
    parentPort.postMessage({ ok: true, pdfBytes }, [pdfBytes.buffer]);
  } catch (err) {
    parentPort.postMessage({ ok: false, error: err.message || 'PDF worker compilation failed' });
  }
})();
