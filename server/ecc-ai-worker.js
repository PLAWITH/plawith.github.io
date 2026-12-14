/* Exam Command Centre: free AI for the site, no key needed in the browser.
   Speaks the OpenAI chat-completions format, so the site can use it like Groq.
   Runs Gemma 4 on Cloudflare Workers AI (free daily allowance). */

const MODEL = "@cf/google/gemma-4-26b-a4b-it";
const ALLOWED = [/^https:\/\/plawith\.github\.io$/, /^http:\/\/localhost(:\d+)?$/, /^http:\/\/127\.0\.0\.1(:\d+)?$/];
const PER_DAY = 250;            // requests per person (IP) per day
const MAX_BODY = 8 * 1024 * 1024;
const MAX_IMAGES = 4;
const MAX_TOKENS = 2048;

function cors(origin) {
  return {
    "Access-Control-Allow-Origin": origin || "https://plawith.github.io",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-ECC-Device",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}
function err(status, message, code, origin) {
  return new Response(JSON.stringify({ error: { message, code } }), { status, headers: { "Content-Type": "application/json", ...cors(origin) } });
}

/* a soft per-day counter kept in the edge cache: no storage limits, resets every day (IST) */
async function bumpDaily(key) {
  const day = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
  const url = "https://ecc-ai.internal/count/" + day + "/" + encodeURIComponent(key);
  const cache = caches.default;
  const hit = await cache.match(url);
  const n = (hit ? parseInt(await hit.text(), 10) || 0 : 0) + 1;
  await cache.put(url, new Response(String(n), { headers: { "Cache-Control": "max-age=90000" } }));
  return n;
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    const okOrigin = ALLOWED.some((r) => r.test(origin));
    const url = new URL(request.url);

    if (request.method === "OPTIONS") return new Response(null, { status: okOrigin ? 204 : 403, headers: okOrigin ? cors(origin) : {} });
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/v1/models")) {
      return new Response(JSON.stringify({ ok: true, object: "list", data: [{ id: MODEL, object: "model" }] }), { headers: { "Content-Type": "application/json", ...(okOrigin ? cors(origin) : {}) } });
    }
    if (!okOrigin) return err(403, "This AI only works on the Exam Command Centre site.", "origin");
    if (request.method !== "POST" || url.pathname !== "/v1/chat/completions") return err(404, "Not found.", "not_found", origin);

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const { success } = await env.RL.limit({ key: ip });
    if (!success) return err(429, "Too many AI requests in a minute. Wait a moment and try again.", "rate_limited", origin);
    if ((await bumpDaily(ip)) > PER_DAY) return err(429, "You've used today's free AI requests. They come back tomorrow morning.", "daily_limit", origin);

    const len = parseInt(request.headers.get("Content-Length") || "0", 10);
    if (len > MAX_BODY) return err(413, "That request is too big. Try fewer or smaller photos.", "too_big", origin);
    let body;
    try { body = await request.json(); } catch (e) { return err(400, "The request wasn't valid JSON.", "bad_json", origin); }
    if (!body || !Array.isArray(body.messages) || !body.messages.length) return err(400, "No messages were sent.", "bad_request", origin);

    let imgs = 0;
    for (const m of body.messages) if (Array.isArray(m.content)) for (const p of m.content) if (p && p.type === "image_url") imgs++;
    if (imgs > MAX_IMAGES) return err(400, "Send at most " + MAX_IMAGES + " photos at a time.", "too_many_images", origin);

    /* the site shows plain text, so ask for maths without LaTeX */
    const STYLE = "Write maths in plain text with Unicode symbols (√2, x², ½, ×, ÷, π, ≤), never LaTeX or $ signs.";
    const msgs = body.messages.slice();
    if (msgs[0] && msgs[0].role === "system" && typeof msgs[0].content === "string") msgs[0] = { role: "system", content: msgs[0].content + "\n\n" + STYLE };
    else msgs.unshift({ role: "system", content: STYLE });
    const input = {
      messages: msgs,
      max_tokens: Math.min(parseInt(body.max_tokens || body.max_completion_tokens || 1500, 10) || 1500, MAX_TOKENS),
      temperature: typeof body.temperature === "number" ? Math.max(0, Math.min(1.2, body.temperature)) : 0.5,
      chat_template_kwargs: { enable_thinking: false },
    };
    if (Array.isArray(body.tools) && body.tools.length) { input.tools = body.tools.slice(0, 40); if (body.tool_choice) input.tool_choice = body.tool_choice; }
    if (body.response_format && body.response_format.type === "json_object") input.response_format = { type: "json_object" };
    if (body.stream) input.stream = true;

    let out;
    try { out = await env.AI.run(MODEL, input); }
    catch (e) {
      const msg = String((e && e.message) || e);
      if (/4006|daily free allocation|neurons/i.test(msg)) return err(429, "The free AI has used up today's allowance. It comes back at 5:30 am.", "no_credits_today", origin);
      if (/3040|capacity/i.test(msg)) return err(503, "The free AI is busy right now. Try again in a minute.", "busy", origin);
      if (/image/i.test(msg)) return err(400, "That photo couldn't be read. Try a clearer or bigger one.", "bad_image", origin);
      return err(502, "The free AI had a problem: " + msg.slice(0, 200), "upstream", origin);
    }

    if (input.stream && out instanceof ReadableStream) {
      return new Response(out, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", ...cors(origin) } });
    }
    if (out && !out.choices && typeof out.response === "string") {
      out = { object: "chat.completion", model: MODEL, choices: [{ index: 0, message: { role: "assistant", content: out.response }, finish_reason: "stop" }] };
    }
    return new Response(JSON.stringify(out), { headers: { "Content-Type": "application/json", ...cors(origin) } });
  },
};
