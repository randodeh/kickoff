// Minimal Langfuse tracer over the public ingestion API (no dependencies).
// Optional: off unless LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY are set.
const crypto = require('crypto');

const host = () => (process.env.LANGFUSE_HOST || 'https://cloud.langfuse.com').replace(/\/$/, '');
const enabled = () => !!(process.env.LANGFUSE_PUBLIC_KEY && process.env.LANGFUSE_SECRET_KEY);
const id = () => crypto.randomUUID();
const now = () => new Date().toISOString();

function trace(name, input, metadata = {}) {
  const traceId = id();
  const batch = [];
  const push = (type, body) => batch.push({ id: id(), type, timestamp: now(), body });
  push('trace-create', { id: traceId, name, input, metadata, timestamp: now(), tags: ['moment-machine'] });

  return {
    id: traceId,
    // run fn as a span; records input/output/timing, rethrows errors after recording them
    async span(spanName, spanInput, fn) {
      const startTime = now();
      try {
        const out = await fn();
        push('span-create', { id: id(), traceId, name: spanName, startTime, endTime: now(), input: spanInput, output: out });
        return out;
      } catch (e) {
        push('span-create', { id: id(), traceId, name: spanName, startTime, endTime: now(), input: spanInput, level: 'ERROR', statusMessage: e.message });
        throw e;
      }
    },
    generation({ name: genName, model, input: genInput, output, startTime, usage, error }) {
      push('generation-create', {
        id: id(), traceId, name: genName, model, startTime, endTime: now(), input: genInput, output,
        ...(usage ? { usage: { input: usage.prompt_tokens, output: usage.completion_tokens, unit: 'TOKENS' } } : {}),
        ...(error ? { level: 'ERROR', statusMessage: error } : {}),
      });
    },
    async end(output) {
      push('trace-create', { id: traceId, output });
      if (!enabled()) return;
      try {
        const auth = Buffer.from(`${process.env.LANGFUSE_PUBLIC_KEY}:${process.env.LANGFUSE_SECRET_KEY}`).toString('base64');
        const r = await fetch(`${host()}/api/public/ingestion`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Basic ${auth}` },
          body: JSON.stringify({ batch }), signal: AbortSignal.timeout(10000),
        });
        if (r.status >= 300) console.error('[langfuse]', r.status, (await r.text()).slice(0, 200));
      } catch (e) { console.error('[langfuse]', e.message); }
    },
  };
}

module.exports = { trace, enabled };
