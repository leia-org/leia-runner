import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);

it('exports unmasked, untruncated chat text only for opted-in participant turns', async () => {
  const spans = [];
  const listener = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    for (const resource of payload.resourceSpans) {
      for (const scope of resource.scopeSpans) spans.push(...scope.spans);
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{}');
  });
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  vi.stubEnv('LANGFUSE_BASE_URL', `http://127.0.0.1:${listener.address().port}`);
  vi.stubEnv('LANGFUSE_PUBLIC_KEY', 'fixture-public-key');
  vi.stubEnv('LANGFUSE_SECRET_KEY', 'fixture-secret-key');
  vi.stubEnv('LANGFUSE_TRACE_CONTENT', 'full');
  const { withTrace, withGeneration, shutdownTracing } = require('../services/langfuseTracing');

  const participant = 'participant@example.test ' + 'question '.repeat(350);
  const assistant = 'https://example.test/answer ' + 'answer '.repeat(350);
  const traceOpts = { traceConversation: true, sessionId: 'fixture-session' };
  try {
    await withTrace('runner.chat', async () => {
      await withGeneration('runner.provider', 'openai', 'gpt-test',
        async () => ({ output_text: 'private-provider-answer' }),
        { input: { text: 'private-provider-prompt' } },
      );
      return { toolCalls: [{ name: 'private-tool-call' }] };
    }, { ...traceOpts, input: { type: 'message', text: participant } });
    await withTrace('runner.chat', async () => ({ message: assistant }), {
      ...traceOpts, input: { type: 'tool-continuation', text: 'private-tool-result' },
    });
    await withTrace('runner.chat', async () => ({ message: 'Hello' }), {
      ...traceOpts, input: { type: 'opening', text: 'private-opening-instructions' },
    });
    await withTrace('runner.chat', async () => ({ message: 'declined-answer' }), {
      input: { type: 'message', text: 'declined-turn' },
    });
    await withTrace('runner.chat', async () => ({ message: 'suppressed-answer' }), {
      ...traceOpts, suppressTracing: true, input: { type: 'message', text: 'suppressed-turn' },
    });
    await shutdownTracing();

    const observations = spans.map((span) => {
      const attributes = Object.fromEntries(span.attributes.map(({ key, value }) => [key, value.stringValue]));
      return {
        name: span.name,
        sessionId: attributes['langfuse.session.id'],
        input: JSON.parse(attributes['langfuse.observation.input']),
        output: JSON.parse(attributes['langfuse.observation.output']),
      };
    });
    expect(observations).toHaveLength(5);
    const question = observations.find(({ input }) => input.text === participant);
    const answer = observations.find(({ input }) => input.type === 'tool-continuation');
    expect(question?.output).toMatchObject({ status: 'ok', toolCalls: 1 });
    expect(answer?.output.text).toBe(assistant);
    expect(answer?.sessionId).toBe(question?.sessionId);
    expect(observations.find(({ input }) => input.type === 'opening')?.output.text).toBe('Hello');
    expect(JSON.stringify(observations)).not.toMatch(/private-|declined-|suppressed-/);
  } finally {
    vi.unstubAllEnvs();
    await new Promise((resolve) => listener.close(resolve));
  }
});
