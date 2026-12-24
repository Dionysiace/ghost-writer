// Standalone diagnostic script to test OpenRouter (or any OpenAI-compatible) endpoint, model, and API key.
// Usage (PowerShell):
//   $env:OPENROUTER_API_KEY="sk-or-v1-..."
//   $env:OPENROUTER_MODEL="openai/gpt-4o-mini"
//   node scripts/test-openrouter.mjs
//
// Or pass via CLI args:
//   node scripts/test-openrouter.mjs <endpoint> <model> <apiKey>

const endpoint = (
  process.argv[2] ||
  process.env.OPENROUTER_ENDPOINT ||
  "https://openrouter.ai/api/v1/chat/completions"
).trim();
const model = (process.argv[3] || process.env.OPENROUTER_MODEL || "").trim();
const apiKey = (process.argv[4] || process.env.OPENROUTER_API_KEY || "").trim();

if (!model || !apiKey) {
  console.error(
    "缺少参数。请设置环境变量 OPENROUTER_MODEL 和 OPENROUTER_API_KEY，或运行：\n" +
      "  node scripts/test-openrouter.mjs https://openrouter.ai/api/v1/chat/completions <model> <apiKey>",
  );
  process.exit(1);
}

async function main() {
  console.log("Endpoint:", endpoint);
  console.log("Model:   ", model);
  console.log("Key:     ", `${apiKey.slice(0, 10)}...${apiKey.slice(-4)}`);
  console.log("---");

  // 1. Check key status via OpenRouter /auth/key when using openrouter.ai
  if (endpoint.toLowerCase().includes("openrouter.ai")) {
    try {
      const keyRes = await fetch("https://openrouter.ai/api/v1/auth/key", {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      const keyBody = await keyRes.text();
      console.log(`[GET /auth/key] HTTP ${keyRes.status}`);
      console.log(keyBody);
      console.log("---");
    } catch (err) {
      console.error("[GET /auth/key] failed:", err);
    }
  }

  // 2. Test chat/completions (non-streaming)
  const started = Date.now();
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      "HTTP-Referer": "https://ghost-writer.local",
      "X-Title": "Ghost Writer",
    },
    body: JSON.stringify({
      model,
      stream: false,
      max_tokens: 16,
      messages: [{ role: "user", content: "hi" }],
    }),
  });

  const elapsed = Date.now() - started;
  const rawBody = await res.text();
  console.log(`[POST chat/completions] HTTP ${res.status} (${elapsed} ms)`);
  try {
    console.log(JSON.stringify(JSON.parse(rawBody), null, 2));
  } catch {
    console.log(rawBody);
  }
}

main().catch((err) => {
  console.error("Request error:", err);
  process.exit(1);
});
