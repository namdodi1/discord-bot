import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

async function readPdf(bytes, limits) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({
    data: bytes, disableFontFace: true, useSystemFonts: false, stopAtErrors: true,
  });
  try {
    const pdf = await task.promise;
    const pages = [];
    let characters = 0;
    const count = Math.min(pdf.numPages, limits.pdfPages);
    for (let pageNumber = 1; pageNumber <= count && characters < limits.documentCharacters; pageNumber++) {
      const page = await pdf.getPage(pageNumber);
      const { items } = await page.getTextContent();
      const text = items.map(item => (item.str ?? '') + (item.hasEOL ? '\n' : ' ')).join('').trim();
      if (text) {
        pages.push(`Page ${pageNumber}\n${text}`);
        characters += text.length;
      }
      page.cleanup();
    }
    if (!pages.length) return { error: 'No text layer found. Upload the pages as PNG or JPEG images.' };
    return { text: pages.join('\n\n'), truncated: pdf.numPages > count };
  } finally {
    await task.destroy();
  }
}

async function readDocx(bytes) {
  const [{ default: zip }, { default: mammoth }] = await Promise.all([
    import('yauzl'), import('mammoth'),
  ]);
  const archive = await zip.fromBufferPromise(Buffer.from(bytes), { lazyEntries: true });
  try {
    let total = 0;
    for await (const entry of archive.eachEntry()) {
      total += entry.uncompressedSize;
      if (archive.entryCount > 2000 || total > 32 * 1024 * 1024) {
        return { error: 'Expanded DOCX exceeds the document processing limit.' };
      }
    }
  } finally {
    if (archive.isOpen) archive.close();
  }
  const result = await mammoth.extractRawText({ buffer: Buffer.from(bytes) });
  return { text: result.value.trim() };
}

if (!isMainThread) {
  try {
    const { bytes, limits, extension } = workerData;
    const result = extension === '.pdf' ? await readPdf(bytes, limits) : await readDocx(bytes);
    parentPort.postMessage(result);
  } catch {
    parentPort.postMessage({ error: 'Could not parse this document.' });
  }
}

export function extractDocument(bytes, extension, limits, signal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
  deadline.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { bytes, extension, limits }, stdout: true, stderr: true,
      execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 192, stackSizeMb: 4 },
    });
    worker.stdout.resume();
    worker.stderr.resume();
    function finish(callback, value) {
      deadline.removeEventListener('abort', cancel);
      void worker.terminate();
      callback(value);
    }
    function cancel() {
      finish(reject, deadline.reason);
    }
    deadline.addEventListener('abort', cancel, { once: true });
    worker.once('message', result => finish(resolve, result));
    worker.once('error', error => finish(reject, error));
    worker.once('exit', () => finish(reject, new Error('Document parser exited.')));
    if (deadline.aborted) cancel();
  });
}
