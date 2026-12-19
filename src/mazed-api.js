// Read-only requests to Mazed's REST API, shared by the dialer, the webhook check, the session watch and the MCP server.
// The key is never logged, and a redirect is refused so it can't leave Mazed's host.

export const mazedUrl = (config, path) => `${String(config.mazedApiUrl || '').replace(/\/+$/, '')}${path}`;

// GET {MAZED_API_URL}{path} as JSON. null when Mazed refuses, answers no JSON, takes too long or can't be reached.
export async function mazedGet(config, path, timeoutMs = 5000) {
  try {
    const res = await fetch(mazedUrl(config, path), {
      headers: { Authorization: `Bearer ${config.mazedAuthKey}` },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

// A session id as Mazed writes it, safe to put into a URL.
export const isSessionId = (value) => typeof value === 'string' && /^[\w-]{1,64}$/.test(value);
