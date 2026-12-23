import type { VercelRequest, VercelResponse } from "@vercel/node";
import {
  EMAIL_REGEX,
  checkRateLimit,
  getClientIp,
  validateHoneypotAndTiming,
  validatePhoneServer,
  verifyCaptchaServer,
} from "./_security";
import { dispatchBrevoLeadEmails } from "./send-brevo-email";

const GOOGLE_APPS_SCRIPT_URL =
  process.env.GOOGLE_APPS_SCRIPT_URL ||
  "https://script.google.com/macros/s/AKfycbyuCXLpkK2e8kC37As23AnW4aw-s0cs0irjmtEXHP9mN5QPMDjqNmnWbgYBcZWMKT4x/exec";

const ZOHO_ACTION_URL =
  process.env.ZOHO_ACTION_URL || "https://crm.zoho.in/crm/WebToLeadForm";
const ZOHO_XNQSJSDP =
  process.env.ZOHO_XNQSJSDP ||
  "1c33e6d3fbff97e90413e4a3614014bdb5b3d16d75adcc2d7e205170aeabe170";
const ZOHO_XMIWTLD =
  process.env.ZOHO_XMIWTLD ||
  "c16e5252465e45feb11c2b1beddf667bc1c44015c408a9c1ebf73abfa0ecd72a1d322d2cb5ddb72208ff2076a36af73e";

interface SubmitLeadBody {
  fullName?: string;
  email?: string;
  phone?: string;
  countryName?: string;
  product?: string;
  subject?: string;
  message?: string;
  form_source?: string;
  page_url?: string;
  device_info?: string;
  captcha_token?: string;
  turnstile_token?: string;
  honeypot?: string;
  form_loaded_at?: number;
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_term?: string;
  utm_content?: string;
  utm_id?: string;
  extraFields?: Record<string, string>;
}

async function submitToGoogleSheet(body: SubmitLeadBody, cleanPhone: string) {
  const finalPayload: Record<string, string> = {
    fullName: body.fullName || "",
    email: body.email || "",
    phone: cleanPhone,
    countryName: body.countryName || "N/A",
    product: body.product || "N/A",
    subject: body.subject || body.form_source || "Website Enquiry",
    message: body.message || "N/A",
    form_source: body.form_source || "Website",
    captcha_token: body.captcha_token || body.turnstile_token || "",
    utm_source: body.utm_source || "Direct",
    utm_medium: body.utm_medium || "N/A",
    utm_campaign: body.utm_campaign || "N/A",
    utm_term: body.utm_term || "N/A",
    utm_content: body.utm_content || "N/A",
    utm_id: body.utm_id || "N/A",
    page_url: body.page_url || "",
    device_info: body.device_info || "",
  };

  if (body.extraFields) {
    Object.entries(body.extraFields).forEach(([key, value]) => {
      finalPayload[key] = value ?? "";
    });
  }

  const params = new URLSearchParams();
  Object.entries(finalPayload).forEach(([key, value]) => {
    params.append(key, value);
  });

  await fetch(GOOGLE_APPS_SCRIPT_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });
}

async function submitToZohoCRM(body: SubmitLeadBody) {
  const rawName = (body.fullName || "").trim();
  const ignoreName = !rawName || rawName === "N/A" || rawName.toLowerCase() === "undefined";
  let firstName = "";
  let lastName = "";

  if (!ignoreName) {
    const parts = rawName.split(/\s+/);
    if (parts.length > 1) {
      firstName = parts.slice(0, -1).join(" ");
      lastName = parts[parts.length - 1];
    } else {
      lastName = parts[0];
    }
  }

  if (!lastName) {
    lastName = "Website Lead";
  }

  const company =
    body.extraFields?.companyName ||
    body.extraFields?.company ||
    body.product ||
    "Website Inquiry";

  const descriptionLines: string[] = [
    `Form Source: ${body.form_source || "Website"}`,
    `Subject: ${body.subject || body.form_source || "Website Enquiry"}`,
    `Page URL: ${body.page_url || "N/A"}`,
    `Product/Add-on: ${body.product || "N/A"}`,
    `Country: ${body.countryName || "N/A"}`,
    `UTM Source: ${body.utm_source || "Direct"} | Medium: ${body.utm_medium || "N/A"} | Campaign: ${body.utm_campaign || "N/A"}`,
    `UTM Term: ${body.utm_term || "N/A"} | Content: ${body.utm_content || "N/A"} | ID: ${body.utm_id || "N/A"}`,
  ];

  if (body.message && body.message !== "N/A") {
    descriptionLines.push(`Message: ${body.message}`);
  }

  if (body.extraFields) {
    const extraFiltered = Object.entries(body.extraFields).filter(
      ([k]) => !["companyName", "company", "partial_lead", "send_user_email", "pdf_base64"].includes(k)
    );
    if (extraFiltered.length > 0) {
      descriptionLines.push("--- Additional Details ---");
      extraFiltered.forEach(([k, v]) => {
        descriptionLines.push(`${k}: ${v}`);
      });
    }
  }

  const zohoParams = new URLSearchParams();
  zohoParams.append("xnQsjsdp", ZOHO_XNQSJSDP);
  zohoParams.append("xmIwtLD", ZOHO_XMIWTLD);
  zohoParams.append("actionType", "TGVhZHM=");
  zohoParams.append("returnURL", "https://theconverseai.com/");
  zohoParams.append("First Name", firstName);
  zohoParams.append("Last Name", lastName);
  zohoParams.append("Company", company);
  zohoParams.append("Email", body.email || "");
  zohoParams.append("Phone", body.phone || "");
  zohoParams.append("Lead Source", body.form_source || "Website");
  zohoParams.append("URL", body.page_url || "");
  zohoParams.append("Description", descriptionLines.join("\n"));

  await fetch(ZOHO_ACTION_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: zohoParams.toString(),
  });
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed. Use POST." });
  }

  try {
    const body = (req.body || {}) as SubmitLeadBody;
    const email = (body.email || "").trim();

    if (!email || !EMAIL_REGEX.test(email)) {
      return res.status(400).json({ error: "Valid email is required." });
    }

    const isPartialLead =
      body.extraFields?.partial_lead === "true" ||
      body.extraFields?.send_user_email === "false";

    const honeypotCheck = validateHoneypotAndTiming(
      body.honeypot,
      body.form_loaded_at,
      isPartialLead
    );
    if (!honeypotCheck.valid) {
      return res.status(400).json({ error: honeypotCheck.reason });
    }

    const phoneCheck = validatePhoneServer(body.phone);
    if (!phoneCheck.valid) {
      return res.status(400).json({ error: phoneCheck.reason });
    }

    const clientIp = getClientIp(req);
    const rateCheck = checkRateLimit(clientIp, email);
    if (!rateCheck.allowed) {
      return res.status(429).json({ error: rateCheck.reason });
    }

    if (!isPartialLead) {
      const captchaCheck = await verifyCaptchaServer({
        turnstileToken: body.turnstile_token,
        recaptchaToken: body.captcha_token,
        clientIp,
      });
      if (!captchaCheck.valid) {
        return res.status(403).json({ error: captchaCheck.reason });
      }
    }

    const cleanPhone = body.phone ? body.phone.replace(/^\+/, "").trim() : "";

    await Promise.allSettled([
      submitToGoogleSheet({ ...body, email }, cleanPhone),
      submitToZohoCRM({ ...body, email }),
      dispatchBrevoLeadEmails({
        email,
        fullName: body.fullName,
        phone: body.phone,
        countryName: body.countryName,
        product: body.product,
        subject: body.subject || body.form_source || "Website Enquiry",
        message: body.message,
        form_source: body.form_source,
        page_url: body.page_url,
        extraFields: {
          ...body.extraFields,
          utm_source: body.utm_source || "Direct",
          utm_medium: body.utm_medium || "N/A",
          utm_campaign: body.utm_campaign || "N/A",
          utm_term: body.utm_term || "N/A",
          utm_content: body.utm_content || "N/A",
          utm_id: body.utm_id || "N/A",
        },
      }),
    ]);

    return res.status(200).json({ success: true });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error("Server error submitting lead:", errorMsg);
    return res.status(500).json({ error: "Internal server error" });
  }
}
