// Tells whoever moderates Loupe about a new report. Needs the secrets RESEND_API_KEY,
// REPORT_EMAIL_FROM and REPORT_EMAIL_TO; without them the report is still saved, and logged here.
// The reporter is left out on purpose: the email only needs the topic and the reason.

export interface FiledReport {
  reportId: string;
  topicId: string;
  title: string;
  reason: string;
  detail: string | null;
  people: number;
  hidden: boolean;
}

const REASONS: Record<string, string> = {
  inaccurate: "Inaccurate or misleading",
  offensive: "Offensive or hateful",
  sexual: "Sexual content",
  violent: "Violent or graphic",
  spam: "Spam",
  other: "Something else",
};

const escape = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

// Opens the SQL editor with the topic loaded. Nothing changes until one of the last lines is run.
function reviewLink(topicId: string): string {
  const ref = new URL(Deno.env.get("SUPABASE_URL")!).hostname.split(".")[0];
  const sql = `select t.title, t.description, t.image_url, t.hidden_at, r.reason, r.detail, r.status, r.created_at
from visualpedia_topics t left join visualpedia_content_reports r on r.topic_id = t.id
where t.id = '${topicId}' order by r.created_at desc;

-- To decide, run one of these on its own:
-- select visualpedia_hide_topic('${topicId}');
-- select visualpedia_restore_topic('${topicId}');
`;
  return `https://supabase.com/dashboard/project/${ref}/sql/new?content=${encodeURIComponent(sql)}`;
}

export function reportEmail(r: FiledReport): { subject: string; text: string; html: string } {
  const title = r.title.replace(/\s+/g, " ").trim().slice(0, 120);
  const link = reviewLink(r.topicId);
  const status = r.hidden ? "Hidden until you review it" : "Still visible to everyone";
  const rows = [
    ["Topic", title],
    ["Reason", REASONS[r.reason] ?? r.reason],
    ...(r.detail ? [["Comment", r.detail]] : []),
    ["Open reports", String(r.people)],
    ["Status", status],
  ];
  const next = "The link opens the topic in Supabase, with the commands to hide or restore it.";
  return {
    subject: r.hidden ? `Reported and hidden: ${title}` : `New report: ${title}`,
    text: `${rows.map(([k, v]) => `${k}: ${v}`).join("\n")}\n\nReview it: ${link}\n\n${next}\n`,
    html: `<div style="font-family:-apple-system,'Segoe UI',sans-serif;font-size:15px;line-height:1.5;color:#1a1a1a;max-width:520px">
<table style="border-collapse:collapse">${
      rows.map(([k, v]) =>
        `<tr><td style="padding:4px 20px 4px 0;color:#666;vertical-align:top;white-space:nowrap">${k}</td><td style="padding:4px 0">${escape(v)}</td></tr>`
      ).join("")
    }</table>
<p><a href="${escape(link)}">Review this topic</a></p>
<p style="color:#666">${next}</p></div>`,
  };
}

export async function sendReportEmail(report: FiledReport): Promise<void> {
  const key = Deno.env.get("RESEND_API_KEY");
  const from = Deno.env.get("REPORT_EMAIL_FROM");
  const to = Deno.env.get("REPORT_EMAIL_TO");
  if (!key || !from || !to) {
    console.error("report email not sent: RESEND_API_KEY, REPORT_EMAIL_FROM or REPORT_EMAIL_TO is missing", {
      reportId: report.reportId,
    });
    return;
  }
  const body = JSON.stringify({ from, to: [to], ...reportEmail(report) });
  let problem = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, attempt * 1000));
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          // A retry after a lost reply must not arrive as a second email.
          "Idempotency-Key": `report-${report.reportId}`,
        },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) return;
      problem = `HTTP ${res.status} ${(await res.text()).slice(0, 300)}`;
      if (res.status < 500 && res.status !== 429) break;
    } catch (err) {
      problem = String(err);
    }
  }
  console.error("report email failed", { reportId: report.reportId, problem });
}
