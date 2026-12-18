// Grok text calls with a strict JSON schema (docs.grok.com, Structured outputs).
// Responses API: POST /v1/responses with text.format = { type: "json_schema", name, schema, strict }.
// Chat Completions (legacy): POST /v1/chat/completions with response_format.json_schema.

export async function grokJson({ config, system, user, name, schema, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const headers = { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' };
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
  try {
    if (config.textApi === 'chat') {
      const res = await fetch(`${config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({ model: config.textModel, messages, response_format: { type: 'json_schema', json_schema: { name, schema, strict: true } } }),
      });
      const data = await readJson(res);
      return JSON.parse(data.choices[0].message.content);
    }
    const res = await fetch(`${config.baseUrl}/responses`, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({ model: config.textModel, input: messages, text: { format: { type: 'json_schema', name, schema, strict: true } } }),
    });
    return JSON.parse(outputText(await readJson(res)));
  } finally {
    clearTimeout(timer);
  }
}

async function readJson(res) {
  const text = await res.text();
  if (!res.ok) throw new Error(`xAI ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

// The SDKs offer output_text, the raw reply nests it in output[].content[].
function outputText(data) {
  if (typeof data.output_text === 'string') return data.output_text;
  const message = (data.output || []).find((item) => item.type === 'message');
  const part = message?.content?.find((c) => c.type === 'output_text');
  if (!part) throw new Error('xAI response without output_text');
  return part.text;
}
