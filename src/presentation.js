const fencePattern = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/;
const customEmojiPattern = /^<a?:[A-Za-z0-9_]{2,32}:\d{17,20}>/;

function tableCells(line = '') {
  const cells = [''];
  for (const token of line.trim().match(/\\.|[^\\|]+|[\\|]/g) ?? []) {
    if (token === '|') cells.push('');
    else cells[cells.length - 1] += token;
  }
  if (cells.length === 1) return [];
  if (cells[0] === '') cells.shift();
  if (cells.at(-1) === '') cells.pop();
  return cells.map(cell => cell.trim());
}

function readTable(lines, index) {
  const delimiter = lines[index + 1];
  if (!delimiter?.includes('|') || !/^[\s|:-]+$/.test(delimiter)) return undefined;
  const headings = tableCells(lines[index]);
  const separators = tableCells(delimiter);
  if (!headings.length || headings.length !== separators.length ||
      !separators.every(cell => /^:?-+:?$/.test(cell))) return undefined;

  const rows = [];
  let end = index + 2;
  for (; end < lines.length; end++) {
    const cells = tableCells(lines[end]);
    if (!cells.length) break;
    const fields = cells.flatMap((cell, column) => {
      if (!cell) return [];
      const heading = headings[column];
      return heading ? [`${heading} — ${cell}`] : [cell];
    });
    if (fields.length) rows.push(`- ${fields.join(' · ')}`);
  }
  if (!rows.length) rows.push(...headings.filter(Boolean).map(heading => `- ${heading}`));
  return { rows, end };
}

function closesFence(match, opening) {
  return match && match[1][0] === opening[1][0] && match[1].length >= opening[1].length && !match[2].trim();
}

export function formatDiscordText(text) {
  if (!text.includes('|')) return text;
  const lines = text.split('\n');
  const output = [];
  let fence;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const marker = fencePattern.exec(line);
    if (fence) {
      if (closesFence(marker, fence)) fence = undefined;
    } else if (marker) {
      const markdownFence = /^(?:md|markdown)?$/i.test(marker[2].trim());
      if (markdownFence) {
        let start = index + 1;
        while (start < lines.length && !lines[start].trim()) start++;
        const table = readTable(lines, start);
        if (table) {
          let end = table.end;
          while (end < lines.length && !lines[end].trim()) end++;
          if (end === lines.length || closesFence(fencePattern.exec(lines[end]), marker)) {
            output.push(...table.rows);
            index = end;
            continue;
          }
        }
      }
      fence = marker;
    } else {
      const table = readTable(lines, index);
      if (table) {
        output.push(...table.rows);
        index = table.end - 1;
        continue;
      }
    }
    output.push(line);
  }
  return output.join('\n');
}

export function splitMessage(text, limit = 2000) {
  let buffer = '';
  let fence;
  const chunks = [];
  const bodyLimit = limit - 105;
  function flush() {
    if (buffer.trim()) chunks.push(buffer.trimEnd() + (fence ? '\n' + fence.marker : ''));
    buffer = fence ? fence.open + '\n' : '';
  }
  for (let line of text.split(/(?<=\n)/)) {
    const match = fencePattern.exec(line);
    if (match && line.length < 100 && (!fence ||
      (match[1][0] === fence.marker[0] && match[1].length >= fence.marker.length && !match[2].trim()))) {
      if (buffer.length + line.length > bodyLimit) flush();
      buffer += line;
      fence = fence ? undefined : { marker: match[1], open: line.trimEnd() };
      continue;
    }
    if (line.length <= bodyLimit && buffer.length + line.length > bodyLimit) flush();
    while (buffer.length + line.length > bodyLimit) {
      let cut = bodyLimit - buffer.length;
      if (cut > 0 && /[\uD800-\uDBFF]/.test(line[cut - 1])) cut--;
      const emojiStart = cut > 0 ? line.lastIndexOf('<', cut - 1) : -1;
      if (emojiStart > 0 || (emojiStart === 0 && buffer.length)) {
        const emoji = customEmojiPattern.exec(line.slice(emojiStart))?.[0];
        if (emoji && emojiStart + emoji.length > cut) cut = emojiStart;
      }
      buffer += line.slice(0, cut);
      line = line.slice(cut);
      flush();
    }
    buffer += line;
  }
  flush();
  return chunks.length ? chunks : ['No content was returned.'];
}

export function previewEdits({ edit, interval = 2000, onError = () => {}, now = Date.now }) {
  let status = 'Thinking…';
  let reasoning = '';
  let answer = '';
  let last = now();
  let timer;
  let inFlight;
  let closed = false;
  let shown = '**Thinking…**';

  function schedule() {
    if (closed || timer || inFlight) return;
    timer = setTimeout(() => {
      timer = undefined;
      let next;
      if (answer.trim()) {
        const [first, overflow] = splitMessage(formatDiscordText(answer));
        next = overflow ? first + '\n\n_More to follow…_' : first;
      } else {
        const shownReasoning = formatDiscordText(reasoning).slice(-1000).replace(/^[\uDC00-\uDFFF]/, '');
        next = shownReasoning ? `**${status}**\n${shownReasoning}` : `**${status}**`;
      }
      if (next === shown) return;
      last = now();
      shown = next;
      inFlight = Promise.resolve().then(() => edit(next)).catch(onError).finally(() => {
        inFlight = undefined;
        schedule();
      });
    }, Math.max(0, interval - (now() - last)));
  }
  return {
    status(next) {
      status = next;
      reasoning = '';
      answer = '';
      schedule();
    },
    reasoning(delta) {
      if (answer) return;
      reasoning = (reasoning + delta).slice(-1000).replace(/^[\uDC00-\uDFFF]/, '');
      schedule();
    },
    answer(delta) {
      answer += delta;
      schedule();
    },
    async close() {
      closed = true;
      clearTimeout(timer);
      await inFlight;
      const delay = interval - (now() - last);
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    },
  };
}
