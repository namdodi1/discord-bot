import { extname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { extractDocx } from './documents.js';
import { errorDetails } from './logging.js';
import { loadVisionPrompt } from './prompts.js';

const types = new Set(['.txt', '.md', '.markdown', '.csv', '.json', '.docx', '.png', '.jpg', '.jpeg']);
const imageTypes = new Set(['.png', '.jpg', '.jpeg']);
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');

function imageDataUrl(bytes) {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const isPng = data.subarray(0, pngSignature.length).equals(pngSignature);
  const isJpeg = data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  if (!isPng && !isJpeg) throw new Error('Attachment is not a PNG or JPEG image.');
  return `data:image/${isPng ? 'png' : 'jpeg'};base64,${data.toString('base64')}`;
}

export function isImageAttachment(file) {
  return imageTypes.has(extname(String(file.name ?? '')).toLowerCase());
}

function discordAttachmentUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || !['cdn.discordapp.com', 'media.discordapp.net'].includes(url.host) ||
      !/^\/(?:attachments|ephemeral-attachments)\//.test(url.pathname) || url.username || url.password) {
    throw new Error('Invalid Discord attachment URL.');
  }
  return url.href;
}

async function download(url, maxBytes, signal) {
  const response = await fetch(url, { signal, redirect: 'error' });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error('Attachment unavailable or over the limit.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error('Attachment over the limit.');
    chunks.push(chunk);
  }
  return new Uint8Array(Buffer.concat(chunks, size));
}

export async function readTextAttachment(file, maxBytes, signal) {
  if (extname(file.name ?? '').toLowerCase() !== '.txt' || file.size > maxBytes) {
    throw new Error('A supported .txt file is required.');
  }
  const bytes = await download(discordAttachmentUrl(file.url), maxBytes, signal);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
}

async function inspectImage({ url, question, providers, model, signal, reasoning, visionPrompt }) {
  let receivedReasoning = false;
  const request = {
    model, maxTokens: 2048, signal,
    onReasoning(delta) {
      receivedReasoning ||= Boolean(delta);
      reasoning?.(delta);
    },
    messages: [
      { role: 'system', content: visionPrompt },
      { role: 'user', content: [
        { type: 'text', text: question.slice(0, 4000) || 'Describe this image and transcribe important visible text.' },
        { type: 'image_url', image_url: { url } },
      ] },
    ],
  };
  try {
    return await providers.generate(request);
  } catch (error) {
    if (receivedReasoning || ![502, 503, 504].includes(error.status)) throw error;
    await delay(1000, undefined, { signal });
    return providers.generate(request);
  }
}

function attachmentIssue(error, isImage) {
  if (isImage && error.status === 429) return 'Dịch vụ đọc ảnh NVIDIA đang giới hạn lượt gọi. Hãy thử lại sau.';
  if (isImage && error.status >= 500) {
    return `Dịch vụ đọc ảnh NVIDIA tạm thời gián đoạn (HTTP ${error.status}). Hãy thử lại sau.`;
  }
  return 'Could not read this attachment. It may be inaccessible or invalid.';
}

export async function readAttachments({ files, question, providers, config, signal, status, reasoning, visionPrompt,
  log = () => {} }) {
  const { limits, models } = config;
  const notes = [];
  const evidence = [];
  if (files.length > limits.attachments) {
    notes.push(`Only the first ${limits.attachments} attachments were processed.`);
  }
  for (const file of files.slice(0, limits.attachments)) {
    const name = String(file.name ?? 'attachment').slice(0, 180);
    const extension = extname(name).toLowerCase();
    if (!types.has(extension) || file.size > limits.attachmentBytes) {
      notes.push(`${name}: unsupported type or attachment exceeds the size limit.`);
      continue;
    }
    const isImage = imageTypes.has(extension);
    let stage = 'download';
    try {
      const url = discordAttachmentUrl(file.url);
      status(isImage ? 'Analyzing the image…' : 'Reading the attachment…');
      const bytes = await download(url, limits.attachmentBytes,
        AbortSignal.any([signal, AbortSignal.timeout(15000)]));
      let result;
      if (isImage) {
        stage = 'decode_image';
        const dataUrl = imageDataUrl(bytes);
        stage = 'vision';
        visionPrompt ??= loadVisionPrompt();
        const started = performance.now();
        log('vision.started', { model: models.vision, bytes: bytes.byteLength });
        const observation = await inspectImage({ url: dataUrl, question, providers, model: models.vision,
          signal, reasoning, visionPrompt });
        log('vision.completed', { model: models.vision, elapsedMs: Math.round(performance.now() - started) });
        result = { text: observation.content };
      } else {
        stage = 'read_document';
        result = extension === '.docx'
          ? await extractDocx(bytes, signal)
          : { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim() };
      }
      if (!result.text) {
        notes.push(`${name}: ${result.error ?? 'No readable text found.'}`);
        continue;
      }
      if (result.text.length > limits.documentCharacters) {
        notes.push(`${name}: only the first portion was read.`);
      }
      evidence.push({ name, text: result.text.slice(0, limits.documentCharacters) });
    } catch (error) {
      signal.throwIfAborted();
      log('attachment.failed', { stage, type: isImage ? 'image' : 'document', ...errorDetails(error) }, 'warn');
      notes.push(`${name}: ${attachmentIssue(error, stage === 'vision')}`);
    }
  }
  return { notes, evidence };
}
