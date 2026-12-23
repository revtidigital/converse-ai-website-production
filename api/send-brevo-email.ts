import type { VercelRequest, VercelResponse } from "@vercel/node";
import crypto from "node:crypto";

// Inlined security helpers (Vercel excludes api/_*.ts and crashes on extensionless ESM imports)
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_FILL_TIME_MS = 3000;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const MAX_REQUESTS_PER_IP = 5;
const MAX_REQUESTS_PER_EMAIL = 2;

const ipBuckets = new Map<string, { count: number; resetAt: number }>();
const emailBuckets = new Map<string, { count: number; resetAt: number }>();

function consumeBucket(map: Map<string, { count: number; resetAt: number }>, key: string, max: number, now: number): boolean {
  if (map.size >= 500) {
    for (const [k, entry] of map.entries()) {
      if (entry.resetAt <= now) map.delete(k);
    }
  }
  const existing = map.get(key);
  if (!existing || existing.resetAt <= now) {
    map.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return true;
  }
  if (existing.count >= max) return false;
  existing.count += 1;
  return true;
}

function getClientIp(req: VercelRequest): string {
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) return xff.split(",")[0].trim();
  if (Array.isArray(xff) && xff.length > 0) return xff[0].trim();
  const realIp = req.headers["x-real-ip"];
  if (typeof realIp === "string" && realIp.trim()) return realIp.trim();
  return req.socket?.remoteAddress || "unknown";
}

function checkRateLimit(ip: string, email: string): { allowed: boolean; reason?: string } {
  const now = Date.now();
  if (!consumeBucket(ipBuckets, ip || "unknown", MAX_REQUESTS_PER_IP, now)) {
    return { allowed: false, reason: "Too many submissions from this IP. Please try again later." };
  }
  const normEmail = (email || "").trim().toLowerCase();
  if (normEmail && !consumeBucket(emailBuckets, normEmail, MAX_REQUESTS_PER_EMAIL, now)) {
    return { allowed: false, reason: "Too many submissions for this email address. Please try again later." };
  }
  return { allowed: true };
}

function validatePhoneServer(phone: unknown): { valid: boolean; reason?: string } {
  if (phone === undefined || phone === null) return { valid: true };
  const raw = String(phone).trim();
  if (!raw || raw.toLowerCase() === "n/a" || raw.toLowerCase() === "undefined") return { valid: true };
  if (/[a-zA-Z]/.test(raw)) return { valid: false, reason: "Phone number must not contain letters." };
  const digits = raw.replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 15) return { valid: false, reason: "Phone number must contain between 7 and 15 digits." };
  return { valid: true };
}

function validateHoneypotAndTiming(honeypot: unknown, formLoadedAt: unknown, isPartialLead: boolean): { valid: boolean; reason?: string } {
  if (typeof honeypot === "string" && honeypot.trim().length > 0) {
    return { valid: false, reason: "Bot submission rejected." };
  }
  if (!isPartialLead && formLoadedAt !== undefined && formLoadedAt !== null && formLoadedAt !== "") {
    const loadedMs = Number(formLoadedAt);
    if (!Number.isFinite(loadedMs) || loadedMs <= 0) return { valid: false, reason: "Invalid form timing metadata." };
    if (Date.now() - loadedMs < MIN_FILL_TIME_MS) return { valid: false, reason: "Form submitted too quickly. Please try again." };
  }
  return { valid: true };
}

async function verifyCaptchaServer({ turnstileToken, recaptchaToken, clientIp }: { turnstileToken?: string; recaptchaToken?: string; clientIp?: string }): Promise<{ valid: boolean; reason?: string }> {
  const turnstileSecret = process.env.TURNSTILE_SECRET_KEY || "";
  const recaptchaSecret = process.env.RECAPTCHA_SECRET_KEY || "";

  if (turnstileSecret && (turnstileToken?.trim() || !recaptchaSecret || !recaptchaToken?.trim())) {
    if (!turnstileToken || !turnstileToken.trim()) return { valid: false, reason: "Security verification (Turnstile) is required." };
    const body = new URLSearchParams({ secret: turnstileSecret, response: turnstileToken.trim() });
    if (clientIp && clientIp !== "unknown") body.set("remoteip", clientIp);
    const resp = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    const data = (await resp.json().catch(() => ({}))) as { success?: boolean };
    if (!data.success) return { valid: false, reason: "Cloudflare Turnstile verification failed." };
    return { valid: true };
  }

  if (recaptchaSecret) {
    if (!recaptchaToken || !recaptchaToken.trim()) return { valid: false, reason: "Security verification (reCAPTCHA) is required." };
    const body = new URLSearchParams({ secret: recaptchaSecret, response: recaptchaToken.trim() });
    if (clientIp && clientIp !== "unknown") body.set("remoteip", clientIp);
    const resp = await fetch("https://www.google.com/recaptcha/api/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    const data = (await resp.json().catch(() => ({}))) as { success?: boolean; score?: number };
    if (!data.success || (typeof data.score === "number" && data.score < 0.5)) {
      return { valid: false, reason: "reCAPTCHA verification failed." };
    }
    return { valid: true };
  }

  return { valid: true };
}

const BREVO_API_KEY = process.env.BREVO_API_KEY || "";
const BREVO_SENDER_EMAIL = "hello@theconverseai.com";
const BREVO_SENDER_NAME = "Converse AI";
const ADMIN_NOTIFICATION_EMAIL = process.env.ADMIN_NOTIFICATION_EMAIL || "himanshu@theconverseai.com";

interface ServiceEmailConfig {
  serviceTitle: string;
  subject: string;
  heroHeadline: string;
  heroDesc: string;
  simUser: string;
  simAgentTitle: string;
  check1: string;
  check2: string;
  check3: string;
  stat1Val: string;
  stat1Lbl: string;
  stat2Val: string;
  stat2Lbl: string;
  stat3Val: string;
  stat3Lbl: string;
  ctaCampaign: string;
}

/**
 * 1. Dedicated Demo Walkthrough & Scheduling Master HTML Email Template
 * No pre-filled slot: Provides direct CTA link to https://theconverseai.com/book-demo for user to pick their slot.
 */
function buildDemoWalkthroughTemplate(
  firstName: string,
  serviceInterest: string
): string {
  return `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light only">
<meta name="supported-color-schemes" content="light only">
<title>Your 1-on-1 Demo Walkthrough with ConverseAI</title>
<style>
  body { margin:0; padding:0; background:#F5F3FF; -webkit-text-size-adjust:100%; }
  table { border-collapse:collapse; }
  a { color:#7C3AED; }
  @media only screen and (max-width:620px) {
    .wrap { width:100% !important; }
    .pad { padding-left:18px !important; padding-right:18px !important; }
    .stack { display:block !important; width:100% !important; box-sizing:border-box !important; }
    .h1 { font-size:26px !important; line-height:32px !important; }
    .statnum { font-size:20px !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background:#F5F3FF;">

<!-- Preheader (Inbox preview text) -->
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#F5F3FF;font-size:1px;line-height:1px;">
  Thank you for reaching out! Pick a convenient 30-minute time slot on our calendar for your custom AI walkthrough.
  &zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;
</div>

<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#F5F3FF">
<tr><td align="center" style="padding:22px 10px;">

  <table role="presentation" class="wrap" width="640" cellpadding="0" cellspacing="0" border="0" style="width:640px;max-width:640px;">

    <!-- TOP BRAND BAR -->
    <tr>
      <td class="pad" style="padding:0 4px 14px 4px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr>
            <td align="left" style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:22px;font-weight:bold;color:#7C3AED;">ConverseAI</td>
            <td align="right" style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;color:#6B6890;">
              <a href="https://theconverseai.com?utm_source=brevo-automated&utm_medium=email&utm_campaign=demo-header" style="color:#6B6890;text-decoration:underline;">View website</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>

    <!-- HERO SECTION (VIOLET GRADIENT) -->
    <tr>
      <td bgcolor="#5B21B6" class="pad" style="background-color:#5B21B6;background-image:linear-gradient(135deg,#4C1D95 0%,#7C3AED 100%);padding:40px 38px 30px 38px;border-radius:12px 12px 0 0;">
        <p style="margin:0 0 12px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:22px;color:#DDD6FE;">
          Hi ${firstName || "there"},
        </p>
        <h1 class="h1" style="margin:0 0 14px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:32px;line-height:38px;font-weight:bold;color:#FFFFFF;letter-spacing:-0.5px;">
          Your 1-on-1 Live AI Demo Walkthrough
        </h1>
        <p style="margin:0 0 24px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:16px;line-height:25px;color:#EDE9FE;">
          Thank you for exploring <strong>${serviceInterest || "ConverseAI Solutions"}</strong>. In this private 30-minute session, our solutions team will demonstrate real-world workflows tailored to your exact tech stack and business needs.
        </p>

        <!-- STEP 2: CHOOSE YOUR DEMO TIME SLOT CARD -->
        <div style="background:#3B1580;border:2px solid #86EFAC;border-radius:12px;padding:26px 22px;margin:0 0 24px 0;text-align:center;">
          <p style="margin:0 0 8px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;font-weight:bold;color:#86EFAC;text-transform:uppercase;letter-spacing:1px;">
            📅 Step 2: Choose Your 30-Minute Time Slot
          </p>
          <h2 style="margin:0 0 10px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:22px;line-height:28px;font-weight:bold;color:#FFFFFF;">
            Pick a Time That Works Best For You
          </h2>
          <p style="margin:0 0 20px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:23px;color:#EDE9FE;">
            Please select a date and time on our booking calendar. Our solutions architect will prepare your tailored live demo accordingly.
          </p>
          <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto;text-align:center;">
            <tr>
              <td align="center" bgcolor="#FFFFFF" style="background:#FFFFFF;border-radius:8px;text-align:center;">
                <a href="https://theconverseai.com/book-demo?utm_source=brevo-automated&utm_medium=email&utm_campaign=demo-schedule&utm_content=pick-slot" style="display:inline-block;padding:15px 32px;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:16px;font-weight:bold;color:#5B21B6;text-decoration:none;text-align:center;">
                  Schedule Your Demo Slot Now &rarr;
                </a>
              </td>
            </tr>
          </table>
        </div>

      </td>
    </tr>

    <!-- HIGHLIGHTS STRIP -->
    <tr>
      <td bgcolor="#4C1D95" style="background-color:#4C1D95;background-image:linear-gradient(135deg,#7C3AED 0%,#4C1D95 100%);padding:18px 16px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr>
            <td align="center" width="25%" valign="top">
              <p class="statnum" style="margin:0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:22px;line-height:26px;font-weight:bold;color:#FFFFFF;">30 Min</p>
              <p style="margin:2px 0 0 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:11px;line-height:15px;color:#DDD6FE;">Private Walkthrough</p>
            </td>
            <td align="center" width="25%" valign="top">
              <p class="statnum" style="margin:0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:22px;line-height:26px;font-weight:bold;color:#FFFFFF;">1-on-1</p>
              <p style="margin:2px 0 0 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:11px;line-height:15px;color:#DDD6FE;">Solutions Architect</p>
            </td>
            <td align="center" width="25%" valign="top">
              <p class="statnum" style="margin:0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:22px;line-height:26px;font-weight:bold;color:#FFFFFF;">Live Demo</p>
              <p style="margin:2px 0 0 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:11px;line-height:15px;color:#DDD6FE;">Real-Time Test</p>
            </td>
            <td align="center" width="25%" valign="top">
              <p class="statnum" style="margin:0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:22px;line-height:26px;font-weight:bold;color:#FFFFFF;">₹0</p>
              <p style="margin:2px 0 0 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:11px;line-height:15px;color:#DDD6FE;">No Obligation</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>

    <!-- AGENDA SECTION -->
    <tr>
      <td bgcolor="#FFFFFF" class="pad" style="background:#FFFFFF;padding:36px 38px 16px 38px;">
        <h2 style="margin:0 0 10px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:22px;line-height:28px;font-weight:bold;color:#2E1065;">
          What we'll cover in your 30-minute demo:
        </h2>
        <p style="margin:0 0 24px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:23px;color:#3F3B5C;">
          No canned slide decks. We map the entire session around your exact operational workflows and software integrations.
        </p>

        <!-- 4 Numbered Agenda Items -->
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px 0;">
          <tr>
            <td width="36" valign="top" style="padding:4px 0;">
              <div style="background:#EDE9FE;color:#5B21B6;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;font-weight:bold;width:28px;height:28px;line-height:28px;text-align:center;border-radius:50%;">1</div>
            </td>
            <td valign="top" style="padding:4px 0 14px 10px;">
              <p style="margin:0 0 4px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:16px;line-height:22px;font-weight:bold;color:#2E1065;">Live Interactive AI Simulation</p>
              <p style="margin:0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:21px;color:#4B4869;">Test human-grade AI Voice calling (&lt;800ms latency) and WhatsApp Bots live on your own phone.</p>
            </td>
          </tr>
          <tr>
            <td width="36" valign="top" style="padding:4px 0;">
              <div style="background:#EDE9FE;color:#5B21B6;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;font-weight:bold;width:28px;height:28px;line-height:28px;text-align:center;border-radius:50%;">2</div>
            </td>
            <td valign="top" style="padding:4px 0 14px 10px;">
              <p style="margin:0 0 4px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:16px;line-height:22px;font-weight:bold;color:#2E1065;">Custom Workflow & Logic Architecture</p>
              <p style="margin:0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:21px;color:#4B4869;">How the agent handles qualification questions, booking rules, regional language accents, and human handoff.</p>
            </td>
          </tr>
          <tr>
            <td width="36" valign="top" style="padding:4px 0;">
              <div style="background:#EDE9FE;color:#5B21B6;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:22px;color:#2E1065;font-weight:bold;">3</div>
            </td>
            <td valign="top" style="padding:4px 0 14px 10px;">
              <p style="margin:0 0 4px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:16px;line-height:22px;font-weight:bold;color:#2E1065;">CRM & Software Stack Integration</p>
              <p style="margin:0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:21px;color:#4B4869;">Real-time 2-way writeback with Zoho CRM, Shopify, HubSpot, Twilio, Exotel, and Google Sheets.</p>
            </td>
          </tr>
          <tr>
            <td width="36" valign="top" style="padding:4px 0;">
              <div style="background:#EDE9FE;color:#5B21B6;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:22px;color:#2E1065;font-weight:bold;">4</div>
            </td>
            <td valign="top" style="padding:4px 0 6px 10px;">
              <p style="margin:0 0 4px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:16px;line-height:22px;font-weight:bold;color:#2E1065;">Deployment Roadmap & ROI Breakdown</p>
              <p style="margin:0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:21px;color:#4B4869;">Timeline to go live (under 7 days), pilot parameters, and expected cost reductions vs traditional teams.</p>
            </td>
          </tr>
        </table>

        <!-- PREPARATION BOX -->
        <div style="background:#F5F3FF;border:1px solid #DDD6FE;border-radius:10px;padding:20px;margin:0 0 26px 0;">
          <p style="margin:0 0 8px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;font-weight:bold;color:#2E1065;">💡 How to get the most from our session:</p>
          <ul style="margin:0;padding-left:20px;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:13px;line-height:20px;color:#4B4869;">
            <li>Bring 1 or 2 repetitive customer questions or call scenarios your team handles today.</li>
            <li>Note down your current CRM, helpdesk, or telephony stack (e.g. Zoho, Twilio, Shopify).</li>
            <li>Feel free to invite any teammates or decision-makers involved in the evaluation.</li>
          </ul>
        </div>
      </td>
    </tr>

    <!-- CLOSING HELP & BOOK DEMO PANEL -->
    <tr>
      <td bgcolor="#5B21B6" class="pad" style="background-color:#5B21B6;background-image:linear-gradient(135deg,#4C1D95 0%,#7C3AED 100%);padding:36px 38px 32px 38px;">
        <h2 style="margin:0 0 12px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:22px;line-height:28px;font-weight:bold;color:#FFFFFF;">
          Need to reschedule or have urgent questions?
        </h2>
        <p style="margin:0 0 20px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:23px;color:#EDE9FE;">
          Simply reply directly to this email (<a href="mailto:hello@theconverseai.com" style="color:#FFFFFF;text-decoration:underline;">hello@theconverseai.com</a>) or message us on WhatsApp at <a href="https://wa.me/917891331221" style="color:#FFFFFF;text-decoration:underline;font-weight:bold;">+91 78913 31221</a>.
        </p>

        <table role="presentation" class="btn" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto 20px auto;text-align:center;">
          <tr>
            <td align="center" bgcolor="#FFFFFF" style="background:#FFFFFF;border-radius:8px;text-align:center;">
              <a href="https://theconverseai.com/book-demo?utm_source=brevo-automated&utm_medium=email&utm_campaign=demo-walkthrough&utm_content=book-demo-cta" style="display:inline-block;padding:14px 28px;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;font-weight:bold;color:#5B21B6;text-decoration:none;text-align:center;">
                Open Book Demo Page &rarr;
              </a>
            </td>
          </tr>
        </table>

        <p style="margin:0 0 6px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:22px;font-weight:600;color:#FFFFFF;">
          Team ConverseAI
        </p>
      </td>
    </tr>

    <!-- FOOTER & COMPLIANCE -->
    <tr>
      <td class="pad" style="padding:24px 12px 10px 12px;">
        <p style="margin:0 0 8px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;line-height:18px;color:#6B6890;text-align:center;">
          <a href="mailto:contact@theconverseai.com" style="color:#6B6890;">contact@theconverseai.com</a> &nbsp;|&nbsp; +91-9982323333
        </p>
        <p style="margin:0 0 8px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;line-height:18px;color:#6B6890;text-align:center;">
          <a href="https://www.linkedin.com/company/theconverseai" style="color:#7C3AED;">LinkedIn</a> &nbsp;|&nbsp;
          <a href="https://www.instagram.com/theconverseai/" style="color:#7C3AED;">Instagram</a> &nbsp;|&nbsp;
          <a href="https://www.facebook.com/61564130560658/" style="color:#7C3AED;">Facebook</a>
        </p>
        <p style="margin:0 0 4px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:11px;line-height:16px;color:#8F8CAE;text-align:center;">
          You're receiving this because you requested a demo walkthrough with ConverseAI.
        </p>
        <p style="margin:0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:11px;line-height:16px;color:#8F8CAE;text-align:center;">
          <a href="https://theconverseai.com/privacy-policy" style="color:#6B6890;text-decoration:underline;">Privacy Policy</a>
        </p>
      </td>
    </tr>

  </table>

</td></tr>
</table>
</body>
</html>`;
}

/**
 * 2. Dedicated 7-Section WhatsApp Master HTML Email Template
 */
function buildWhatsAppMasterTemplate(firstName: string): string {
  return `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light only">
<meta name="supported-color-schemes" content="light only">
<title>Official Meta Cloud API WhatsApp AI Chatbots — ConverseAI</title>
<style>
  body { margin:0; padding:0; background:#F5F3FF; -webkit-text-size-adjust:100%; }
  table { border-collapse:collapse; }
  a { color:#7C3AED; }
  @media only screen and (max-width:620px) {
    .wrap { width:100% !important; }
    .pad { padding-left:20px !important; padding-right:20px !important; }
    .stack { display:block !important; width:100% !important; box-sizing:border-box !important; }
    .stack1 { margin-bottom:14px !important; }
    .gap { display:none !important; }
    .h1 { font-size:26px !important; line-height:32px !important; }
    .btn a { display:block !important; text-align:center !important; }
    .statnum { font-size:20px !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background:#F5F3FF;">

<!-- Preheader (Inbox preview text) -->
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#F5F3FF;font-size:1px;line-height:1px;">
  Transform customer conversations with official WhatsApp Business AI agents.
  &zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;
</div>

<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#F5F3FF">
<tr><td align="center" style="padding:24px 10px;">

  <table role="presentation" class="wrap" width="640" cellpadding="0" cellspacing="0" border="0" style="width:640px;max-width:640px;">

    <!-- TOP BRAND BAR -->
    <tr>
      <td class="pad" style="padding:0 4px 14px 4px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr>
            <td align="left" style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:22px;font-weight:bold;color:#7C3AED;">ConverseAI</td>
            <td align="right" style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;color:#6B6890;">
              <a href="https://theconverseai.com?utm_source=brevo-automated&utm_medium=email&utm_campaign=brand-header" style="color:#6B6890;text-decoration:underline;">View website</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>

    <!-- SECTION 1: HERO (VIOLET GRADIENT) -->
    <tr>
      <td bgcolor="#5B21B6" class="pad" style="background-color:#5B21B6;background-image:linear-gradient(135deg,#4C1D95 0%,#7C3AED 100%);padding:42px 38px 34px 38px;border-radius:12px 12px 0 0;">
        <p style="margin:0 0 12px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:22px;color:#DDD6FE;">
          Hi ${firstName || "there"},
        </p>
        <h1 class="h1" style="margin:0 0 16px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:32px;line-height:38px;font-weight:bold;color:#FFFFFF;letter-spacing:-0.5px;">
          Enhanced Conversations with WhatsApp AI Chatbots
        </h1>
        <p style="margin:0 0 28px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:16px;line-height:25px;color:#EDE9FE;">
          Simplify customer queries with AI-driven WhatsApp automation, deliver personalized replies, and convert inbound leads at scale 24/7.
        </p>

        <!-- Centered Main Hero CTA Button -->
        <table role="presentation" class="btn" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto 34px auto;">
          <tr>
            <td align="center" bgcolor="#FFFFFF" style="background:#FFFFFF;border-radius:8px;text-align:center;">
              <a href="https://theconverseai.com/whatsapp-ai-chatbot?utm_source=brevo-automated&utm_medium=email&utm_campaign=whatsapp-followup&utm_content=hero-cta" style="display:inline-block;padding:15px 32px;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:16px;font-weight:bold;color:#5B21B6;text-decoration:none;text-align:center;">
                Explore WhatsApp AI &rarr;
              </a>
            </td>
          </tr>
        </table>

        <!-- Visual Live Simulation Card -->
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr>
            <td style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;line-height:18px;color:#C4B5FD;padding:0 0 6px 0;">Customer, on WhatsApp (10:15 PM)</td>
          </tr>
          <tr>
            <td align="left" style="padding:0 0 16px 0;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="max-width:480px;">
                <tr>
                  <td bgcolor="#FFFFFF" style="background:#FFFFFF;border-radius:4px 14px 14px 14px;padding:12px 16px;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:22px;color:#2E1065;">
                    "Hi, can you share the brochure for your premium plan and confirm pricing?"
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;line-height:18px;color:#C4B5FD;padding:0 0 6px 0;">ConverseAI WhatsApp Agent, in 3 seconds</td>
          </tr>
          <tr>
            <td bgcolor="#3B1580" style="background:#3B1580;border-radius:10px;padding:16px 18px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td width="24" valign="top" style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:24px;color:#86EFAC;font-weight:bold;">&#10003;</td>
                  <td style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:24px;color:#FFFFFF;">Recognized customer query & verified contact profile</td>
                </tr>
                <tr>
                  <td width="24" valign="top" style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:24px;color:#86EFAC;font-weight:bold;">&#10003;</td>
                  <td style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:24px;color:#FFFFFF;">Dispatched interactive brochure PDF & pricing tiers</td>
                </tr>
                <tr>
                  <td width="24" valign="top" style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:24px;color:#86EFAC;font-weight:bold;">&#10003;</td>
                  <td style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:24px;color:#FFFFFF;">Offered instant slot for solutions architect walkthrough</td>
                </tr>
                <tr>
                  <td width="24" valign="top" style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:24px;color:#86EFAC;font-weight:bold;">&#10003;</td>
                  <td style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:24px;color:#FFFFFF;">Logged qualified lead in Zoho CRM & alerted sales team</td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;line-height:18px;color:#C4B5FD;padding:8px 0 0 0;">An illustrative example: 98% open rate, instant conversion, four tasks finished.</td>
          </tr>
        </table>

      </td>
    </tr>

    <!-- SECTION 2: STATS STRIP -->
    <tr>
      <td bgcolor="#4C1D95" style="background-color:#4C1D95;background-image:linear-gradient(135deg,#7C3AED 0%,#4C1D95 100%);padding:20px 16px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr>
            <td align="center" width="25%" valign="top">
              <p class="statnum" style="margin:0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:24px;line-height:28px;font-weight:bold;color:#FFFFFF;">98%</p>
              <p style="margin:2px 0 0 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:11px;line-height:15px;color:#DDD6FE;">WhatsApp open rate</p>
            </td>
            <td align="center" width="25%" valign="top">
              <p class="statnum" style="margin:0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:24px;line-height:28px;font-weight:bold;color:#FFFFFF;">60%</p>
              <p style="margin:2px 0 0 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:11px;line-height:15px;color:#DDD6FE;">faster response</p>
            </td>
            <td align="center" width="25%" valign="top">
              <p class="statnum" style="margin:0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:24px;line-height:28px;font-weight:bold;color:#FFFFFF;">24/7</p>
              <p style="margin:2px 0 0 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:11px;line-height:15px;color:#DDD6FE;">always-on</p>
            </td>
            <td align="center" width="25%" valign="top">
              <p class="statnum" style="margin:0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:24px;line-height:28px;font-weight:bold;color:#FFFFFF;">50+</p>
              <p style="margin:2px 0 0 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:11px;line-height:15px;color:#DDD6FE;">businesses</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>

    <!-- SECTION 3: SIDE-BY-SIDE COMPARISON (THE DIFFERENCE) -->
    <tr>
      <td bgcolor="#FFFFFF" class="pad" style="background:#FFFFFF;padding:40px 38px 10px 38px;">
        <h2 style="margin:0 0 10px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:22px;line-height:28px;font-weight:bold;color:#2E1065;">
          The difference, in 20 seconds
        </h2>
        <p style="margin:0 0 24px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:24px;color:#4B476D;">
          A broadcast talks at people. An AI agent converses and closes. Same WhatsApp app, very different result.
        </p>

        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 32px 0;">
          <tr>
            <!-- Left: Static Broadcasts -->
            <td class="stack stack1" width="47%" valign="top" bgcolor="#F5F3FF" style="background:#F5F3FF;border:1px solid #DDD6FE;border-radius:10px;padding:20px;">
              <p style="margin:0 0 12px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:16px;line-height:22px;color:#6B6890;font-weight:bold;">
                ❌ Static Bulk WhatsApp Blasts
              </p>
              <p style="margin:0 0 8px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:13px;line-height:20px;color:#6B6890;">
                • One-way broadcast blasts that get reported or blocked
              </p>
              <p style="margin:0 0 8px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:13px;line-height:20px;color:#6B6890;">
                • Clunky keypad menu trees that break on free-text questions
              </p>
              <p style="margin:0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:13px;line-height:20px;color:#6B6890;">
                • Requires manual copy-pasting from chat to CRM
              </p>
            </td>

            <td class="gap" width="6%" style="font-size:1px;line-height:1px;">&nbsp;</td>

            <!-- Right: ConverseAI Agents -->
            <td class="stack" width="47%" valign="top" bgcolor="#6D28D9" style="background-color:#6D28D9;background-image:linear-gradient(135deg,#4C1D95 0%,#7C3AED 100%);border-radius:10px;padding:20px;">
              <p style="margin:0 0 12px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:16px;line-height:22px;color:#FFFFFF;font-weight:bold;">
                ✅ ConverseAI WhatsApp Agents
              </p>
              <p style="margin:0 0 8px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:13px;line-height:20px;color:#FFFFFF;">
                • Two-way intelligent conversations understanding context
              </p>
              <p style="margin:0 0 8px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:13px;line-height:20px;color:#FFFFFF;">
                • Interactive product catalogs, carousels & payment links
              </p>
              <p style="margin:0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:13px;line-height:20px;color:#FFFFFF;">
                • 2-way real-time sync with Zoho CRM & Shopify
              </p>
            </td>
          </tr>
        </table>

        <!-- SECTION 4: WHY NOW (MARKET RESEARCH & STATS) -->
        <h2 style="margin:0 0 10px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:22px;line-height:28px;font-weight:bold;color:#2E1065;">
          Why WhatsApp is where business gets done in 2026
        </h2>
        <p style="margin:0 0 14px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:24px;color:#3F3B5C;">
          <strong style="color:#2E1065;">45%+ response rates and 98% open rates</strong> make WhatsApp the single highest-converting communication channel in existence.
        </p>
        <p style="margin:0 0 24px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:22px;color:#5E5A80;">
          Gartner projects over 80% of customer interactions will occur on messaging platforms by 2026. Businesses using ConverseAI WhatsApp bots see 4x higher lead conversions than passive website forms. 
          <a href="https://theconverseai.com/whatsapp-ai-chatbot" style="color:#7C3AED;font-weight:600;">Explore WhatsApp AI features &rarr;</a>
        </p>

        <!-- SECTION 5: WHAT WE BUILD (4 DEEP FEATURE PILLARS) -->
        <h2 style="margin:28px 0 10px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:22px;line-height:28px;font-weight:bold;color:#2E1065;">
          What We Build For You:
        </h2>
        <p style="margin:0 0 20px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:23px;color:#4B476D;">
          Official WhatsApp Cloud API verification, catalog integration, and custom AI prompt tuning—handled start to finish.
        </p>

        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px 0;">
          <!-- Pillar 1 -->
          <tr>
            <td style="border-left:4px solid #7C3AED;padding:4px 0 8px 16px;">
              <p style="margin:0 0 4px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:16px;line-height:22px;font-weight:bold;color:#2E1065;">
                1. Official WhatsApp Cloud API & Green Tick
              </p>
              <p style="margin:0 0 6px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:21px;color:#4B476D;">
                Build instant trust with verified WhatsApp Business account setup, high messaging limits, and official Meta compliance.
              </p>
              <a href="https://theconverseai.com/whatsapp-ai-chatbot?utm_source=brevo-automated&utm_medium=email&utm_campaign=whatsapp-followup&utm_content=row-api" style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:13px;font-weight:bold;color:#7C3AED;text-decoration:none;">See Cloud API setup &rarr;</a>
            </td>
          </tr>
          <tr><td style="font-size:1px;line-height:16px;">&nbsp;</td></tr>

          <!-- Pillar 2 -->
          <tr>
            <td style="border-left:4px solid #7C3AED;padding:4px 0 8px 16px;">
              <p style="margin:0 0 4px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:16px;line-height:22px;font-weight:bold;color:#2E1065;">
                2. Automated Lead Qualification & Booking
              </p>
              <p style="margin:0 0 6px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:21px;color:#4B476D;">
                Qualify inbound leads conversationally, collect essential details, and book demos directly into your team's calendar 24/7.
              </p>
              <a href="https://theconverseai.com/whatsapp-ai-chatbot?utm_source=brevo-automated&utm_medium=email&utm_campaign=whatsapp-followup&utm_content=row-qualification" style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:13px;font-weight:bold;color:#7C3AED;text-decoration:none;">See lead qualification &rarr;</a>
            </td>
          </tr>
          <tr><td style="font-size:1px;line-height:16px;">&nbsp;</td></tr>

          <!-- Pillar 3 -->
          <tr>
            <td style="border-left:4px solid #7C3AED;padding:4px 0 8px 16px;">
              <p style="margin:0 0 4px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:16px;line-height:22px;font-weight:bold;color:#2E1065;">
                3. Interactive Catalogs & In-Chat Checkouts
              </p>
              <p style="margin:0 0 6px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:21px;color:#4B476D;">
                Send dynamic product carousels, instant price quotes, payment links, and order tracking right inside WhatsApp chat.
              </p>
              <a href="https://theconverseai.com/whatsapp-ai-chatbot?utm_source=brevo-automated&utm_medium=email&utm_campaign=whatsapp-followup&utm_content=row-catalog" style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:13px;font-weight:bold;color:#7C3AED;text-decoration:none;">See catalog features &rarr;</a>
            </td>
          </tr>
          <tr><td style="font-size:1px;line-height:16px;">&nbsp;</td></tr>

          <!-- Pillar 4 -->
          <tr>
            <td style="border-left:4px solid #7C3AED;padding:4px 0 8px 16px;">
              <p style="margin:0 0 4px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:16px;line-height:22px;font-weight:bold;color:#2E1065;">
                4. Unified Team Inbox with Live Human Handoff
              </p>
              <p style="margin:0 0 6px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:21px;color:#4B476D;">
                Monitor live conversations, jump in with one-click human takeover, and sync all chat histories directly into Zoho CRM.
              </p>
              <a href="https://theconverseai.com/whatsapp-ai-chatbot?utm_source=brevo-automated&utm_medium=email&utm_campaign=whatsapp-followup&utm_content=row-inbox" style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:13px;font-weight:bold;color:#7C3AED;text-decoration:none;">See team inbox &rarr;</a>
            </td>
          </tr>
        </table>

        <!-- Social Proof -->
        <p style="margin:22px 0 34px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:13px;line-height:20px;color:#6B6890;">
          Trusted by high-growth brands including Tata Motors, Zapp Loans, Mapsor, and Readiprint.
        </p>
      </td>
    </tr>

    <!-- SECTION 6: DIAGNOSIS & SECONDARY CONVERSION CTA -->
    <tr>
      <td bgcolor="#5B21B6" class="pad" style="background-color:#5B21B6;background-image:linear-gradient(135deg,#4C1D95 0%,#7C3AED 100%);padding:38px 38px 36px 38px;">
        <h2 style="margin:0 0 14px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:22px;line-height:28px;font-weight:bold;color:#FFFFFF;">
          Does any of this sound familiar?
        </h2>

        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 18px 0;">
          <tr>
            <td style="padding:10px 0;border-bottom:1px solid #7B52D6;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:22px;color:#FFFFFF;">
              • Inbound WhatsApp inquiries sit unread for hours during peak traffic or after 7 PM.
            </td>
          </tr>
          <tr>
            <td style="padding:10px 0;border-bottom:1px solid #7B52D6;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:22px;color:#FFFFFF;">
              • Website visitors drop off instead of filling out long, boring contact forms.
            </td>
          </tr>
          <tr>
            <td style="padding:10px 0;border-bottom:1px solid #7B52D6;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:22px;color:#FFFFFF;">
              • Sales reps spend hours manually answering repetitive pricing and catalog inquiries.
            </td>
          </tr>
        </table>

        <p style="margin:0 0 22px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:22px;color:#EDE9FE;">
          Nodded at even one? That's a strong first use case. Our free AI Opportunity Audit maps the ideal WhatsApp workflow and conversion funnel for your business.
        </p>

        <table role="presentation" class="btn" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto 20px auto;">
          <tr>
            <td align="center" bgcolor="#FFFFFF" style="background:#FFFFFF;border-radius:8px;text-align:center;">
              <a href="https://theconverseai.com/whatsapp-ai-chatbot?utm_source=brevo-automated&utm_medium=email&utm_campaign=whatsapp-followup&utm_content=audit-cta" style="display:inline-block;padding:15px 32px;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;font-weight:bold;color:#5B21B6;text-decoration:none;text-align:center;">
                Get My Free WhatsApp AI Strategy Audit &rarr;
              </a>
            </td>
          </tr>
        </table>

        <p style="margin:0 0 6px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:22px;font-weight:600;color:#FFFFFF;">
          Team ConverseAI
        </p>
      </td>
    </tr>

    <!-- SECTION 7: FOOTER & COMPLIANCE -->
    <tr>
      <td class="pad" style="padding:24px 12px 10px 12px;">
        <p style="margin:0 0 8px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;line-height:18px;color:#6B6890;text-align:center;">
          <a href="mailto:contact@theconverseai.com" style="color:#6B6890;">contact@theconverseai.com</a> &nbsp;|&nbsp; +91-9982323333
        </p>
        <p style="margin:0 0 8px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;line-height:18px;color:#6B6890;text-align:center;">
          <a href="https://www.linkedin.com/company/theconverseai" style="color:#7C3AED;text-decoration:none;">LinkedIn</a> &nbsp;|&nbsp;
          <a href="https://www.instagram.com/theconverseai/" style="color:#7C3AED;text-decoration:none;">Instagram</a> &nbsp;|&nbsp;
          <a href="https://www.facebook.com/61564130560658/" style="color:#7C3AED;text-decoration:none;">Facebook</a>
        </p>
        <p style="margin:0 0 4px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:11px;line-height:16px;color:#8F8CAE;text-align:center;">
          You're receiving this because you connected with ConverseAI.
        </p>
        <p style="margin:0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:11px;line-height:16px;color:#8F8CAE;text-align:center;">
          <a href="https://theconverseai.com/privacy-policy" style="color:#6B6890;text-decoration:underline;">Privacy Policy</a>
        </p>
      </td>
    </tr>

  </table>

</td></tr>
</table>
</body>
</html>`;
}

/**
 * Maps other products/services to tailored email content and UTM tracking.
 */
function getServiceConfig(rawProduct: string): ServiceEmailConfig {
  const p = (rawProduct || "").toLowerCase();

  // 1. AI VOICE AGENTS
  if (p.includes("voice") || p.includes("call") || p.includes("telephon")) {
    return {
      serviceTitle: "AI Voice Agents",
      subject: "Autonomous AI Voice Agents for Your Business — ConverseAI",
      heroHeadline: "AI Voice Agents Built For Rapid Business Growth",
      heroDesc:
        "We engineer human-like AI Voice Agents that answer 100% of inbound customer calls, qualify high-value leads in natural English & Hindi, and schedule calendar appointments 24/7.",
      simUser:
        '"We need an AI voice agent that can answer customer calls, speak natural Hindi & English, and book meetings into our CRM."',
      simAgentTitle: "ConverseAI Voice Agent (<800ms latency)",
      check1:
        "Answers 100% of calls in <800ms with natural Hindi & English fluency",
      check2:
        "Handles objections and qualifies budget, location & timeline before confirming slots",
      check3:
        "Syncs full call recordings, transcripts & data points into Zoho CRM live",
      stat1Val: "<800ms",
      stat1Lbl: "Voice Latency",
      stat2Val: "100%",
      stat2Lbl: "Call Pickup",
      stat3Val: "75%",
      stat3Lbl: "Cost Cut",
      ctaCampaign: "voice-agent-nurture",
    };
  }

  // 2. AI STRATEGY & READINESS AUDIT
  if (
    p.includes("audit") ||
    p.includes("strategy") ||
    p.includes("readiness") ||
    p.includes("diagnostic")
  ) {
    return {
      serviceTitle: "AI Strategy & Readiness Audit",
      subject: "Your AI Strategy & Readiness Audit — ConverseAI",
      heroHeadline: "Your 60-Day Enterprise AI Production Roadmap",
      heroDesc:
        "Thank you for requesting an AI Strategy Audit. We evaluate your current workflows, identify high-ROI automation areas, and design your 60-day AI production deployment plan.",
      simUser:
        '"We want to identify which business operations can be automated with AI first to get the highest ROI with lowest risk."',
      simAgentTitle: "ConverseAI Strategy Roadmap",
      check1:
        "Deep audit of current customer support, CRM & sales bottlenecks",
      check2:
        "Clear ROI projection, latency benchmarks and cost-reduction model",
      check3:
        "Step-by-step 60-day production deployment roadmap with architecture blueprint",
      stat1Val: "100%",
      stat1Lbl: "Custom Audit",
      stat2Val: "3-5x",
      stat2Lbl: "Target ROI",
      stat3Val: "60 Days",
      stat3Lbl: "To Production",
      ctaCampaign: "ai-audit-nurture",
    };
  }

  // 3. SALES AI & INTELLIGENCE
  if (p.includes("sales") || p.includes("outreach") || p.includes("pipeline")) {
    return {
      serviceTitle: "Sales AI & Lead Intelligence",
      subject: "Scale Your Sales Pipeline Autonomously — ConverseAI",
      heroHeadline: "Autonomous Sales AI That Fills Your Pipeline 24/7",
      heroDesc:
        "We build autonomous Sales AI systems that score incoming leads, enrich prospect profiles, run hyper-personalized multi-channel follow-ups, and book qualified discovery calls.",
      simUser:
        '"We need an AI agent that qualifies inbound prospects instantly and books calls only with decision-makers who match our ICP."',
      simAgentTitle: "ConverseAI Sales Agent",
      check1:
        "Instant qualification on company size, budget, urgency and decision authority",
      check2:
        "Multi-touch follow-up via WhatsApp, email and SMS with zero manual effort",
      check3:
        "Direct CRM sync and round-robin meeting booking on sales rep calendars",
      stat1Val: "2.5x",
      stat1Lbl: "Pipeline Speed",
      stat2Val: "90%",
      stat2Lbl: "ICP Accuracy",
      stat3Val: "65%",
      stat3Lbl: "Rep Time Saved",
      ctaCampaign: "sales-ai-nurture",
    };
  }

  // 4. KNOWLEDGE INTELLIGENCE (ENTERPRISE RAG)
  if (
    p.includes("knowledge") ||
    p.includes("rag") ||
    p.includes("document") ||
    p.includes("internal")
  ) {
    return {
      serviceTitle: "Knowledge Intelligence (Enterprise RAG)",
      subject: "Unlock Enterprise Knowledge with Private AI — ConverseAI",
      heroHeadline: "Private RAG Systems Built On Your Proprietary Data",
      heroDesc:
        "Transform your PDFs, internal wikis, documentation, and support tickets into an ultra-fast, hallucination-free AI assistant with strict role-based access control.",
      simUser:
        '"Our support and operations teams spend hours searching internal SOPs and manuals. We need private semantic search."',
      simAgentTitle: "ConverseAI Knowledge Engine",
      check1:
        "Connects to internal documentation, Notion, Google Drive, and PDFs",
      check2:
        "Hallucination-free answers with exact citations and document page links",
      check3:
        "Enterprise-grade security with SOC2 compliance and role-based permissions",
      stat1Val: "99.4%",
      stat1Lbl: "Citation Accuracy",
      stat2Val: "10x",
      stat2Lbl: "Faster Search",
      stat3Val: "Zero",
      stat3Lbl: "Data Leakage",
      ctaCampaign: "knowledge-ai-nurture",
    };
  }

  // 5. OMNICHANNEL & LIVE CHAT PLATFORM
  if (
    p.includes("live-chat") ||
    p.includes("live chat") ||
    p.includes("omni") ||
    p.includes("chatbot")
  ) {
    return {
      serviceTitle: "Omnichannel Live Chat & AI",
      subject: "Unified Omnichannel Customer Engagement — ConverseAI",
      heroHeadline: "One Unified Inbox For Web, WhatsApp, Instagram & Email",
      heroDesc:
        "Engage visitors the moment they land on your site. Our smart live chat and AI bot triage inquiries, capture contact info, and route hot leads to your agents seamlessly.",
      simUser:
        '"We want a single dashboard where our team can chat with customers across Website, WhatsApp, and Instagram with AI assistance."',
      simAgentTitle: "ConverseAI Omnichannel Hub",
      check1:
        "Pre-chat qualification forms that capture verified phone & email upfront",
      check2:
        "Smart AI auto-replies for repetitive FAQs with seamless human handoff",
      check3:
        "Full CSAT reporting, agent capacity tracking, and CRM synchronization",
      stat1Val: "<30s",
      stat1Lbl: "First Response",
      stat2Val: "94%",
      stat2Lbl: "CSAT Score",
      stat3Val: "4x",
      stat3Lbl: "Agent Capacity",
      ctaCampaign: "omnichannel-nurture",
    };
  }

  // 6. DEFAULT / GENERAL ENQUIRY
  return {
    serviceTitle: "Autonomous AI Agents",
    subject: "Autonomous AI Solutions Built For Your Growth — ConverseAI",
    heroHeadline: "Autonomous AI Agents Built For Your Growth",
    heroDesc:
      "Thank you for reaching out to ConverseAI. We engineer production-ready AI Voice & WhatsApp bots that resolve customer queries, book qualified meetings, and update your CRM live.",
    simUser:
      '"We need an AI agent that speaks Hindi & English, answers customer questions 24/7, and schedules meetings into our calendar."',
    simAgentTitle: "ConverseAI Agent (<800ms natural response)",
    check1:
      "Answers 100% of customer inquiries in <800ms with natural Hindi & English fluency",
    check2:
      "Qualifies budget, location & timeline before confirming calendar slots",
    check3:
      "Syncs call recordings, chat transcripts & customer data directly into Zoho CRM live",
    stat1Val: "<800ms",
    stat1Lbl: "Voice Latency",
    stat2Val: "98%",
    stat2Lbl: "Open Rates",
    stat3Val: "70%",
    stat3Lbl: "Cost Cut",
    ctaCampaign: "general-nurture",
  };
}

/**
 * 3. Builds the general responsive luxury violet HTML email template for other services.
 */
function buildHtmlTemplate(
  firstName: string,
  c: ServiceEmailConfig
): string {
  return `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light only">
<meta name="supported-color-schemes" content="light only">
<title>${c.subject}</title>
<style>
  body { margin:0; padding:0; background:#F5F3FF; -webkit-text-size-adjust:100%; }
  table { border-collapse:collapse; }
  a { color:#7C3AED; }
  @media only screen and (max-width:620px) {
    .wrap { width:100% !important; }
    .pad { padding-left:18px !important; padding-right:18px !important; }
    .stack { display:block !important; width:100% !important; box-sizing:border-box !important; }
    .stack1 { margin-bottom:12px !important; }
    .gap { display:none !important; }
    .h1 { font-size:26px !important; line-height:32px !important; }
    .btn a { display:block !important; text-align:center !important; }
    .statnum { font-size:22px !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background:#F5F3FF;">

<!-- Preheader (Inbox preview text) -->
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#F5F3FF;font-size:1px;line-height:1px;">
  Automate customer conversations & phone calls with ConverseAI.
  &zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;
</div>

<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#F5F3FF">
<tr><td align="center" style="padding:20px 10px;">

  <table role="presentation" class="wrap" width="640" cellpadding="0" cellspacing="0" border="0" style="width:640px;max-width:640px;">

    <!-- Top Bar -->
    <tr>
      <td class="pad" style="padding:0 4px 14px 4px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr>
            <td align="left" style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:22px;font-weight:bold;color:#7C3AED;">ConverseAI</td>
            <td align="right" style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;color:#6B6890;">
              <a href="https://theconverseai.com?utm_source=brevo-automated&utm_medium=email&utm_campaign=brand-header" style="color:#6B6890;text-decoration:underline;">View website</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>

    <!-- HERO SECTION (Luxury Violet Gradient) -->
    <tr>
      <td bgcolor="#5B21B6" class="pad" style="background-color:#5B21B6;background-image:linear-gradient(135deg,#4C1D95 0%,#7C3AED 100%);padding:42px 38px 34px 38px;border-radius:12px 12px 0 0;">
        <p style="margin:0 0 12px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:22px;color:#DDD6FE;">
          Hi ${firstName || "there"},
        </p>
        <h1 class="h1" style="margin:0 0 16px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:32px;line-height:38px;font-weight:bold;color:#FFFFFF;letter-spacing:-0.5px;">
          ${c.heroHeadline}
        </h1>
        <p style="margin:0 0 28px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:16px;line-height:25px;color:#EDE9FE;">
          ${c.heroDesc}
        </p>

        <!-- CENTERED HIGH-CONVERTING CTA BUTTON -->
        <table role="presentation" class="btn" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto 32px auto;">
          <tr>
            <td align="center" bgcolor="#FFFFFF" style="background:#FFFFFF;border-radius:8px;text-align:center;">
              <a href="https://theconverseai.com/book-demo?utm_source=brevo-automated&utm_medium=email&utm_campaign=${c.ctaCampaign}&utm_content=hero-cta" style="display:inline-block;padding:15px 32px;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:16px;font-weight:bold;color:#5B21B6;text-decoration:none;text-align:center;">
                Schedule Your 15-Min Live Demo &rarr;
              </a>
            </td>
          </tr>
        </table>

        <!-- LIVE SIMULATION CARD -->
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr>
            <td style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;line-height:18px;color:#C4B5FD;padding:0 0 6px 0;">Customer Request Example</td>
          </tr>
          <tr>
            <td align="left" style="padding:0 0 16px 0;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="max-width:480px;">
                <tr>
                  <td bgcolor="#FFFFFF" style="background:#FFFFFF;border-radius:4px 14px 14px 14px;padding:12px 16px;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:22px;color:#2E1065;">
                    ${c.simUser}
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;line-height:18px;color:#C4B5FD;padding:0 0 6px 0;">${c.simAgentTitle}</td>
          </tr>
          <tr>
            <td bgcolor="#3B1580" style="background:#3B1580;border-radius:10px;padding:16px 18px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td width="24" valign="top" style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:24px;color:#86EFAC;font-weight:bold;">&#10003;</td>
                  <td style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:24px;color:#FFFFFF;">${c.check1}</td>
                </tr>
                <tr>
                  <td width="24" valign="top" style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:24px;color:#86EFAC;font-weight:bold;">&#10003;</td>
                  <td style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:24px;color:#FFFFFF;">${c.check2}</td>
                </tr>
                <tr>
                  <td width="24" valign="top" style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:24px;color:#86EFAC;font-weight:bold;">&#10003;</td>
                  <td style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:24px;color:#FFFFFF;">${c.check3}</td>
                </tr>
              </table>
            </td>
          </tr>
        </table>

      </td>
    </tr>

    <!-- METRICS STRIP -->
    <tr>
      <td bgcolor="#4C1D95" style="background-color:#4C1D95;background-image:linear-gradient(135deg,#7C3AED 0%,#4C1D95 100%);padding:18px 16px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr>
            <td align="center" width="25%" valign="top">
              <p class="statnum" style="margin:0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:24px;line-height:28px;font-weight:bold;color:#FFFFFF;">${c.stat1Val}</p>
              <p style="margin:2px 0 0 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:11px;line-height:15px;color:#DDD6FE;">${c.stat1Lbl}</p>
            </td>
            <td align="center" width="25%" valign="top">
              <p class="statnum" style="margin:0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:24px;line-height:28px;font-weight:bold;color:#FFFFFF;">${c.stat2Val}</p>
              <p style="margin:2px 0 0 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:11px;line-height:15px;color:#DDD6FE;">${c.stat2Lbl}</p>
            </td>
            <td align="center" width="25%" valign="top">
              <p class="statnum" style="margin:0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:24px;line-height:28px;font-weight:bold;color:#FFFFFF;">${c.stat3Val}</p>
              <p style="margin:2px 0 0 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:11px;line-height:15px;color:#DDD6FE;">${c.stat3Lbl}</p>
            </td>
            <td align="center" width="25%" valign="top">
              <p class="statnum" style="margin:0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:24px;line-height:28px;font-weight:bold;color:#FFFFFF;">24/7</p>
              <p style="margin:2px 0 0 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:11px;line-height:15px;color:#DDD6FE;">Autonomous</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>

    <!-- FOOTER & COMPLIANCE -->
    <tr>
      <td class="pad" style="padding:24px 12px 10px 12px;">
        <p style="margin:0 0 8px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;line-height:18px;color:#6B6890;text-align:center;">
          <a href="mailto:contact@theconverseai.com" style="color:#6B6890;">contact@theconverseai.com</a> &nbsp;|&nbsp; +91-9982323333
        </p>
        <p style="margin:0 0 8px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;line-height:18px;color:#6B6890;text-align:center;">
          <a href="https://www.linkedin.com/company/theconverseai" style="color:#7C3AED;text-decoration:none;">LinkedIn</a> &nbsp;|&nbsp;
          <a href="https://www.instagram.com/theconverseai/" style="color:#7C3AED;text-decoration:none;">Instagram</a> &nbsp;|&nbsp;
          <a href="https://www.facebook.com/61564130560658/" style="color:#7C3AED;text-decoration:none;">Facebook</a>
        </p>
        <p style="margin:0 0 4px 0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:11px;line-height:16px;color:#8F8CAE;text-align:center;">
          You're receiving this because you connected with ConverseAI.
        </p>
        <p style="margin:0;font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:11px;line-height:16px;color:#8F8CAE;text-align:center;">
          <a href="https://theconverseai.com/privacy-policy" style="color:#6B6890;text-decoration:underline;">Privacy Policy</a>
        </p>
      </td>
    </tr>

  </table>

</td></tr>
</table>
</body>
</html>`;
}

function buildAdminNotificationTemplate({
  fullName,
  email,
  phone,
  countryName,
  product,
  subject,
  message,
  form_source,
  page_url,
  extraFields,
}: {
  fullName?: string;
  email: string;
  phone?: string;
  countryName?: string;
  product?: string;
  subject?: string;
  message?: string;
  form_source?: string;
  page_url?: string;
  extraFields?: Record<string, string>;
}): string {
  const escapeHtml = (str?: string) =>
    (str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");

  const formattedMessage = (message || "N/A")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      if (line.startsWith("—") && line.endsWith("—")) {
        return `<div style="font-weight:bold;color:#5B21B6;margin-top:14px;margin-bottom:8px;font-size:14px;border-bottom:1px solid #E9D5FF;padding-bottom:4px;">${escapeHtml(line)}</div>`;
      }
      const colonIdx = line.indexOf(":");
      if (colonIdx > 0) {
        const key = line.slice(0, colonIdx).trim();
        const val = line.slice(colonIdx + 1).trim();
        return `<div style="margin:5px 0;font-size:13px;line-height:1.5;"><strong style="color:#1F2937;">${escapeHtml(key)}:</strong> <span style="color:#4B5563;">${escapeHtml(val)}</span></div>`;
      }
      return `<div style="margin:5px 0;font-size:13px;color:#4B5563;">${escapeHtml(line)}</div>`;
    })
    .join("");

  const normalizeField = (val?: string, fallback = "N/A") => {
    const trimmed = (val || "").trim();
    if (!trimmed || trimmed.toLowerCase() === "undefined" || trimmed.toLowerCase() === "null") {
      return fallback;
    }
    return trimmed;
  };

  const safeFullName = normalizeField(fullName, "Website Visitor");
  const safePhone = normalizeField(phone, "");
  const cleanPhone = safePhone.replace(/[^0-9+]/g, "");
  const waUrl = cleanPhone ? `https://wa.me/${cleanPhone.replace(/^\+/, "")}` : null;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>New Lead Notification</title>
</head>
<body style="margin:0;padding:24px;background:#F3F4F6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1F2937;">
  <div style="max-width:620px;margin:0 auto;background:#FFFFFF;border-radius:12px;overflow:hidden;box-shadow:0 4px 12px rgba(0,0,0,0.06);border:1px solid #E5E7EB;">
    <div style="background:linear-gradient(135deg, #7C3AED 0%, #9D00FF 100%);padding:24px 28px;color:#FFFFFF;">
      <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:1px;color:#DDD6FE;margin-bottom:4px;">ConverseAI Website Lead Alert</div>
      <h1 style="margin:0;font-size:22px;font-weight:700;color:#FFFFFF;line-height:1.3;">New Inbound Lead: ${escapeHtml(safeFullName)}</h1>
      <div style="font-size:13px;color:#F5F3FF;margin-top:6px;">Form Source: <strong>${escapeHtml(form_source || "Website Form")}</strong></div>
    </div>

    <div style="padding:28px;">
      <div style="background:#FAF5FF;border-left:4px solid #7C3AED;border-radius:6px;padding:16px 20px;margin-bottom:24px;">
        <h2 style="margin:0 0 12px;font-size:15px;color:#5B21B6;text-transform:uppercase;letter-spacing:0.5px;">Contact Information</h2>
        <table style="width:100%;border-collapse:collapse;font-size:14px;">
          <tr>
            <td style="padding:5px 0;width:130px;color:#6B7280;font-weight:500;">Full Name:</td>
            <td style="padding:5px 0;color:#111827;font-weight:600;">${escapeHtml(safeFullName === "Website Visitor" ? "N/A" : safeFullName)}</td>
          </tr>
          <tr>
            <td style="padding:5px 0;color:#6B7280;font-weight:500;">Email:</td>
            <td style="padding:5px 0;"><a href="mailto:${escapeHtml(email)}" style="color:#7C3AED;font-weight:600;text-decoration:none;">${escapeHtml(email)}</a></td>
          </tr>
          <tr>
            <td style="padding:5px 0;color:#6B7280;font-weight:500;">Phone:</td>
            <td style="padding:5px 0;color:#111827;">${safePhone ? `<a href="tel:${escapeHtml(safePhone)}" style="color:#7C3AED;text-decoration:none;font-weight:600;">${escapeHtml(safePhone)}</a>` : "N/A"}</td>
          </tr>
          ${countryName && countryName !== "N/A" ? `
          <tr>
            <td style="padding:5px 0;color:#6B7280;font-weight:500;">Region / Country:</td>
            <td style="padding:5px 0;color:#111827;">${escapeHtml(countryName)}</td>
          </tr>` : ""}
          ${product && product !== "N/A" ? `
          <tr>
            <td style="padding:5px 0;color:#6B7280;font-weight:500;">Service/Product:</td>
            <td style="padding:5px 0;color:#111827;font-weight:600;">${escapeHtml(product)}</td>
          </tr>` : ""}
        </table>
      </div>

      <div style="margin-bottom:24px;">
        <a href="mailto:${escapeHtml(email)}?subject=Re: ${encodeURIComponent(subject || "ConverseAI Inquiry")}" style="display:inline-block;padding:10px 18px;background:#7C3AED;color:#FFFFFF;text-decoration:none;border-radius:8px;font-size:13px;font-weight:600;margin-right:10px;">Reply via Email &rarr;</a>
        ${waUrl ? `<a href="${waUrl}" target="_blank" style="display:inline-block;padding:10px 18px;background:#25D366;color:#FFFFFF;text-decoration:none;border-radius:8px;font-size:13px;font-weight:600;">Chat on WhatsApp &rarr;</a>` : ""}
      </div>

      <div style="background:#F9FAFB;border:1px solid #E5E7EB;border-radius:8px;padding:18px 20px;margin-bottom:20px;">
        <h3 style="margin:0 0 10px;font-size:14px;color:#374151;text-transform:uppercase;letter-spacing:0.5px;">Form Submission Details</h3>
        <div>
          ${formattedMessage}
        </div>
      </div>

      <div style="font-size:12px;color:#9CA3AF;border-top:1px solid #E5E7EB;padding-top:16px;">
        <div><strong>Subject:</strong> ${escapeHtml(subject || "N/A")}</div>
        ${page_url ? `<div style="margin-top:4px;"><strong>Submitted From:</strong> <a href="${escapeHtml(page_url)}" style="color:#6B7280;">${escapeHtml(page_url)}</a></div>` : ""}
        ${extraFields?.utm_source && extraFields.utm_source !== "N/A" ? `
        <div style="margin-top:8px;padding:10px 14px;background:#EDE9FE;border:1px solid #DDD6FE;border-radius:6px;color:#5B21B6;font-size:12px;line-height:1.6;">
          <strong style="color:#4C1D95;">UTM Attribution:</strong><br/>
          Source: <strong>${escapeHtml(extraFields.utm_source)}</strong> | Medium: <strong>${escapeHtml(extraFields.utm_medium || "N/A")}</strong> | Campaign: <strong>${escapeHtml(extraFields.utm_campaign || "N/A")}</strong>
          ${extraFields.utm_term && extraFields.utm_term !== "N/A" ? ` | Term: <strong>${escapeHtml(extraFields.utm_term)}</strong>` : ""}
          ${extraFields.utm_content && extraFields.utm_content !== "N/A" ? ` | Content: <strong>${escapeHtml(extraFields.utm_content)}</strong>` : ""}
        </div>` : ""}
        <div style="margin-top:4px;"><strong>Timestamp:</strong> ${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST</div>
      </div>
    </div>
  </div>
</body>
</html>`;
}

export interface BrevoLeadEmailInput {
  email: string;
  fullName?: string;
  phone?: string;
  countryName?: string;
  product?: string;
  subject?: string;
  message?: string;
  form_source?: string;
  page_url?: string;
  extraFields?: Record<string, string>;
}

export async function dispatchBrevoLeadEmails(input: BrevoLeadEmailInput) {
  const { email, fullName, phone, countryName, product, subject, extraFields, message, form_source, page_url } = input;

  if (
    extraFields?.partial_lead === "true" ||
    extraFields?.send_user_email === "false"
  ) {
    return { skipped: true as const, reason: "Partial lead" };
  }

  const normalizedName = (fullName || "").trim();
  const displayName =
    normalizedName &&
    normalizedName.toLowerCase() !== "undefined" &&
    normalizedName.toLowerCase() !== "null" &&
    normalizedName !== "N/A"
      ? normalizedName
      : "";

  // Extract first name cleanly
  const firstName = displayName ? displayName.split(/\s+/)[0] : "there";

  // Detect if demo booking / scheduling walkthrough was requested
  const formSource = (form_source || "").toLowerCase();
  const rawInterest = (product || subject || message || "").toLowerCase();

  const isDemoBooking =
    formSource.includes("book demo") ||
    formSource.includes("demo") ||
    rawInterest.includes("book demo");

  const isWhatsApp =
    rawInterest.includes("whatsapp") ||
    rawInterest.includes("shop") ||
    rawInterest.includes("catalog") ||
    rawInterest.includes("wa-");

  let htmlContent: string;
  let serviceSubject: string;
  let campaignTag: string;

  if (isDemoBooking) {
    htmlContent = buildDemoWalkthroughTemplate(firstName, product || "AI Solutions");
    serviceSubject = "Your 1-on-1 Demo Walkthrough with ConverseAI";
    campaignTag = "demo-walkthrough";
  } else if (isWhatsApp) {
    htmlContent = buildWhatsAppMasterTemplate(firstName);
    serviceSubject = "Official Meta Cloud API WhatsApp AI Chatbots — ConverseAI";
    campaignTag = "whatsapp-followup";
  } else {
    const serviceConfig = getServiceConfig(rawInterest);
    htmlContent = buildHtmlTemplate(firstName, serviceConfig);
    serviceSubject = serviceConfig.subject;
    campaignTag = serviceConfig.ctaCampaign;
  }

  // 1. Visitor confirmation payload
  const brevoPayload = {
    sender: { name: BREVO_SENDER_NAME, email: BREVO_SENDER_EMAIL },
    to: [{ email: email.trim(), name: displayName || firstName }],
    replyTo: {
      email: "contact@theconverseai.com",
      name: "Converse AI Support",
    },
    subject: serviceSubject,
    htmlContent,
    tags: [campaignTag, "website-inbound-lead"],
  };

  // 2. Admin lead alert payload
  const adminLeadLabel = displayName || email.trim();
  const adminSubject = `[New Lead Alert] ${product || form_source || "Inquiry"} — ${adminLeadLabel}`;
  const adminNotificationRecipients = [
    { email: ADMIN_NOTIFICATION_EMAIL, name: "Himanshu" },
    { email: "theconverseai@gmail.com", name: "ConverseAI Team" },
  ];
  const adminPayload: Record<string, unknown> = {
    sender: { name: "ConverseAI Lead Alert", email: BREVO_SENDER_EMAIL },
    to: adminNotificationRecipients,
    replyTo: {
      email: email.trim(),
      name: displayName || firstName,
    },
    subject: adminSubject,
    htmlContent: buildAdminNotificationTemplate({
      fullName: displayName,
      email: email.trim(),
      phone,
      countryName,
      product,
      subject,
      message,
      form_source,
      page_url,
      extraFields,
    }),
    tags: ["admin-lead-alert", campaignTag],
  };

  if (extraFields?.pdf_base64 && extraFields?.pdf_filename) {
    adminPayload.attachment = [
      {
        name: extraFields.pdf_filename,
        content: extraFields.pdf_base64,
      },
    ];
  }

  const sendBrevo = async (payload: Record<string, unknown>) => {
    const resp = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        accept: "application/json",
        "api-key": BREVO_API_KEY,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    return resp.json().catch(() => ({}));
  };

  const [userRes, adminRes] = await Promise.allSettled([
    sendBrevo(brevoPayload),
    sendBrevo(adminPayload),
  ]);

  const result = userRes.status === "fulfilled" ? userRes.value : {};

  return {
    skipped: false as const,
    success: true,
    serviceSent: serviceSubject,
    adminAlertSent: adminRes.status === "fulfilled",
    campaign: campaignTag,
    messageId: (result as { messageId?: string }).messageId,
  };
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed. Use POST." });
  }

  try {
    const {
      email,
      fullName,
      phone,
      countryName,
      product,
      subject,
      extraFields,
      message,
      form_source,
      page_url,
      honeypot,
      form_loaded_at,
      captcha_token,
      turnstile_token,
    } = req.body || {};

    if (!email || typeof email !== "string" || !EMAIL_REGEX.test(email.trim())) {
      return res.status(400).json({ error: "Valid email is required." });
    }

    const isPartialLead =
      extraFields?.partial_lead === "true" ||
      extraFields?.send_user_email === "false";

    if (isPartialLead) {
      return res.status(200).json({ skipped: true, reason: "Partial lead" });
    }

    const expectedInternalAuth = crypto
      .createHash("sha256")
      .update(`${process.env.RECAPTCHA_SECRET_KEY || process.env.TURNSTILE_SECRET_KEY || process.env.BREVO_API_KEY || "converse-internal"}:submit-lead`)
      .digest("hex");
    const isInternalCall = req.headers["x-internal-lead-auth"] === expectedInternalAuth;

    if (!isInternalCall) {
      const honeypotCheck = validateHoneypotAndTiming(honeypot, form_loaded_at, false);
      if (!honeypotCheck.valid) {
        return res.status(400).json({ error: honeypotCheck.reason });
      }

      const phoneCheck = validatePhoneServer(phone);
      if (!phoneCheck.valid) {
        return res.status(400).json({ error: phoneCheck.reason });
      }

      const clientIp = getClientIp(req);
      const rateCheck = checkRateLimit(clientIp, email);
      if (!rateCheck.allowed) {
        return res.status(429).json({ error: rateCheck.reason });
      }

      const captchaCheck = await verifyCaptchaServer({
        turnstileToken: turnstile_token,
        recaptchaToken: captcha_token,
        clientIp,
      });
      if (!captchaCheck.valid) {
        return res.status(403).json({ error: captchaCheck.reason });
      }
    }

    const outcome = await dispatchBrevoLeadEmails({
      email,
      fullName,
      phone,
      countryName,
      product,
      subject,
      extraFields,
      message,
      form_source,
      page_url,
    });

    return res.status(200).json(outcome);
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error("Server error sending Brevo email:", errorMsg);
    return res.status(500).json({ error: "Internal server error", details: errorMsg });
  }
}
