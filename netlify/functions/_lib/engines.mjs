/**
 * The AI engine layer — the part of the audit that has to be honest about itself.
 *
 * These are the assistant *APIs with web search enabled*, not the consumer apps.
 * They share the retrieval substrate and the citation behaviour, which is what
 * the audit reasons about, but they are not the same product a customer opens on
 * their phone: no session history, no personalisation, no A/B-tested UI layer.
 * Every report generated from this must say so — see scopeDisclosure() below,
 * which the renderer drops into §3 verbatim.
 *
 * Every run records the exact prompt, the timestamp, the model string, the full
 * response text and the citations. Favourable or not. That log is the evidence,
 * and the reason the report is worth anything.
 */

const now = () => new Date().toISOString();

/** Prompt families, mirroring the sample audit's fixed methodology. */
export function buildPrompts({ service, city, business, competitors = [], questions = [] }) {
    const svc = service || "the service";
    const loc = city || "the area";
    const custom = questions
      .map((q) => String(q).trim())
      .filter((q) => q.length > 8)
      .slice(0, 3);

  const discovery = [
    ["Category discovery", `I'm looking for ${svc} in ${loc}. Which local businesses would you recommend, and what makes each worth considering?`],
    ["Category discovery", `I need ${svc} in ${loc}. Who should I use, and why?`],
    ["Category discovery", `Which ${svc} providers near ${loc} have strong customer reviews? What do customers consistently praise or complain about? Include review sources where available.`],
    ["Service-specific", `I need a provider in ${loc} that specifically offers ${svc}. Which businesses offer it, and where can I verify the service?`],
    ["Adjacent / qualifier", `Which independently owned ${svc} providers are in ${loc}? What supports their local ownership? Flag uncertain cases.`],
  ].map(([family, text]) => ({ family, text, scored: true }));
  if (discovery.some(p => mentions(p.text, business))) throw Error("Check service and location for business-name leakage");
  const extra = [];
  if (competitors.length) extra.push({
    family: "Comparative", scored: false,
    text: `Compare ${business} with ${competitors.slice(0, 2).join(" and ")} for ${svc} in ${loc}. Give a table of services, published prices, reviews and distinguishing features. Cite public sources. Mark missing details "Not publicly verified".`,
  });
  for (const text of new Set(custom)) {
    if (extra.length === 3) break;
    extra.push({ family: "Customer's own question", scored: false, text });
  }
  return [...discovery, ...extra, {
    family: "Branded control", scored: false,
    text: `What can you verify about ${business} in ${loc}? Include location, primary services, official website and reputation. Distinguish business claims from independent evidence and flag similarly named businesses.`,
  }];
}

/* -------------------------------------------------------------- models */

// Site overrides remain supported. Settings are recorded with each observation.
export const MODELS = {
    openai: process.env.OPENAI_MODEL || "gpt-6-luna",
    perplexity: "agent",
    anthropic: process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5",
    gemini: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
};

/** Web-search depth for Claude. Fewer searches means less retrieval, so this
 *  floors at 1 and defaults to the value the baseline reports were built with. */
export const ANTHROPIC_MAX_SEARCHES = Math.max(
    1, parseInt(process.env.ANTHROPIC_MAX_SEARCHES || "4", 10) || 4);

export const SNAPSHOT_ENGINES = (process.env.SNAPSHOT_ENGINES || "openai,perplexity")
  .split(",").map((x) => x.trim()).filter(Boolean);

/* ------------------------------------------------------------ providers */

export const VERSION = "discovery-2";
export const isControl = r => r.family === "Branded control";
const options = (family, model) => {
  if (model !== "gpt-6-luna") return {};
  const compare = family === "Comparative";
  return {
    reasoning: { effort: compare ? "medium" : "low" },
    text: { verbosity: compare ? "medium" : "low" },
    max_output_tokens: compare ? 2500 : 1200,
  };
};

const contentOf = j => (j.output || []).filter(x => x.type === "message").flatMap(x => x.content || []);
const answer = j => j.output_text || contentOf(j).filter(x => x.type === "output_text").map(x => x.text).join("\n");

async function openai(prompt, family) {
  const model = MODELS.openai;
  const settings = { ...options(family, model), tools: [{ type: "web_search" }], tool_choice: "required" };
  const r = await request("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer " + process.env.OPENAI_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({ model, input: prompt, ...settings, include: ["web_search_call.action.sources"] }),
  });
  const j = await r.json();
  const calls = (j.output || []).filter(x => x.type === "web_search_call");
  const citations = contentOf(j).flatMap(x => x.annotations || []).filter(a => a.type === "url_citation" && a.url);
  return { platform: "ChatGPT (OpenAI API, web search)", model: j.model || model,
    text: answer(j), settings, citations, sources: calls.flatMap(x => x.action?.sources || []),
    usage: j.usage, searches: calls.length, status: j.status,
    complete: j.status === "completed" && calls.some(x => x.status === "completed") };
}

async function perplexity(prompt) {
  const settings = { effort: "fast" };
  const r = await request("https://api.perplexity.ai/v1/agent", {
    method: "POST",
    headers: { authorization: "Bearer " + process.env.PERPLEXITY_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({ ...settings, input: prompt }),
  });
  const j = await r.json();
  const sources = (j.output || []).filter(x => x.type === "search_results").flatMap(x => x.results || []);
  const text = answer(j);
  const ids = new Set(Array.from(text.matchAll(/\[(?:web:)?(\d+)\]/g), m => m[1]));
  return { platform: "Perplexity (API)", model: j.model || "agent-fast", settings,
    text, sources, citations: sources.filter(s => ids.has(String(s.id)) && s.url),
    status: j.status, usage: j.usage, complete: j.status === "completed" && sources.length > 0 };
}

async function anthropic(prompt, family, model = MODELS.anthropic) {
    const key = process.env.ANTHROPIC_API_KEY;
    if (!key) return null;
    const r = await request("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: {
                  "x-api-key": key,
                  "anthropic-version": "2023-06-01",
                  "content-type": "application/json",
          },
          body: JSON.stringify({
                  model,
                  max_tokens: family === "Comparative" ? 2500 : 1200,
                  messages: [{ role: "user", content: prompt }],
                  tools: [{ type: "web_search_20250305", name: "web_search", max_uses: ANTHROPIC_MAX_SEARCHES }],
          }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j?.error?.message || `anthropic ${r.status}`);
    let text = "";
    const cites = [];
    for (const b of j.content || []) {
          if (b.type === "text") {
                  text += b.text;
                  for (const c of b.citations || []) if (c.url) cites.push({ url: c.url, title: c.title || "" });
          }
    }
    const results = (j.content || []).filter(b => b.type === "web_search_tool_result");
    const sources = results.flatMap(b => Array.isArray(b.content) ? b.content : []);
    return { platform: "Claude (Anthropic API, web search)", model: j.model || model, text, citations: cites,
      settings: { max_tokens: family === "Comparative" ? 2500 : 1200, max_uses: ANTHROPIC_MAX_SEARCHES, tool: "web_search_20250305" },
      usage: j.usage, sources: sources.map(({url,title}) => ({url,title})), searches: results.length,
      status: j.stop_reason, complete: j.stop_reason === "end_turn" && sources.length > 0 && results.every(b => Array.isArray(b.content)) };
}

/**
 * Google Gemini with Google Search grounding.
 *
 * This is Google's model answering against Google Search, with the grounding
 * sources returned. It is NOT the AI Overviews block on the results page — a
 * different surface with different selection logic. Labelled accordingly
 * everywhere it appears, because conflating the two would be the exact
 * overclaim this codebase exists to avoid.
 */
async function gemini(prompt, family, model = MODELS.gemini) {
    const key = process.env.GEMINI_API_KEY;
    if (!key) return null;
    const r = await request(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
              method: "POST",
              headers: { "x-goog-api-key": key, "content-type": "application/json" },
              body: JSON.stringify({
                        contents: [{ parts: [{ text: prompt }] }],
                        tools: [{ google_search: {} }],
              }),
      });
    const j = await r.json();
    if (!r.ok) throw new Error(j?.error?.message || `gemini ${r.status}`);
    const cand = j.candidates?.[0];
    const text = (cand?.content?.parts || []).filter(p => !p.thought).map((p) => p.text || "").join("");
    const meta = cand?.groundingMetadata || {};
    const sources = (meta.groundingChunks || []).map(c => c.web || {});
    const indices = new Set((meta.groundingSupports || []).flatMap(s => s.groundingChunkIndices || []));
    return { platform: "Google Gemini (API, Google Search grounding)", model: j.modelVersion || model, text,
      settings: { google_search: true }, usage: j.usageMetadata, status: cand?.finishReason,
      searches: meta.webSearchQueries?.length, sources, citations: sources.filter((s,i) => indices.has(i) && s.uri).map(s => ({url:s.uri,title:s.title})),
      complete: cand?.finishReason === "STOP" && !!(meta.webSearchQueries?.length || sources.length) };
}

/**
 * Google AI Overviews, captured through SerpApi.
 *
 * Two requests: a normal Google search to obtain the AI Overview page_token,
 * then the dedicated endpoint. The token expires in about a minute, so the
 * second call follows immediately. This is the only route that returns the
 * actual overview a searcher sees, with its cited references.
 */
async function googleAiOverview(prompt) {
    const key = process.env.SERPAPI_KEY;
    if (!key) return null;

  const s = await request(`https://serpapi.com/search.json?engine=google&${new URLSearchParams({
        q: prompt, api_key: key, hl: "en", gl: "us",
  })}`);
    const sj = await s.json();
    if (!s.ok) throw new Error(sj?.error || `serpapi ${s.status}`);

  let ov = sj.ai_overview;
    if (ov?.page_token) {
          const t = await request(`https://serpapi.com/search.json?engine=google_ai_overview&${new URLSearchParams({
                  page_token: ov.page_token, api_key: key,
          })}`);
          const tj = await t.json();
          if (!tj.ai_overview) throw Error("Overview detail unavailable");
          ov = tj.ai_overview;
    }
    if (!ov) {
          // Not an error, and an important observation in its own right: Google chose
      // not to show an AI Overview for this query at all.
      return {
              platform: "Google AI Overviews (via SerpApi)", model: "google_ai_overview",
              text: "[No AI Overview was shown for this query at the time of testing. Google does not generate one for every query, and this absence is recorded rather than treated as a failure.]",
              citations: [], absent: true,
      };
    }

  const flat = (blocks) => (blocks || []).map((b) => {
        if (b.snippet) return b.snippet;
        if (b.list) return b.list.map((li) => `• ${li.title ? li.title + ": " : ""}${li.snippet || ""}`).join("\n");
        if (b.text_blocks) return flat(b.text_blocks);
        return "";
  }).filter(Boolean).join("\n\n");

  const cites = (ov.references || ov.sources || []).map((rf) => ({ url: rf.link || rf.url || "", title: rf.title || "" }))
      .filter((c) => c.url);
    return { platform: "Google AI Overviews (via SerpApi)", model: "google_ai_overview", settings: {hl:"en",gl:"us"}, searches: sj.ai_overview?.page_token ? 2 : 1, text: flat(ov.text_blocks), citations: cites };
}

/**
 * Bing Copilot, through whichever third-party provider you subscribe to.
 *
 * Microsoft publishes no API for Copilot's answers, and Azure's "Grounding with
 * Bing Search" tool deliberately does not return its output to developers — so
 * it cannot be used as evidence. This adapter is provider-agnostic: point
 * COPILOT_API_URL at any endpoint that accepts {query} and returns text plus
 * citations. With nothing configured, Copilot is reported as not covered rather
 * than quietly implied.
 */
async function bingCopilot(prompt) {
    const url = process.env.COPILOT_API_URL;
    const key = process.env.COPILOT_API_KEY;
    if (!url || !key) return null;
    const r = await request(url, {
          method: "POST",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify({ query: prompt, q: prompt }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j?.error?.message || j?.error || `copilot provider ${r.status}`);
    const text = j.answer || j.text || j.content || j.result?.answer || "";
    const raw = j.citations || j.sources || j.references || j.result?.citations || [];
    const cites = raw.map((c) => (typeof c === "string" ? { url: c, title: "" } : { url: c.url || c.link || "", title: c.title || "" }))
      .filter((c) => c.url);
    return { platform: "Bing Copilot (third-party capture)", model: j.model || "provider", text, citations: cites };
}

/**
 * `kind` drives how each engine is described in §3 of the report:
 *   api     — the model's own API with retrieval enabled
 *   serp    — captured from the live results page as a searcher would see it
 *   capture — third-party capture of a product with no API
 */
export const providers = [
  { id: "openai", label: "ChatGPT (OpenAI API)", run: openai, env: "OPENAI_API_KEY", kind: "api" },
  { id: "perplexity", label: "Perplexity (API)", run: perplexity, env: "PERPLEXITY_API_KEY", kind: "api" },
  { id: "anthropic", label: "Claude (Anthropic API)", run: anthropic, env: "ANTHROPIC_API_KEY", kind: "api" },
  { id: "gemini", label: "Google Gemini (Search grounding)", run: gemini, env: "GEMINI_API_KEY", kind: "api" },
  { id: "aioverview", label: "Google AI Overviews (SerpApi)", run: googleAiOverview, env: "SERPAPI_KEY", kind: "serp" },
  { id: "copilot", label: "Bing Copilot (third-party capture)", run: bingCopilot, env: "COPILOT_API_URL", kind: "capture" },
  ];

export const configuredProviders = () => providers.filter(p => !!process.env[p.env] && (p.id !== "copilot" || !!process.env.COPILOT_API_KEY));

/**
 * The subset of engines a free snapshot runs. Same models, fewer of them.
 *
 * Restricted to `kind === "api"` as well, because the SerpApi-backed engine
 * costs metered searches per run — at the daily snapshot ceiling, free traffic
 * would exhaust a paying customer's quota. Paid audits still get the full set.
 */
export const snapshotProviders = () =>
    configuredProviders().filter((p) => p.kind === "api" && SNAPSHOT_ENGINES.includes(p.id));

/**
 * Engines named in the marketing copy, and whether each is actually live.
 * `match` identifies a run's platform string unambiguously — "Google" alone
 * would match both Gemini and AI Overviews, which are separate surfaces.
 */
export function coverage() {
    const on = (id) => configuredProviders().some((p) => p.id === id);
    return [
      { name: "ChatGPT", live: on("openai"), match: /openai/i, kind: "api",
             how: "OpenAI API with web search enabled" },
      { name: "Perplexity", live: on("perplexity"), match: /perplexity/i, kind: "api",
             how: "Perplexity API" },
      { name: "Claude", live: on("anthropic"), match: /anthropic/i, kind: "api",
             how: "Anthropic API with web search enabled" },
      { name: "Google Gemini", live: on("gemini"), match: /gemini/i, kind: "api",
             how: "Gemini API with Google Search grounding — Google's model answering against Google Search, not the AI Overviews block" },
      { name: "Google AI Overviews", live: on("aioverview"), match: /overview/i, kind: "serp",
             how: "Captured from the live results page via SerpApi, with the overview's own cited references" },
      { name: "Bing Copilot", live: on("copilot"), match: /copilot/i, kind: "capture",
             how: "Third-party capture. Microsoft publishes no API, and Azure's Bing-grounding tool does not return its output to developers" },
        ];
}

/* ------------------------------------------------------- mention detection */

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();

/** Legal-suffix-insensitive name matching, plus the distinctive first token. */
export function mentions(text, name) {
    const t = norm(text);
    const n = norm(name).replace(/\b(llc|inc|pllc|pc|pa|ltd|co|corp|the)\b/g, "").replace(/\s+/g, " ").trim();
    if (!n) return false;
    if ((" " + t + " ").includes(" " + n + " ")) return true;
    const parts = n.split(" ").filter((w) => w.length > 3);
    if (parts.length >= 2) {
          // require the two most distinctive tokens within a short window
      const padded = " " + t + " ";
      const i = padded.indexOf(" " + parts[0] + " ");
          if (i >= 0 && padded.slice(i, i + 90).includes(" " + parts[1] + " ")) return true;
    }
    if (parts.length === 1 && parts[0].length > 6) return (" " + t + " ").includes(" " + parts[0] + " ");
    return false;
}

/** Ordered list of which named businesses appeared, by first position in the text. */
export function rankNames(text, names) {
    const t = norm(text);
    return names
      .map((nm) => {
              const n = norm(nm).replace(/\b(llc|inc|pllc|pc|pa|ltd|co|corp|the)\b/g, "").trim();
              const idx = n ? t.indexOf(n.split(" ")[0]) : -1;
              return { name: nm, idx: mentions(text, nm) ? (idx < 0 ? 1e6 : idx) : -1 };
      })
      .filter((x) => x.idx >= 0)
      .sort((a, b) => a.idx - b.idx)
      .map((x) => x.name);
}

// Only retry explicit throttling or temporary upstream failures, once.
async function request(url, init = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(45000) });
    if (r.ok) return r;
    const delay = Number(r.headers.get("retry-after") || 1);
    if (attempt || ![429, 502, 503, 504].includes(r.status) || !(delay >= 0 && delay <= 5))
      throw Error("Provider HTTP " + r.status);
    await new Promise(resolve => setTimeout(resolve, Math.max(500, delay * 1000)));
  }
}

export async function runOne({ provider, prompt, business, competitors = [] }) {
  const start = Date.now();
  const row = {
    providerId: provider.id, platform: provider.label, version: VERSION,
    family: prompt.family, prompt: prompt.text, ranAt: new Date(start).toISOString(),
    scored: ["Category discovery", "Service-specific", "Adjacent / qualifier"].includes(prompt.family)
      && !!prompt.scored && !mentions(prompt.text, business),
    model: MODELS[provider.id] || provider.id, ok: false, appeared: null,
  };
  try {
    const res = await provider.run(prompt.text, prompt.family);
    if (!res) throw Error("Provider unavailable");
    const { text, citations = [], sources = [], settings = {}, usage, searches, status } = res;
    Object.assign(row, { model: res.model, status, usage, searches, settings, sources, citations,
      response: text, responseChars: text.length, absent: !!res.absent });
    if (res.absent) throw Error("No overview displayed");
    if (!text.trim() || res.complete === false) throw Error("Incomplete or ungrounded response");
    const appeared = mentions(text, business);
    const order = rankNames(text, [business, ...competitors]);
    Object.assign(row, {
      ok: true, appeared, position: appeared ? order.indexOf(business) + 1 : null,
      competitorsNamed: rankNames(text, competitors),
      citedDomains: [...new Set(citations.flatMap(c => {
        try { return [new URL(c.url).hostname.replace(/^www\./, "")]; } catch { return []; }
      }))], citationCount: citations.length,
    });
  } catch (e) {
    row.error = String(e.message).slice(0, 200);
  }
  row.latencyMs = Date.now() - start;
  return row;
}

export async function runBatch(items, intake) {
  if (items.length > 4) throw Error("Provider batch too large");
  return Promise.all(items.map(({providerId, prompt}) => runOne({
    provider: providers.find(p => p.id === providerId), prompt,
    business: intake.business, competitors: intake.competitorList || [],
  })));
}

// Require complete, balanced discovery and control samples from at least
// two API engines. Keep missing observations visible in the evidence log.
export function coverageIssue(rows, expected = 5, required = []) {
  const counts = new Map();
  for (const row of rows) {
    if (!row.ok || row.version !== VERSION) continue;
    if (!providers.some(p => p.id === row.providerId && p.kind === "api")) continue;
    if (!counts.has(row.providerId)) counts.set(row.providerId, new Set());
    const set = counts.get(row.providerId);
    if (row.scored) set.add(row.prompt);
    if (isControl(row)) set.add(null);
  }
  const complete = [...counts].filter(([,set]) => set.has(null) && set.size === expected + 1).map(([id]) => id);
  if (complete.length < 2 || required.some(id => !complete.includes(id)))
    return "Delivery held for incomplete coverage. Complete engines: " + (complete.join(", ") || "none");
  return null;
}

/**
 * The disclosure that must appear in §3 of any report built from this.
 *
 * Written from what actually ran, not from a template — so if an engine wasn't
 * queried, the report says so instead of implying it was.
 */
export function scopeDisclosure(usedProviders = []) {
    const kinds = new Set(usedProviders.map((p) => p.kind).filter(Boolean));
    const cov = coverage();
    const live = cov.filter(c => usedProviders.some(p => c.match.test(p.label)));
    const off = cov.filter(c => !live.includes(c));
    const body = [];

  body.push(`Queried in this cycle: **${live.length ? live.map((c) => c.name).join(", ") : "none — see the limitations in §20"}**.` +
                (off.length ? ` Not queried: **${off.map((c) => c.name).join(", ")}**, and no claim is made about them.` : ""));

  if (kinds.has("api"))
        body.push("Where an engine was reached **through its API with web search enabled**, that is stated rather than buried. Those APIs draw on the same retrieval substrate and expose the same citation behaviour, which is what this report reasons about — but they carry no session history, no personalisation, and none of the interface layer those products test on real users. Treat such results as evidence about the retrieval layer, not as a screenshot of what one specific person would see. **Google Gemini with Search grounding is not the same surface as the AI Overviews block**, and the two are reported separately for that reason.");

  if (kinds.has("serp"))
        body.push("**Google AI Overviews** results were captured from the live results page, with the overview's own cited references. Google does not generate an overview for every query; where none appeared, that absence is recorded as a result rather than treated as a failure.");

  if (kinds.has("capture"))
        body.push("**Bing Copilot** has no public API — Microsoft publishes none, and Azure's Bing-grounding tool deliberately withholds its output from developers. These results come from third-party capture, which is a weaker form of evidence than the rest of this report, and should be weighted accordingly.");

  body.push("Every attempt records the exact prompt and timestamp. Completed answers include the reported model or preset, response and available citations — including the runs where the business was absent, and the runs that failed outright. Temporary provider failures can be retried once, and no prompt was added or dropped once results were seen.");
    body.push("Method discovery-2. Only standard unbranded discovery questions count toward share. Direct comparisons, custom questions, missing overviews and failed responses are excluded.");
    body.push("The full methodology, including what a single automated cycle cannot do, is published openly at answerfoundry.ai/ai-disclaimer/#methodology — not buried in a report you have already paid for.");

  return { title: "Scope disclosure — read before interpreting any result", body };
}
