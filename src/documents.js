import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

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
    parentPort.postMessage(await readDocx(workerData));
  } catch {
    parentPort.postMessage({ error: 'Could not parse this document.' });
  }
}

export function extractDocx(bytes, signal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
  deadline.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: bytes, stdout: true, stderr: true,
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
