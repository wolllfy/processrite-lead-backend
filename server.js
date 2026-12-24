import "dotenv/config";
import {createResidualRouter,ensureResidualSchema} from "./residual-market.js";
import crypto from "crypto";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import nodemailer from "nodemailer";
import rateLimit from "express-rate-limit";
import pg from "pg";
import { z } from "zod";
import {initializeEnquiryWorkflow,brandPerformance} from "./lib/enquiry-workflow.js";
import {brandIntakeSchema,validateBrandIntake,recordBrandIntake,attachBrandIntake,brandFilterSql} from "./lib/brand-intake.js";
import { databaseOptions } from "./lib/database.js";
import { mountManagedAccounts } from "./lib/account-adapter.js";
import { mountPublicAgentApplications, mountAgentAdministration } from "./lib/agent-applications.js";
import { mountSalesReferrals } from "./lib/sales-referrals.js";
import { mountSalesDialer } from "./lib/sales-dialer.js";
import { mountProcessRiteReports } from "./lib/daily-report.js";
import { mountVapiCalls, callSchema, attachCallStatus } from "./lib/vapi-calls.js";
import twilio from 'twilio';
import {mountTwilioSms,smsSchema,attachSms} from './lib/twilio-sms.js';
import {recordWebsiteConsent} from './lib/sms-consent.js';
import {mountSmsSend,smsSendSchema} from './lib/sms-send.js';
import {mountSmsInbox,deliverSmsAlert} from './lib/sms-inbox.js';
import {mountCampaigns,recordReviewRequest} from './lib/campaigns.js';

const {
  DATABASE_URL,
  EMAIL_FROM,
  EMAIL_TO,
  SMTP_HOST,
  SMTP_PORT,
  SMTP_USER,
  SMTP_PASS,
  ALLOWED_ORIGINS,
  IP_HASH_SECRET,
  AUTH_SECRET,
  AUTH_SESSION_TTL_SECONDS = "28800"
} = process.env;

const requiredEnvironmentVariables = [
  "DATABASE_URL",
  "EMAIL_FROM",
  "EMAIL_TO",
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_USER",
  "SMTP_PASS",
  "ALLOWED_ORIGINS",
  "IP_HASH_SECRET",
  "AUTH_SECRET"
];

const app = express();
app.set("trust proxy", 1);

const pool = DATABASE_URL
  ? new pg.Pool(databaseOptions())
  : null;

const allowedOrigins = Array.from(new Set(
  (ALLOWED_ORIGINS || "").split(",").map((origin) => origin.trim()).filter(Boolean)
));

function rateLimitHandler(req, res, _next, options) {
  console.warn("rate_limit_exceeded", {
    method: req.method,
    path: req.path,
    ipHash: hashIp(req.ip || "unknown").slice(0, 16)
  });
  return res.status(options.statusCode).json({
    ok: false,
    message: "Too many requests. Please try again later.",
    code: "RATE_LIMITED"
  });
}

app.use(helmet());
app.use('/api/vapi/events',express.json({limit:'1mb'}));
app.use(express.json({ limit: "64kb" }));
app.use(express.urlencoded({ extended: false, limit: "64kb" }));
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error("Origin not allowed"));
  }
}));

const leadSubmitLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: true,
  legacyHeaders: false,
  handler: rateLimitHandler
});

const crmReadLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 240,
  standardHeaders: true,
  legacyHeaders: false,
  handler: rateLimitHandler
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  handler: rateLimitHandler
});

const residualIntegration={ready:false};
app.use('/api/integrations/residual-market',createResidualRouter({pool,getKey:()=>process.env.RESIDUAL_MARKET_INGEST_KEY||'',isReady:()=>residualIntegration.ready,
 notify:async(lead,id)=>{await getMailer().sendMail({from:EMAIL_FROM,to:EMAIL_TO,replyTo:lead.email,subject:'Residual Market inquiry #'+id,text:leadEmailText(lead,new Date().toISOString())});return true;}
}));

mountVapiCalls(app,{pool,env:process.env,send:message=>getMailer().sendMail(message)});
mountTwilioSms(app,{pool,env:process.env,lookupMessage:sid=>twilio(process.env.TWILIO_ACCOUNT_SID,process.env.TWILIO_AUTH_TOKEN).messages(sid).fetch()});
mountPublicAgentApplications(app,{pool,env:process.env});
mountManagedAccounts(app,{pool,env:process.env,authLimiter});
mountAgentAdministration(app,{pool,env:process.env,limiter:crmReadLimiter});
mountSalesReferrals(app,{pool,env:process.env,limiter:crmReadLimiter});
mountSalesDialer(app,{pool,env:process.env,limiter:crmReadLimiter});
mountSmsSend(app,{pool,env:process.env,limiter:rateLimit({windowMs:60000,limit:8,handler:rateLimitHandler}),createMessage:message=>twilio(process.env.TWILIO_ACCOUNT_SID,process.env.TWILIO_AUTH_TOKEN,{timeout:15000}).messages.create(message)});
mountSmsInbox(app,{pool,limiter:crmReadLimiter});
mountCampaigns(app,{pool,limiter:crmReadLimiter});
mountProcessRiteReports(app,{pool,env:process.env,limiter:authLimiter});

const loginSchema = z.object({
  username: z.string().trim().min(1).max(120),
  password: z.string().min(1).max(240)
});

const statusOptions = new Set(["New", "Contacted", "Qualified", "Follow Up", "Proposal Sent", "Won", "Lost"]);
const priorityOptions = new Set(["Low", "Medium", "High", "Urgent"]);

const optionalString = (max = 5000) => z.preprocess(
  (value) => value === null || value === undefined ? "" : String(value),
  z.string().trim().max(max).optional().default("")
);

const leadSchema = z.object({
  brand: optionalString(60),
  enquiry_type: optionalString(80),
  intake_details: z.record(z.string().max(500)).optional(),
  name: optionalString(120),
  business_name: optionalString(160),
  phone: z.preprocess(
    (value) => value === null || value === undefined ? "" : String(value),
    z.string().trim().min(7).max(40)
  ),
  email: z.preprocess(
    (value) => value === null || value === undefined || value === "" ? "no-email@processrite.local" : String(value),
    z.string().trim().email().max(160)
  ),
  business_type: optionalString(120),
  monthly_processing_volume: optionalString(120),
  monthly_volume: optionalString(120),
  average_ticket: optionalString(120),
  current_processor: optionalString(160),
  interested_products: optionalString(1000),
  pain_points: optionalString(2000),
  call_type: optionalString(160),
  lead_source: optionalString(160),
  source_url: optionalString(500),
  message: optionalString(3000),
  summary: optionalString(3000),
  ai_summary: optionalString(3000),
  ai_score: optionalString(80),
  transcript: optionalString(12000),
  recording_url: optionalString(1000),
  call_duration: optionalString(80),
  call_date: optionalString(120),
  status: optionalString(80),
  priority: optionalString(80),
  page_source: optionalString(500),
  review_day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).or(z.literal('')).optional(),
  review_window: z.enum(['','Morning','Afternoon','Please contact me to arrange']).optional(),
  review_contact: z.enum(['','Phone','Email']).optional(),
  timestamp: optionalString(80),
  sms_consent: z.preprocess((value) => value === true || value === "true" || value === "1" || value === "on", z.boolean().optional().default(false)),
  sms_consent_method: optionalString(120),
  sms_marketing_consent: z.preprocess(value => value === true || value === 'true' || value === '1' || value === 'on', z.boolean().optional().default(false)),
  sms_disclosure_version: z.enum(['support_v1','support_v2']).optional().default('support_v1'),
  sms_marketing_disclosure_version: z.enum(['promotions_v1','promotions_v2']).optional().default('promotions_v1'),
  sms_consent_timestamp: optionalString(120),
  company: optionalString(1)
});

const leadUpdateSchema = z.object({
  status: z.string().trim().max(80).optional(),
  priority: z.string().trim().max(80).optional(),
  notes: z.string().trim().max(5000).optional(),
  next_action: z.string().trim().max(500).optional(),
  assigned_to: z.string().trim().max(160).optional(),
  follow_up_date: z.string().trim().max(80).refine(v=>!v||!Number.isNaN(Date.parse(v)),"Use a valid follow-up date").optional(),
  last_contacted_at: z.string().trim().max(80).optional(),
  lead_score: z.string().trim().max(80).optional(),
  archived: z.boolean().optional()
});

function requireEnv() {
  return requiredEnvironmentVariables.filter((key) => !process.env[key]);
}

function requireDatabase(res) {
  if (!pool) {
    res.status(500).json({ ok: false, message: "Database is not configured." });
    return false;
  }
  return true;
}

function requireCrmAccess(req,res) {
 if(req.user) return true;
 res.status(401).json({ok:false,message:'Unauthorized.'});return false;
}

function hashIp(rawIp = "") {
  return crypto.createHmac("sha256", IP_HASH_SECRET).update(rawIp).digest("hex");
}

function leadEmailText(lead, createdAt) {
  return [
    "New Process Rite lead submission",
    "",
    `Submitted: ${createdAt}`,
    `Page source: ${lead.page_source}`,
    "",
    `Name: ${lead.name}`,
    `Business name: ${lead.business_name || "Not provided"}`,
    `Phone: ${lead.phone}`,
    `Email: ${lead.email}`,
    `Business type: ${lead.business_type}`,
    `Monthly processing volume: ${lead.monthly_processing_volume}`,
    `Current processor: ${lead.current_processor || "Not provided"}`,
    `Lead source: ${lead.lead_source || "Website form"}`,
    `SMS consent: ${lead.sms_consent ? "Yes" : "No"}`,
    `SMS consent method: ${lead.sms_consent_method || "Not provided"}`,
    `Promotional SMS consent: ${lead.sms_marketing_consent ? 'Yes — separate promotional checkbox' : 'No'}`,
    "",
    "Message:",
    lead.message || "Not provided"
  ].join("\n");
}

function safeError(error) {
  const message = String(error?.message || "Unknown error")
    .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "[database-url-redacted]")
    .replace(/(password|passwd|pwd)=([^\s&]+)/gi, "$1=[redacted]")
    .replace(/(authorization|token|secret|api[_-]?key)[=: ]+[^\s,;]+/gi, "$1=[redacted]")
    .slice(0, 500);
  return { code: error?.code || error?.name || "UNKNOWN", message };
}

function getMailer() {
  return nodemailer.createTransport({
    host: SMTP_HOST,
    port: Number(SMTP_PORT),
    secure: Number(SMTP_PORT) === 465,
    family: 4,
    auth: { user: SMTP_USER, pass: SMTP_PASS },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 20000
  });
}

function normalizeLead(row) {
  return {
    brand: row.brand, brand_label: row.brand_label, intake_group: row.intake_group, enquiry_type: row.enquiry_type, enquiry_label: row.enquiry_label, intake_details: row.intake_details || {}, intake_fields: row.intake_fields || [], form_version: row.form_version,
    id: row.id,
    created_at: row.created_at,
    updated_at: row.updated_at || row.created_at,
    name: row.name || "",
    business_name: row.business_name || "",
    phone: row.phone || "",
    email: row.email || "",
    business_type: row.business_type || "",
    monthly_processing_volume: row.monthly_processing_volume || "",
    monthly_volume: row.monthly_volume || row.monthly_processing_volume || "",
    average_ticket: row.average_ticket || "",
    current_processor: row.current_processor || "",
    interested_products: row.interested_products || "",
    pain_points: row.pain_points || "",
    call_type: row.call_type || "",
    lead_source: row.lead_source || "",
    source_url: row.source_url || row.page_source || "",
    message: row.message || "",
    page_source: row.page_source || "",
    email_alert_sent: Boolean(row.email_alert_sent),
    voice_notification: row.voice_notification || null,
    status: row.status || "New",
    priority: row.priority || "Medium",
    summary: row.summary || "",
    notes: row.notes || "",
    ai_summary: row.ai_summary || "",
    ai_score: row.ai_score || row.lead_score || "",
    transcript: row.transcript || "",
    recording_url: row.recording_url || "",
    call_duration: row.call_duration || "",
    call_date: row.call_date || "",
    sms_consent: Boolean(row.sms_preferences?.support.granted ?? row.sms_consent),
    sms_consent_method: row.sms_preferences?.support.method || row.sms_consent_method || "",
    sms_consent_timestamp: row.sms_preferences?.support.timestamp || row.sms_consent_timestamp || "",
    sms_preferences: row.sms_preferences || null,
    sms_messages: row.sms_messages || [],
    sms_send_attempts: row.sms_send_attempts || [],
    utm_campaign: row.utm_campaign || '',utm_source: row.utm_source || '',utm_medium: row.utm_medium || '',review_request:row.review_request||null,
    next_action: row.next_action || "",
    assigned_to: row.assigned_to || "",
    follow_up_date: row.follow_up_date || "",
    last_contacted_at: row.last_contacted_at || "",
    lead_score: row.lead_score || "",
    archived: Boolean(row.archived)
  };
}

function normalizeInboundLead(input) {
  const pageSource = input.page_source || input.source_url || "https://processrite.com/";
  const leadSource = input.lead_source || (String(pageSource).includes("vapi") ? "Vapi" : "Website Form");
  const isVapi = /vapi/i.test(`${leadSource} ${input.call_type} ${pageSource}`);
  const name = input.name || (isVapi ? "Unknown Caller" : "");
  const monthlyVolume = input.monthly_processing_volume || input.monthly_volume || "";
  const messageParts = [
    input.message,
    input.review_day ? `Requested review day: ${input.review_day}` : '',
    input.review_window ? `Requested review window (Eastern): ${input.review_window}` : '',
    input.review_contact ? `Arrange review by: ${input.review_contact}. Appointment requires confirmation.` : '',
    input.summary ? `Summary: ${input.summary}` : "",
    input.pain_points ? `Pain points: ${input.pain_points}` : "",
    input.interested_products ? `Interested products: ${input.interested_products}` : ""
  ].filter(Boolean);

  return {
    ...input,
    name,
    business_type: input.business_type || "Not provided",
    monthly_processing_volume: monthlyVolume || "Not provided",
    monthly_volume: monthlyVolume || "Not provided",
    page_source: pageSource,
    source_url: input.source_url || pageSource,
    lead_source: leadSource,
    message: messageParts.join("\n\n") || "",
    status: statusOptions.has(input.status) ? input.status : "New",
    priority: priorityOptions.has(input.priority) ? input.priority : "Medium",
    sms_consent: Boolean(input.sms_consent),
    sms_consent_method: input.sms_consent_method || (input.sms_consent ? "website_form" : ""),
    sms_consent_timestamp: input.sms_consent ? (input.sms_consent_timestamp || input.timestamp || new Date().toISOString()) : ""
  };
}

async function ensureSchema() {
 await pool.query('SELECT id FROM lead_submissions LIMIT 0');
 const ready=await pool.query("SELECT count(*)::int n FROM crm_users WHERE role='admin' AND status='active' AND password_hash IS NOT NULL");
 if(!ready.rows[0].n)throw Error('An active administrator must be bootstrapped before deployment');
 await pool.query("ALTER TABLE lead_submissions ADD COLUMN IF NOT EXISTS next_action text NOT NULL DEFAULT ''; ALTER TABLE lead_submissions ADD COLUMN IF NOT EXISTS follow_up_at timestamptz");
 await pool.query(brandIntakeSchema);
 await pool.query(callSchema);
 await pool.query(smsSchema);
 await pool.query(smsSendSchema);
 if(process.env.AGENT_APPLICATIONS_ENABLED==='true') await pool.query('SELECT id FROM sales_agent_applications LIMIT 0');
 if(process.env.SALES_REFERRALS_ENABLED==='true') await pool.query('SELECT id FROM sales_referrals LIMIT 0');
 if(process.env.SALES_CALLBACK_REVIEW_ENABLED==='true') await pool.query('SELECT id FROM sales_callback_queue LIMIT 0');
}

app.get("/health", async (_req, res) => {
  const missing = requireEnv();
  if (missing.length) return res.status(503).json({ app: "error", database: "not_checked", version: process.env.RENDER_GIT_COMMIT || "unknown" });
  if (!pool) return res.status(503).json({ ok: false, database: "not_configured" });

  try {
    await pool.query("select 1");
    return res.status(200).json({ app: "ok", database: "ok", version: process.env.RENDER_GIT_COMMIT || "unknown" });
  } catch (error) {
    console.error("health_database_error", safeError(error));
    return res.status(503).json({ app: "ok", database: "error", version: process.env.RENDER_GIT_COMMIT || "unknown" });
  }
});

app.get("/api/leads", crmReadLimiter, async (req, res) => {
  if (!requireCrmAccess(req, res)) return;
  if (!requireDatabase(res)) return;

  const limitRaw = Number(req.query.limit || 500);
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 1000) : 500;
  const search = String(req.query.search || "").trim();
  const status = String(req.query.status || "").trim();
  const includeArchived = String(req.query.include_archived || "false") === "true";

  const params = [];
  const where = [];
  try { where.push(brandFilterSql(req.query,params)); } catch { return res.status(400).json({ok:false,message:"Choose a valid CRM view."}); }

  if (!includeArchived) where.push("coalesce(archived, false) = false");

  if (status && status !== "All") {
    params.push(status);
    where.push(`coalesce(status, 'New') = $${params.length}`);
  }

  if (search) {
    params.push(`%${search.toLowerCase()}%`);
    where.push(`(
      lower(coalesce(name, '')) like $${params.length}
      or lower(coalesce(business_name, '')) like $${params.length}
      or lower(coalesce(phone, '')) like $${params.length}
      or lower(coalesce(email, '')) like $${params.length}
      or lower(coalesce(business_type, '')) like $${params.length}
      or lower(coalesce(current_processor, '')) like $${params.length}
      or lower(coalesce(lead_source, '')) like $${params.length}
      or lower(coalesce(source_url, '')) like $${params.length}
      or lower(coalesce(page_source, '')) like $${params.length}
    )`);
  }

  params.push(limit);

  try {
    const result = await pool.query(
      `
      select
        id,
        created_at,
        updated_at,
        name,
        business_name,
        phone,
        email,
        business_type,
        monthly_processing_volume,
        monthly_volume,
        average_ticket,
        current_processor,
        interested_products,
        pain_points,
        call_type,
        lead_source,
        source_url,
        message,
        page_source,
        email_alert_sent,
        coalesce(status, 'New') as status,
        coalesce(priority, 'Medium') as priority,
        coalesce(summary, '') as summary,
        coalesce(notes, '') as notes,
        coalesce(ai_summary, '') as ai_summary,
        coalesce(ai_score, '') as ai_score,
        coalesce(transcript, '') as transcript,
        coalesce(recording_url, '') as recording_url,
        coalesce(call_duration, '') as call_duration,
        coalesce(call_date, '') as call_date,
        coalesce(sms_consent, false) as sms_consent,
        coalesce(sms_consent_method, '') as sms_consent_method,
        coalesce(sms_consent_timestamp, '') as sms_consent_timestamp,
        coalesce(next_action, '') as next_action,
        coalesce(assigned_to, '') as assigned_to,
        coalesce(follow_up_date, '') as follow_up_date,
        coalesce(last_contacted_at, '') as last_contacted_at,
        coalesce(lead_score, '') as lead_score,
        coalesce(archived, false) as archived
      from lead_submissions
      ${where.length ? `where ${where.join(" and ")}` : ""}
      order by created_at desc
      limit $${params.length}
      `,
      params
    );

    return res.status(200).json({
      ok: true,
      count: result.rows.length,
      leads: (await attachCallStatus(pool,await attachSms(pool,await attachBrandIntake(pool,result.rows)))).map(normalizeLead)
    });
  } catch (error) {
    console.error("lead_list_error", { code: error.code || error.name, message: error.message });
    return res.status(500).json({ ok: false, message: "Unable to load leads.", code: error.code || error.name || "UNKNOWN" });
  }
});

async function handleDashboardStats(req, res) {
  if (!requireCrmAccess(req, res)) return;
  if (!requireDatabase(res)) return;

  try {
    const params=[];
    let viewCondition; try { viewCondition=brandFilterSql(req.query,params); } catch { return res.status(400).json({ok:false,message:"Choose a valid CRM view."}); }
    const result = await pool.query(`
      select
        count(*)::int as total,
        count(*) filter (where created_at >= date_trunc('day', now()))::int as today,
        count(*) filter (where created_at >= date_trunc('month', now()))::int as this_month,
        count(*) filter (where coalesce(status, 'New') = 'New')::int as new_leads,
        count(*) filter (where coalesce(status, '') = 'Contacted')::int as contacted,
        count(*) filter (where coalesce(status, '') = 'Qualified')::int as qualified,
        count(*) filter (where coalesce(status, '') = 'Follow Up')::int as follow_up,
        count(*) filter (where coalesce(status, '') = 'Proposal Sent')::int as proposal_sent,
        count(*) filter (where coalesce(status, '') = 'Won')::int as won,
        count(*) filter (where coalesce(status, '') = 'Lost')::int as lost,
        count(*) filter (where coalesce(priority, '') = 'Urgent')::int as urgent,
        count(*) filter (where coalesce(sms_consent, false) = true)::int as sms_opted_in
      from lead_submissions
      where coalesce(archived, false) = false AND ${viewCondition}
    `,params);

    return res.status(200).json({ ok: true, stats: {...result.rows[0],workflow_available:true} });
  } catch (error) {
    console.error("lead_stats_error", { code: error.code || error.name, message: error.message });
    return res.status(500).json({ ok: false, message: "Unable to load lead stats.", code: error.code || error.name || "UNKNOWN" });
  }
}

app.get("/api/leads/stats", crmReadLimiter, handleDashboardStats);
app.get("/api/dashboard/stats", crmReadLimiter, handleDashboardStats);

app.get("/api/leads/performance",crmReadLimiter,async(req,res)=>{if(!requireCrmAccess(req,res)||!requireDatabase(res))return;try{res.json({ok:true,brands:await brandPerformance(pool)});}catch{res.status(500).json({ok:false,message:"Enquiry performance is unavailable."});}});

app.get("/api/leads/:id", crmReadLimiter, async (req, res) => {
  if (!requireCrmAccess(req, res)) return;
  if (!requireDatabase(res)) return;

  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ ok: false, message: "Invalid lead id." });

  try {
    const result = await pool.query(
      `
      select
        id,
        created_at,
        updated_at,
        name,
        business_name,
        phone,
        email,
        business_type,
        monthly_processing_volume,
        monthly_volume,
        average_ticket,
        current_processor,
        interested_products,
        pain_points,
        call_type,
        lead_source,
        source_url,
        message,
        page_source,
        email_alert_sent,
        coalesce(status, 'New') as status,
        coalesce(priority, 'Medium') as priority,
        coalesce(summary, '') as summary,
        coalesce(notes, '') as notes,
        coalesce(ai_summary, '') as ai_summary,
        coalesce(ai_score, '') as ai_score,
        coalesce(transcript, '') as transcript,
        coalesce(recording_url, '') as recording_url,
        coalesce(call_duration, '') as call_duration,
        coalesce(call_date, '') as call_date,
        coalesce(sms_consent, false) as sms_consent,
        coalesce(sms_consent_method, '') as sms_consent_method,
        coalesce(sms_consent_timestamp, '') as sms_consent_timestamp,
        coalesce(next_action, '') as next_action,
        coalesce(assigned_to, '') as assigned_to,
        coalesce(follow_up_date, '') as follow_up_date,
        coalesce(last_contacted_at, '') as last_contacted_at,
        coalesce(lead_score, '') as lead_score,
        coalesce(archived, false) as archived
      from lead_submissions
      where id = $1
      `,
      [id]
    );

    if (!result.rows[0]) return res.status(404).json({ ok: false, message: "Lead not found." });
    return res.status(200).json({ ok: true, lead: normalizeLead((await attachCallStatus(pool,await attachSms(pool,await attachBrandIntake(pool,result.rows))))[0]) });
  } catch (error) {
    console.error("lead_detail_error", { code: error.code || error.name, message: error.message });
    return res.status(500).json({ ok: false, message: "Unable to load lead.", code: error.code || error.name || "UNKNOWN" });
  }
});

app.patch("/api/leads/:id", crmReadLimiter, async (req, res) => {
  if (!requireCrmAccess(req, res)) return;
  if (!requireDatabase(res)) return;

  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ ok: false, message: "Invalid lead id." });

  const parsed = leadUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ ok: false, message: "Invalid update fields." });

  const fields = [];
  const values = [];

  for (const [key, rawValue] of Object.entries(parsed.data)) {
    let value = rawValue;
    if (key === "status" && !statusOptions.has(value)) value = "New";
    if (key === "priority" && !priorityOptions.has(value)) value = "Medium";
    values.push(value);
    fields.push(`${key} = $${values.length}`);
    if(key==="follow_up_date"){values.push(value||null);fields.push(`follow_up_at = $${values.length}::timestamptz`);}
  }

  if (!fields.length) return res.status(400).json({ ok: false, message: "No fields to update." });

  values.push(id);

  try {
    const result = await pool.query(
      `
      update lead_submissions
      set ${fields.join(", ")}, updated_at = now()
      where id = $${values.length}
      returning
        id,
        created_at,
        updated_at,
        name,
        business_name,
        phone,
        email,
        business_type,
        monthly_processing_volume,
        monthly_volume,
        average_ticket,
        current_processor,
        interested_products,
        pain_points,
        call_type,
        lead_source,
        source_url,
        message,
        page_source,
        email_alert_sent,
        coalesce(status, 'New') as status,
        coalesce(priority, 'Medium') as priority,
        coalesce(summary, '') as summary,
        coalesce(notes, '') as notes,
        coalesce(ai_summary, '') as ai_summary,
        coalesce(ai_score, '') as ai_score,
        coalesce(transcript, '') as transcript,
        coalesce(recording_url, '') as recording_url,
        coalesce(call_duration, '') as call_duration,
        coalesce(call_date, '') as call_date,
        coalesce(sms_consent, false) as sms_consent,
        coalesce(sms_consent_method, '') as sms_consent_method,
        coalesce(sms_consent_timestamp, '') as sms_consent_timestamp,
        coalesce(next_action, '') as next_action,
        coalesce(assigned_to, '') as assigned_to,
        coalesce(follow_up_date, '') as follow_up_date,
        coalesce(last_contacted_at, '') as last_contacted_at,
        coalesce(lead_score, '') as lead_score,
        coalesce(archived, false) as archived
      `,
      values
    );

    if (!result.rows[0]) return res.status(404).json({ ok: false, message: "Lead not found." });
    return res.status(200).json({ ok: true, lead: normalizeLead((await attachCallStatus(pool,await attachSms(pool,await attachBrandIntake(pool,result.rows))))[0]) });
  } catch (error) {
    console.error("lead_update_error", { code: error.code || error.name, message: error.message });
    return res.status(500).json({ ok: false, message: "Unable to update lead.", code: error.code || error.name || "UNKNOWN" });
  }
});

app.delete("/api/leads/:id", crmReadLimiter, async (req, res) => {
  if (!requireCrmAccess(req, res)) return;
  if (!requireDatabase(res)) return;

  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ ok: false, message: "Invalid lead id." });

  try {
    const result = await pool.query(
      "update lead_submissions set archived = true, updated_at = now() where id = $1 returning id",
      [id]
    );

    if (!result.rows[0]) return res.status(404).json({ ok: false, message: "Lead not found." });
    return res.status(200).json({ ok: true, success: true, id: result.rows[0].id });
  } catch (error) {
    console.error("lead_delete_error", { code: error.code || error.name, message: error.message });
    return res.status(500).json({ ok: false, message: "Unable to archive lead.", code: error.code || error.name || "UNKNOWN" });
  }
});

app.post("/api/leads", leadSubmitLimiter, async (req, res) => {
  const missing = requireEnv();
  if (missing.length) return res.status(500).json({ ok: false, message: "Lead service is not fully configured." });
  if (!requireDatabase(res)) return;

  console.info("lead_request_received", { pageSource: req.body?.page_source || "", hasEmail: Boolean(req.body?.email) });

  const parsed = leadSchema.safeParse(req.body);
  if (!parsed.success) {
    console.warn("lead_validation_failed", { issues: parsed.error.issues.map((issue) => issue.path.join(".")) });
    return res.status(400).json({ ok: false, message: "Please check the form fields and try again." });
  }

  let intake;
  try { intake=validateBrandIntake(parsed.data); } catch(error) { return res.status(400).json({ok:false,message:error.message}); }
  const lead = normalizeInboundLead(parsed.data);
  if (lead.company) return res.status(200).json({ ok: true });
  if (/vapi/i.test(lead.lead_source)) return res.status(410).json({ok:false,message:'Voice intake uses the authenticated call endpoint.'});

  const createdAt = new Date().toISOString();
  if(lead.sms_marketing_consent && !/^1?\d{10}$/.test(lead.phone.replace(/\D/g,''))) return res.status(400).json({ok:false,message:'Enter a US mobile number to opt in to promotional texts.'});
  const clientIp = req.headers["x-forwarded-for"]?.toString().split(",")[0]?.trim() || req.ip || "";
  const ipHash = hashIp(clientIp);
  const userAgent = (req.get("user-agent") || "").slice(0, 500);
  let submissionId = null;
  let emailSent = false;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const stored = await client.query(
      `insert into lead_submissions
       (name, business_name, phone, email, business_type, monthly_processing_volume, monthly_volume, average_ticket, current_processor, interested_products, pain_points, call_type, lead_source, source_url, message, summary, ai_summary, ai_score, transcript, recording_url, call_duration, call_date, page_source, user_agent, ip_hash, status, priority, sms_consent, sms_consent_method, sms_consent_timestamp)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30)
       returning id`,
      [
        lead.name,
        lead.business_name,
        lead.phone,
        lead.email,
        lead.business_type,
        lead.monthly_processing_volume,
        lead.monthly_volume,
        lead.average_ticket,
        lead.current_processor,
        lead.interested_products,
        lead.pain_points,
        lead.call_type,
        lead.lead_source,
        lead.source_url,
        lead.message,
        lead.summary,
        lead.ai_summary,
        lead.ai_score,
        lead.transcript,
        lead.recording_url,
        lead.call_duration,
        lead.call_date,
        lead.page_source,
        userAgent,
        ipHash,
        lead.status,
        lead.priority,
        lead.sms_consent,
        lead.sms_consent_method,
        lead.sms_consent_timestamp
      ]
    );
    submissionId = stored.rows[0].id;
    await recordBrandIntake(client,submissionId,intake);
    await initializeEnquiryWorkflow(client,submissionId,intake);
    await recordWebsiteConsent(client,submissionId,lead);
    await recordReviewRequest(client,submissionId,parsed.data);
    await client.query('COMMIT');

    console.info("lead_submission_stored", { id: submissionId, pageSource: lead.page_source });

    try {
      await getMailer().sendMail({
        from: EMAIL_FROM,
        to: EMAIL_TO,
        replyTo: lead.email,
        subject: `New ${intake ? intake.brand : "Process Rite"} enquiry: ${lead.name}${lead.business_name ? ` at ${lead.business_name}` : ""}`,
        text: leadEmailText(lead, createdAt)
      });
      emailSent = true;
      await client.query("update lead_submissions set email_alert_sent = true where id = $1", [submissionId]);
    } catch (error) {
      console.error("lead_notification_error", { id: submissionId, ...safeError(error) });
    }

    console.info("lead_submission", { id: submissionId, emailSent, pageSource: lead.page_source });
    return res.status(201).json({ ok: true, success: true, message: "Thanks. Your message was sent.", id: submissionId, leadId: String(submissionId) });
  } catch (error) {
    await client.query('ROLLBACK').catch(()=>{});
    console.error("lead_submission_error", {
      id: submissionId,
      emailSent,
      ...safeError(error)
    });
    return res.status(500).json({
      ok: false,
      message: "Something went wrong. Please call or email Process Rite directly.",
      code: error.code || error.name || "UNKNOWN"
    });
  } finally {
    client.release();
  }
});

app.use((error, _req, res, _next) => {
  const isCorsRejection = error?.message === "Origin not allowed";
  const isMalformedJson = error instanceof SyntaxError && error?.status === 400 && "body" in error;
  const status = isCorsRejection ? 403 : isMalformedJson ? 400 : 500;
  const code = isCorsRejection ? "CORS_REJECTED" : isMalformedJson ? "INVALID_JSON" : "REQUEST_ERROR";

  console.error("request_error", { status, code, ...safeError(error) });
  return res.status(status).json({
    ok: false,
    message: isCorsRejection
      ? "Origin is not allowed."
      : isMalformedJson
        ? "Request body must contain valid JSON."
        : "Request could not be completed.",
    code
  });
});

const port = process.env.PORT || 3000;
const missingEnvironmentVariables = requireEnv();
if (missingEnvironmentVariables.length) {
  console.error("startup_configuration_error", { missingVariables: missingEnvironmentVariables });
  process.exit(1);
}

console.info("startup_begin", {
  version: process.env.RENDER_GIT_COMMIT || "unknown",
  trustProxyHops: app.get("trust proxy")
});
ensureSchema()
  .then(async () => {
    if(process.env.RESIDUAL_MARKET_INGEST_KEY){try{await ensureResidualSchema(pool);residualIntegration.ready=true;}catch(error){console.error("residual_market_schema_unavailable",{code:error.code||"migration_failed"});}}
    console.info("database_schema_ready");
    const smsTimer=setInterval(()=>deliverSmsAlert({pool,env:process.env,send:message=>getMailer().sendMail(message)}).catch(()=>console.error('sms_reply_worker_failed')),10000);smsTimer.unref();
    app.listen(port, () => console.info("startup_ready", { port, version: process.env.RENDER_GIT_COMMIT || "unknown" }));
  })
  .catch((error) => {
    console.error("schema_init_error", safeError(error));
    process.exit(1);
  });
