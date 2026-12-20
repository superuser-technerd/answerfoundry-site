/**
 * Background function: runs the automated free Answer Snapshot.
 *
 * Invoked fire-and-forget by submission-created. Background functions get ~15
 * minutes, so this does not need the staged self-invoke dance that run-audit
 * uses — engine calls with web search routinely exceed the 10s synchronous
 * limit, which is exactly what that limit would otherwise break.
 *
 * Deliberately lean: LEAN_SCORED unbranded prompts plus one branded control,
 * across whichever providers are configured. The paid audit runs the full
 * prompt set against a full crawl; this one answers only what the free page
 * promises — do you appear, who appears instead, is the description accurate.
 *
 * The finished snapshot is emailed straight to the prospect the moment it's
 * ready — no human approval gate. Kenny gets an FYI email after the fact
 * (or a flagged failure email if delivery to the lead didn't go through),
 * never a review-and-approve step beforehand.
 */
import { json, verify, mail, shell, esc, ref as mkRef, NOTIFY } from "./_lib/util.mjs";
import { putJson } from "./_lib/blobs.mjs";
import { buildPrompts, configuredProviders, snapshotProviders, runOne, coverageIssue, SNAPSHOT_ENGINES, isControl } from "./_lib/engines.mjs";
import { buildPayload, fitPayload, scoreFromRuns, emailSnapshotToLead, STORE } from "./_lib/snapshot.mjs";

/** Unbranded prompts to run for a free snapshot. Each one costs money. */
const LEAN_SCORED = 3;
/** How many provider×prompt calls to run at once. */
const CONCURRENCY = 3;

const chunk = (arr, n) => arr.reduce((a, _, i) => (i % n ? a : [...a, arr.slice(i, i + n)]), []);

export default async (req) => {
  let body;
  try { body = await req.json(); } catch { return json({ ok: false, error: "bad body" }, 400); }

  const { intake, key } = body || {};
  if (!intake?.email) return json({ ok: false, error: "intake.email required" }, 400);
  // Only our own functions may spend API credit.
  if (!verify(intake.email, key)) return json({ ok: false, error: "not authorised" }, 403);

  const reference = body.reference || mkRef("SNAP");
  const scan = body.scan || { findings: [], counts: { total: 0 } };
  const log = (...a) => console.log(`[snapshot ${reference}]`, ...a);

  try {
    const providers = snapshotProviders();
    if (providers.length < 2 || providers.length !== new Set(SNAPSHOT_ENGINES).size) {
      await notifyFailure({reference, intake, reason: "Snapshot provider configuration incomplete. No calls made."});
      return json({ok:false, held:true});
    }
    const all = buildPrompts({
      service: intake.service,
      city: intake.city,
      business: intake.business,
      competitors: intake.competitor ? [intake.competitor] : [],
      questions: intake.question ? [intake.question] : [],
    });
    const scored = all.filter((p) => p.scored).slice(0, LEAN_SCORED);
    const branded = all.find(isControl);
    const prompts = branded ? [...scored, branded] : scored;

    const jobs = [];
    for (const provider of providers) for (const prompt of prompts) jobs.push({ provider, prompt });
    log(`${providers.length} providers × ${prompts.length} prompts = ${jobs.length} calls`);

    const runs = [];
    for (const batch of chunk(jobs, CONCURRENCY)) {
      const settled = await Promise.allSettled(batch.map(({ provider, prompt }) =>
        runOne({ provider, prompt, business: intake.business, competitors: intake.competitor ? [intake.competitor] : [] })));
      for (const s of settled) if (s.status === "fulfilled" && s.value) runs.push(s.value);
    }

    const usable = runs.filter((r) => r.ok);
    log(`${usable.length}/${runs.length} calls returned usable answers`);

    const issue = coverageIssue(runs, LEAN_SCORED, providers.map(p => p.id));
    const saved = await putJson(STORE, `${reference}/evidence`, { runs, issue });
    if (!saved.ok || (process.env.NETLIFY && saved.backend !== "blobs")) throw Error("Could not persist evidence");
    if (issue) {
      await notifyFailure({ reference, intake, reason: issue });
      return json({ ok: false, held: true, reference });
    }
    const payload = buildPayload({ intake, scan, runs, reference });
    const { payload: fitted, url, trimmed, tight } = fitPayload(payload);
    if (trimmed) log("payload trimmed to fit the link budget", tight ? "(still tight)" : "");

    const s = scoreFromRuns(runs);

    // Auto-send: the free Snapshot goes straight to the lead as soon as it's
    // ready. No human click gates this anymore.
    const sentResult = await emailSnapshotToLead({ email: intake.email, payload: fitted, url });
    if (!sentResult?.ok) log("delivery to lead FAILED", sentResult);

    await putJson(STORE, `${reference}/snapshot`, {
      reference, createdAt: new Date().toISOString(), intake, payload: fitted, url,
      runs,
      sent: !!sentResult?.ok,
      sentAt: sentResult?.ok ? new Date().toISOString() : null,
    });

    const failed = runs.filter((r) => !r.ok);
    await mail({
      to: NOTIFY,
      replyTo: intake.email,
      tag: sentResult?.ok ? "snapshot-sent" : "snapshot-send-failed",
      subject: sentResult?.ok
        ? `Snapshot sent · ${intake.business} · ${s.score ?? "—"}/100 · ${s.appears}`
        : `SNAPSHOT SEND FAILED · ${intake.business} — handle by hand`,
      html: shell({
        preheader: sentResult?.ok
          ? `Sent automatically to ${intake.email}. FYI only — nothing left to do.`
          : `The automated run finished but delivery to the lead failed — send it by hand.`,
        heading: sentResult?.ok ? `Snapshot sent — ${esc(intake.business)}` : `Snapshot ready but NOT sent — ${esc(intake.business)}`,
        body: `<p style="margin:0 0 14px">${sentResult?.ok
            ? `<strong>Already emailed to ${esc(intake.email)}.</strong> This is an FYI — no approval step, no action needed.`
            : `<strong>Delivery to ${esc(intake.email)} failed.</strong> Open the link below and send it by hand.`}</p>
          <table style="width:100%;border-collapse:collapse;background:#f7f8fb;border:1px solid #e6e9f0;border-radius:8px;margin-bottom:16px">
            ${[["Business", intake.business], ["Website", intake.website], ["Service", intake.service],
               ["City", intake.city], ["Lead email", intake.email], ["Phone", intake.phone],
               ["Call/text consent", intake.consent ? "YES — box ticked" : "NO — email only, do not call or text"],
               ["Score", s.score == null ? "not calculated" : `${s.score}/100`],
               ["Appears in", s.appears],
               ["Engine calls", `${usable.length} usable of ${runs.length}`],
               ["Pre-scan findings", `${scan.counts?.total ?? 0} (${scan.counts?.high ?? 0} High)`]]
              .filter(([, v]) => v !== undefined && v !== "")
              .map(([k, v]) => `<tr><td style="padding:6px 10px;color:#98a2b3;font-size:12.5px;white-space:nowrap;vertical-align:top">${k}</td>
                <td style="padding:6px 10px;font-size:13px;color:#101828">${esc(String(v))}</td></tr>`).join("")}
          </table>
          <p style="margin:0 0 6px"><a href="${url}" style="color:#c2410c;font-weight:700">${sentResult?.ok ? "View what they received" : "Open the snapshot"} →</a></p>
          <p style="margin:0 0 16px;font-size:12.5px;color:#98a2b3">Reference ${esc(reference)}.</p>
          ${failed.length
            ? `<p style="font-size:12.5px;color:#b42318"><strong>${failed.length} call(s) failed:</strong>
               ${esc([...new Set(failed.map((r) => `${r.platform}: ${r.error}`))].join(" · ").slice(0, 400))}</p>`
            : ""}`,
        cta: sentResult?.ok ? undefined : "Open the snapshot to send by hand",
        ctaUrl: sentResult?.ok ? undefined : url,
        footNote: sentResult?.ok
          ? `No approval step in this flow anymore — it went out automatically the moment it was ready.`
          : `Check RESEND_API_KEY / SMTP config if this keeps happening.`,
      }),
    });

    log(sentResult?.ok ? "auto-sent to lead" : "auto-send FAILED — flagged to owner");
    return json({ ok: true, reference, sent: !!sentResult?.ok });
  } catch (e) {
    console.error(`[snapshot ${reference}] failed`, e?.message || e);
    await notifyFailure({ reference, intake, reason: String(e?.message || e) });
    return json({ ok: false, error: String(e?.message || e) });
  }
};

async function notifyFailure({ reference, intake, reason }) {
  try {
    await mail({
      to: NOTIFY,
      replyTo: intake?.email,
      tag: "snapshot-failed",
      subject: `SNAPSHOT FAILED · ${intake?.business || intake?.email || reference} — handle by hand`,
      html: shell({
        heading: "Automated snapshot failed",
        body: `<p>The prospect saw no error and is still expecting their snapshot. Run this one by hand.</p>
          <p style="font-size:13px;color:#b42318"><strong>Reason:</strong> ${esc(reason)}</p>
          <table style="width:100%;border-collapse:collapse;background:#f7f8fb;border:1px solid #e6e9f0;border-radius:8px">
            ${Object.entries(intake || {}).filter(([, v]) => v).map(([k, v]) =>
              `<tr><td style="padding:6px 10px;color:#98a2b3;font-size:12.5px">${esc(k)}</td>
               <td style="padding:6px 10px;font-size:13px">${esc(String(v).slice(0, 300))}</td></tr>`).join("")}
          </table>
          <p style="font-size:12.5px;color:#98a2b3">Reference ${esc(reference)}</p>`,
      }),
    });
  } catch (e) {
    console.error("[snapshot] failure notice also failed", e?.message || e);
  }
}
