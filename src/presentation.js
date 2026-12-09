const fencePattern = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/;
const customEmojiPattern = /^<a?:[A-Za-z0-9_]{2,32}:\d{17,20}>/;

export function splitMessage(text, limit = 2000) {
  let buffer = '';
  let fence;
  const chunks = [];
  const bodyLimit = limit - 105;
  function flush() {
    if (!buffer.trim()) return;
    chunks.push(buffer.trimEnd() + (fence ? '\n' + fence.marker : ''));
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
      let next = reasoning ? `**${status}**\n${reasoning}` : `**${status}**`;
      if (answer.trim()) {
        const [first, overflow] = splitMessage(answer);
        next = overflow ? first + '\n\n_More to follow…_' : first;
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
