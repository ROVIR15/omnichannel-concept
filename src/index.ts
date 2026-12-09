// HTTP surface: webhooks in, console + agent API out.
// Note the shape of every webhook handler: verify, hand off, respond fast.

import { authorize, availableUserIds, getUser, handleAuthRoutes } from "./auth";
import { sessionToken, userForToken } from "./auth/sessions";
import { sqlite } from "./db";
import { initAi, type AiProtocol } from "./ai";
import { initVoice } from "./voice";
import { callAssistant } from "./call-assistant";
import { ingest, inbox, reply, startConversation } from "./core";
import { signingSecrets } from "./connectors/meta";
import { connectorFor } from "./registry";
import {
  completeFacebookLogin, connectFacebookPage, facebookConfigured, facebookLoginUrl, facebookPages,
  type FacebookChannel,
} from "./oauth";
import { seedIfEmpty } from "./seed";
import { invalidLimitSetting } from "./limits";
import { parseTwilioWhatsapp, throttleInbound, twilioSenders, verifyTwilioWhatsapp, whatsappUsage } from "./whatsapp";
import { APP_SETTING_FIELDS, appSetting, maskedAppSettings, saveAppSettings } from "./settings";
import {
  completeGmailOAuth,
  disconnectGmail,
  downloadGmailAttachment,
  gmailConnectionStatus,
  gmailConnectUrl,
  syncGmailInbox,
} from "./integrations/gmail";
import {
  completeOutlookOAuth,
  disconnectOutlook,
  downloadOutlookAttachment,
  outlookConnectionStatus,
  outlookConnectUrl,
  syncOutlookInbox,
} from "./integrations/outlook";
import {
  completeShopifyOAuth,
  disconnectShopify,
  handleShopifyCustomersDataRequest,
  handleShopifyCustomersRedact,
  handleShopifyShopRedact,
  listShopifyBlogPosts,
  listShopifyCatalog,
  listShopifyContent,
  listShopifyCustomers,
  listShopifyDiscounts,
  listShopifyInventory,
  listShopifyOrders,
  listShopifyPolicies,
  listShopifyProducts,
  normalizeShopDomain,
  shopifyApiSecret,
  shopifyConnectionStatus,
  shopifyConnectUrl,
  verifyHmac as verifyShopifyHmac,
  verifyShopifyWebhookHmac,
} from "./integrations/shopify";
import {
  accountByExternal, createOrg, deleteAccount, deleteOrg, getAccount, listAccounts,
  listOrgs, renameOrg, updateAccountConnection, upsertAccount, consumeGmailOAuthState, consumeOutlookOAuthState,
  shopifyConnectionByDomain,
} from "./store";
import type { Attachment, ChannelAccount, ChannelType, WebhookRequest } from "./types";

seedIfEmpty();

// AI provider (src/ai): any OpenAI-compatible or Anthropic API, from Settings.
const ai = initAi({
  provider: () => {
    const baseUrl = appSetting("ai_base_url").trim();
    const model = appSetting("ai_model").trim();
    if (!baseUrl || !model) return null;
    const protocol = appSetting("ai_protocol").trim().toLowerCase();
    return {
      baseUrl, model, apiKey: appSetting("ai_api_key"),
      ...((protocol === "openai" || protocol === "anthropic") && { protocol: protocol as AiProtocol }),
    };
  },
});

// Phone calls (src/voice): Twilio settings from Settings, people from auth,
// caller names from contacts.
const voice = initVoice({
  db: sqlite,
  settings: () => ({
    accountSid: appSetting("twilio_account_sid"),
    authToken: appSetting("twilio_auth_token"),
    apiKeySid: appSetting("twilio_api_key_sid"),
    apiKeySecret: appSetting("twilio_api_key_secret"),
    twimlAppSid: appSetting("twilio_twiml_app_sid"),
    phoneNumber: appSetting("twilio_phone_number"),
    transcription: /^(on|true|yes|1)$/i.test(appSetting("twilio_transcription").trim()),
  }),
  users: { get: getUser, available: availableUserIds },
  // Callers wait in line when everyone is busy. Same settings for every
  // organisation for now; blank = the package defaults (5 min, 10 callers).
  queue: () => {
    const size = appSetting("twilio_queue_max_size").trim();
    if (size === "0") return null;
    const maxWaitSec = Number(appSetting("twilio_queue_max_wait")) || undefined;
    return { maxWaitSec, maxSize: Number(size) || undefined };
  },
  // The AI answers calls when Settings → AI Answers Calls says so.
  assistant: callAssistant(ai, availableUserIds),
  contactName: (phone) => sqlite.query<{ display_name: string }, [string]>(
    "SELECT display_name FROM contacts WHERE primary_phone = ? LIMIT 1",
  ).get(phone)?.display_name ?? null,
});

const PORT = Number(process.env.PORT ?? 3000);
const CHANNELS: ChannelType[] = ["messenger", "instagram", "whatsapp", "line", "email"];

async function body<T>(req: Request): Promise<T | null> {
  try { return (await req.json()) as T; } catch { return null; }
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status, headers: { "content-type": "application/json" },
  });

const page = (file: string) =>
  new Response(Bun.file(new URL(`./web/${file}`, import.meta.url)), {
    headers: { "content-type": "text/html" },
  });

/** Shared header/helpers the console pages pull in, so the three stay in sync. */
const asset = (file: string) => {
  const type = file.endsWith(".css") ? "text/css" : "text/javascript";
  return new Response(Bun.file(new URL(`./web/${file}`, import.meta.url)), {
    headers: { "content-type": type },
  });
};

/** Never send stored secrets back to the browser — only whether they exist. */
function maskAccount(a: ChannelAccount) {
  const fields = connectorFor(a.channelType).credentialFields();
  return {
    id: a.id,
    orgId: a.orgId,
    channelType: a.channelType,
    credentialSource: a.credentialSource,
    externalId: a.externalId,
    displayName: a.displayName,
    status: a.status,
    provider: a.credentials.provider ?? null,
    // Set when the number was registered through the Twilio Senders API.
    twilioSender: a.credentials.twilioSenderSid ? {
      sid: a.credentials.twilioSenderSid,
      status: a.credentials.twilioSenderStatus || "CREATING",
      verification: a.credentials.twilioVerification || "sms",
      checkedAt: Number(a.credentials.twilioSenderCheckedAt) || null,
    } : null,
    capabilities: connectorFor(a.channelType).capabilities(),
    fields: fields.map((f) => ({
      ...f,
      value: f.secret ? "" : (a.credentials[f.key] ?? ""),
      configured: Boolean(a.credentials[f.key]),
    })),
  };
}

/** A blank secret from the form means "leave it alone", not "erase it".
 *  Otherwise every save would wipe the tokens the UI never received. */
function mergeCredentials(existing: Record<string, string>, incoming: Record<string, string>, channelType: ChannelType) {
  const merged = { ...existing };
  for (const f of connectorFor(channelType).credentialFields()) {
    const v = incoming[f.key];
    if (v === undefined) continue;
    if (f.secret && v === "") continue;
    merged[f.key] = v;
  }
  return merged;
}

/** Copy a Twilio sender's status onto the channel account made for it:
 *  ONLINE = active, anything else = pending. Null if no account links it. */
function syncSenderAccount(sender: any): ChannelAccount | null {
  const account = accountByExternal("whatsapp", twilioSenders.senderNumber(sender));
  if (!account || account.credentials.twilioSenderSid !== sender?.sid) return null;
  const credentials = {
    ...account.credentials,
    twilioSenderStatus: String(sender.status ?? ""),
    twilioSenderCheckedAt: String(Date.now()),
  };
  const status = sender.status === "ONLINE" ? "active" : "pending";
  updateAccountConnection(account.id, credentials, status);
  return { ...account, credentials, status };
}

const redirect = (to: string) => new Response(null, { status: 302, headers: { location: to } });

/** Behind a tunnel the request arrives as http://localhost; the public origin
 *  is in the forwarded headers. Facebook compares redirect URIs exactly. */
function facebookRedirectUri(req: Request, url: URL): string {
  const configured = appSetting("meta_oauth_redirect_uri");
  if (configured) return configured;
  const proto = req.headers.get("x-forwarded-proto") ?? url.protocol.replace(":", "");
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? url.host;
  return `${proto}://${host}/api/integrations/facebook/callback`;
}

const FACEBOOK_CHANNELS: FacebookChannel[] = ["messenger", "instagram"];

async function handleWebhook(channel: ChannelType, req: Request, url: URL) {
  const connector = connectorFor(channel);
  const wreq: WebhookRequest = {
    method: req.method, url, headers: req.headers, rawBody: await req.text(),
  };

  // Meta's subscribe handshake.
  const verification = connector.handleVerification?.(wreq);
  if (verification) return verification;

  let parsed;
  try {
    parsed = connector.parseInbound(wreq.rawBody);
  } catch (err) {
    // Never 500 at a platform — it will retry for hours. Log and move on.
    console.error(`[${channel}] parse failed`, err);
    return new Response("EVENT_RECEIVED", { status: 200 });
  }

  // Signature verification needs the account, and the account is identified by
  // the payload — so parse first, then verify against the resolved account.
  const first = parsed[0];
  const account = first ? accountByExternal(first.channelType, first.accountExternalId) : undefined;
  // Diagnostic capture: set DEBUG_WEBHOOK=1 to dump raw deliveries for
  // inspection. Never enable in production — payloads contain user content.
  if (process.env.DEBUG_WEBHOOK === "1") {
    await Bun.write(
      `/tmp/webhook-${channel}-${Date.now()}.json`,
      JSON.stringify({
        signature: wreq.headers.get("x-hub-signature-256"),
        signature1: wreq.headers.get("x-hub-signature"),
        rawBody: wreq.rawBody,
      }, null, 2),
    );
  }

  if (!connector.verifyWebhook(wreq, account ?? undefined)) {
    // Say enough to diagnose which key Meta actually signed with.
    let object = "?";
    try { object = JSON.parse(wreq.rawBody).object ?? "?"; } catch {}
    console.warn(
      `[${channel}] signature rejected — object=${object}` +
      ` externalId=${first?.accountExternalId ?? "?"}` +
      ` tried=[${signingSecrets().map((s) => s.name).join(", ") || "none configured"}]`,
    );
    return new Response("invalid signature", { status: 401 });
  }

  // Rate limit after verification so forged deliveries can't spend budget.
  const { allowed, throttled } = throttleInbound(parsed);
  const result = { ...ingest(allowed), throttled: throttled.length };

  // A delivery that carries no messages is normal (read receipts, edits,
  // delivery notices). Say which kinds arrived, so a silent inbox is
  // diagnosable without capturing raw payloads.
  if (parsed.length === 0) {
    let kinds: string[] = [];
    try {
      const b = JSON.parse(wreq.rawBody);
      for (const e of b.entry ?? []) {
        for (const ev of e.messaging ?? []) {
          kinds.push(...Object.keys(ev).filter((k) => k !== "timestamp" && k !== "sender" && k !== "recipient"));
        }
        for (const c of e.changes ?? []) kinds.push(`change:${c.field}`);
      }
    } catch {}
    console.log(`[${channel}] no messages in delivery — event types: ${kinds.join(", ") || "(none)"}`);
    return new Response("EVENT_RECEIVED", { status: 200 });
  }

  console.log(`[${channel}] ${JSON.stringify(result)}`);
  return new Response("EVENT_RECEIVED", { status: 200 });
}

/** WhatsApp via Twilio. Same steps as handleWebhook (parse, verify,
 *  throttle, ingest) but Twilio posts a form and expects TwiML back.
 *  Always 200 unless the signature is bad, so Twilio doesn't retry. */
async function handleTwilioWhatsappWebhook(req: Request, url: URL) {
  const ok = () => new Response("<Response/>", { status: 200, headers: { "content-type": "text/xml" } });

  const form = await req.formData().catch(() => null);
  const params: Record<string, string> = {};
  form?.forEach((v, k) => { params[k] = String(v); });

  const parsed = parseTwilioWhatsapp(params);
  const first = parsed[0];
  if (!first) {
    console.log(`[whatsapp/twilio] no message in delivery — keys: ${Object.keys(params).join(", ") || "(none)"}`);
    return ok();
  }

  const proto = req.headers.get("x-forwarded-proto") ?? url.protocol.replace(":", "");
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? url.host;
  const publicUrl = `${proto}://${host}${url.pathname}${url.search}`;
  if (!verifyTwilioWhatsapp(publicUrl, params, req.headers.get("x-twilio-signature"))) {
    console.warn(`[whatsapp/twilio] signature rejected — to=${first.accountExternalId} url=${publicUrl}`);
    return new Response("invalid signature", { status: 401 });
  }

  const { allowed, throttled } = throttleInbound(parsed);
  console.log(`[whatsapp/twilio] ${JSON.stringify({ ...ingest(allowed), throttled: throttled.length })}`);
  return ok();
}

/** Shopify's mandatory GDPR webhooks (customers/data_request, customers/redact,
 *  shop/redact). All three post to the same URL and distinguish themselves
 *  via X-Shopify-Topic — Shopify's app review requires this single endpoint
 *  to exist and to 401 a bad signature. */
async function handleShopifyComplianceWebhook(req: Request): Promise<Response> {
  const rawBody = await req.text();
  const apiSecret = shopifyApiSecret();
  const hmacHeader = req.headers.get("x-shopify-hmac-sha256");
  if (!apiSecret || !verifyShopifyWebhookHmac(rawBody, hmacHeader, apiSecret)) {
    console.warn(`[shopify] compliance webhook signature rejected — topic=${req.headers.get("x-shopify-topic")}`);
    return new Response("invalid signature", { status: 401 });
  }

  const topic = req.headers.get("x-shopify-topic");
  let payload: any;
  try {
    payload = JSON.parse(rawBody);
  } catch (err) {
    console.error(`[shopify] compliance webhook payload parse failed — topic=${topic}`, err);
    return new Response("ok", { status: 200 });
  }

  switch (topic) {
    case "customers/data_request":
      handleShopifyCustomersDataRequest(payload);
      break;
    case "customers/redact":
      handleShopifyCustomersRedact(payload);
      break;
    case "shop/redact":
      handleShopifyShopRedact(payload);
      break;
    default:
      console.warn(`[shopify] compliance webhook unknown topic=${topic}`);
  }
  return new Response("ok", { status: 200 });
}

const server = Bun.serve({
  port: PORT,
  // The AI call assistant's socket (Twilio ConversationRelay).
  websocket: voice.relay.websocket,
  async fetch(req, server) {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;

    if (path === "/health") return json({ ok: true });
    if (voice.relay.upgrade(req, url, server)) return;

    // Sign-in and role/organisation checks for everything below.
    const auth = await authorize(req, url);
    if (!auth.ok) return auth.response;
    const { user, token } = auth;

    const authRes = await handleAuthRoutes(req, url, user, token);
    if (authRes) {
      // Someone may have just set themselves available: offer them a waiting caller now.
      if (path === "/api/auth/me" && method === "PATCH" && authRes.ok && user) void voice.queue.dispatch(user.orgId);
      return authRes;
    }

    const voiceRes = await voice.handle(req, url, user);
    if (voiceRes) return voiceRes;

    // Shopify's install/reinstall entry point: it redirects the merchant's
    // browser to the app's application_url (this bare root) with ?shop=&hmac=
    // when they add the app from the Shopify admin — no typed domain, Shopify
    // supplies it. We only know which org to resume into when this shop was
    // connected before; a store never linked to a Patina org has no self-serve
    // answer here yet (that's shopify.html's manual-entry field) — point the
    // merchant at a human instead of asking them to type anything.
    if (path === "/" && method === "GET" && url.searchParams.has("shop") && url.searchParams.has("hmac")) {
      const shop = url.searchParams.get("shop") ?? "";
      const apiSecret = shopifyApiSecret();
      if (!apiSecret || !verifyShopifyHmac(url.searchParams, apiSecret)) {
        return new Response("invalid request", { status: 401 });
      }
      let normalized: string;
      try {
        normalized = normalizeShopDomain(shop);
      } catch {
        return new Response("invalid shop domain", { status: 400 });
      }
      const existing = shopifyConnectionByDomain(normalized);
      if (existing) return redirect(shopifyConnectUrl(existing.org_id, normalized));
      return new Response(
        "This store isn't connected to a Patina organisation yet. Ask your Patina admin to connect it from the Shopify settings page in their console.",
        { status: 200, headers: { "content-type": "text/plain" } },
      );
    }

    // Public landing page for an OAuth completion with no Patina session —
    // see the "/" and "/api/integrations/shopify/callback" handlers above.
    if (path === "/shopify/connected" && method === "GET") {
      const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
      const shop = esc(url.searchParams.get("shop") ?? "your store");
      const error = url.searchParams.get("shopify_error");
      const body = error
        ? `<h1>Couldn't connect</h1><p>${esc(error)}</p>`
        : `<h1>${shop} is connected</h1><p>Sign in to your Patina organisation to manage it.</p>`;
      return new Response(
        `<!doctype html><html><head><meta charset="utf-8"><title>Shopify — Patina</title></head>` +
        `<body style="font:16px system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem">` +
        `${body}<p><a href="/login">Sign in to Patina</a></p></body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      );
    }

    // --- Pages ----------------------------------------------------------
    if (path === "/login") return page("login.html");
    if (path === "/" || path === "/settings" || path === "/console") return page("index.html");
    if (path === "/channels") return page("channels.html");
    if (path === "/agents") return page("agents.html");
    if (path === "/voice") return page("voice.html");
    if (path === "/inbox") return page("inbox.html");
    if (path === "/permissions") return page("permissions.html");
    if (path === "/shopify") return page("shopify.html");
    if (path === "/web/shell.css") return asset("shell.css");
    if (path === "/web/shell.js") return asset("shell.js");

    // --- Webhooks -------------------------------------------------------
    // One Meta endpoint serves Messenger, Instagram and WhatsApp; the parser
    // branches on payload.object.
    if (path === "/webhooks/meta") return handleWebhook("messenger", req, url);
    if (path === "/webhooks/line") return handleWebhook("line", req, url);
    if (path === "/webhooks/email") return handleWebhook("email", req, url);
    if (path === "/webhooks/twilio/whatsapp" && method === "POST") return handleTwilioWhatsappWebhook(req, url);
    if (path === "/webhooks/shopify/compliance" && method === "POST") return handleShopifyComplianceWebhook(req);

    // --- Organisations --------------------------------------------------
    if (path === "/api/orgs" && method === "GET") {
      // Operators see every organisation; everyone else only their own.
      return json(user?.role === "operator" ? listOrgs() : listOrgs().filter((o) => o.id === user?.orgId));
    }

    if (path === "/api/orgs" && method === "POST") {
      const b = await body<{ name?: string }>(req);
      if (!b?.name?.trim()) return json({ error: "name is required" }, 400);
      return json(createOrg(b.name.trim()), 201);
    }

    const orgMatch = path.match(/^\/api\/orgs\/([^/]+)$/);
    if (orgMatch) {
      const id = orgMatch[1]!;
      if (method === "PATCH") {
        const b = await body<{ name?: string }>(req);
        if (!b?.name?.trim()) return json({ error: "name is required" }, 400);
        renameOrg(id, b.name.trim());
        return json({ ok: true });
      }
      if (method === "DELETE") {
        if (listOrgs().length <= 1) return json({ error: "cannot delete the last organisation" }, 400);
        deleteOrg(id);
        return json({ ok: true });
      }
    }

    // --- App settings (the Meta app you own as the provider) -------------
    if (path === "/api/settings" && method === "GET") return json(maskedAppSettings());

    // Operator only (no access rule): spends a few tokens on the provider.
    if (path === "/api/ai/test" && method === "POST") return json(await ai.test());
    if (path === "/api/whatsapp/usage" && method === "GET") return json(whatsappUsage());

    if (path === "/api/settings" && method === "POST") {
      const b = await body<Record<string, string>>(req);
      if (!b) return json({ error: "invalid JSON body" }, 400);
      // Blank secret = leave unchanged.
      const patch: Record<string, string> = {};
      for (const f of APP_SETTING_FIELDS) {
        const v = b[f.key];
        if (v === undefined) continue;
        if (f.secret && v === "") continue;
        patch[f.key] = v.trim();
      }
      const invalid = invalidLimitSetting(patch);
      if (invalid) return json({ error: invalid }, 400);
      saveAppSettings(patch);
      return json({ ok: true });
    }

    // --- Gmail integration ----------------------------------------------
    if (path === "/api/integrations/gmail/connect" && method === "GET") {
      const orgId = url.searchParams.get("org");
      if (!orgId) return json({ error: "org query parameter is required" }, 400);
      try {
        return Response.redirect(gmailConnectUrl(orgId), 302);
      } catch (error: unknown) {
        return json({ error: error instanceof Error ? error.message : "could not start Gmail OAuth" }, 400);
      }
    }

    if (path === "/api/integrations/gmail/callback" && method === "GET") {
      const state = url.searchParams.get("state") ?? "";
      const orgId = state ? consumeGmailOAuthState(state) : null;
      if (!orgId) return json({ error: "invalid or expired OAuth state" }, 400);
      const destination = new URL("/inbox", url.origin);
      destination.searchParams.set("org", orgId);
      const oauthError = url.searchParams.get("error");
      if (oauthError) {
        destination.searchParams.set("gmail_error", oauthError);
        return Response.redirect(destination, 302);
      }
      const code = url.searchParams.get("code");
      if (!code) return json({ error: "Google did not return an authorization code" }, 400);
      try {
        await completeGmailOAuth(orgId, code);
        destination.searchParams.set("gmail", "connected");
      } catch (error: unknown) {
        destination.searchParams.set(
          "gmail_error",
          error instanceof Error ? error.message : "Gmail connection failed",
        );
      }
      return Response.redirect(destination, 302);
    }

    if (path === "/api/integrations/gmail/status" && method === "GET") {
      const orgId = url.searchParams.get("org");
      if (!orgId) return json({ error: "org query parameter is required" }, 400);
      return json(gmailConnectionStatus(orgId));
    }

    if (path === "/api/integrations/gmail/disconnect" && method === "POST") {
      const b = await body<{ orgId?: string }>(req);
      if (!b?.orgId) return json({ error: "orgId is required" }, 400);
      try {
        await disconnectGmail(b.orgId);
        return json({ ok: true });
      } catch (error: unknown) {
        return json({ error: error instanceof Error ? error.message : "Gmail logout failed" }, 400);
      }
    }

    if (path === "/api/integrations/gmail/messages" && method === "GET") {
      const orgId = url.searchParams.get("org");
      if (!orgId) return json({ error: "org query parameter is required" }, 400);
      try {
        return json(await syncGmailInbox(orgId));
      } catch (error: unknown) {
        return json({ error: error instanceof Error ? error.message : "Gmail inbox sync failed" }, 502);
      }
    }

    const gmailAttachmentMatch = path.match(/^\/api\/integrations\/gmail\/attachments\/([^/]+)\/([^/]+)$/);
    if (gmailAttachmentMatch && method === "GET") {
      const orgId = url.searchParams.get("org");
      if (!orgId) return json({ error: "org query parameter is required" }, 400);
      try {
        const attachment = await downloadGmailAttachment(
          orgId,
          decodeURIComponent(gmailAttachmentMatch[1]!),
          decodeURIComponent(gmailAttachmentMatch[2]!),
          url.searchParams.get("name") ?? undefined,
        );
        const previewable = new Set([
          "image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp",
          "application/pdf",
        ]).has(attachment.mimeType.toLowerCase());
        const disposition = url.searchParams.get("inline") === "1" && previewable
          ? "inline"
          : "attachment";
        return new Response(attachment.bytes, {
          headers: {
            "content-type": attachment.mimeType,
            "content-disposition": `${disposition}; filename*=UTF-8''${encodeURIComponent(attachment.filename)}`,
            "cache-control": "private, no-store",
            "x-content-type-options": "nosniff",
          },
        });
      } catch (error: unknown) {
        return json({ error: error instanceof Error ? error.message : "attachment download failed" }, 404);
      }
    }

    if (path === "/api/integrations/gmail/send" && method === "POST") {
      const b = await body<{
        orgId?: string; to?: string; subject?: string; bodyText?: string; attachments?: Attachment[];
      }>(req);
      if (!b?.orgId || !b.to?.trim() || !b.subject?.trim() || (!b.bodyText?.trim() && !b.attachments?.length)) {
        return json({ error: "orgId, to, subject, and a message or attachment are required" }, 400);
      }
      const status = gmailConnectionStatus(b.orgId);
      if (!status.connected || !status.accountId) return json({ error: "Gmail is not connected" }, 400);
      const result = await startConversation({
        accountId: status.accountId,
        to: b.to,
        subject: b.subject,
        text: b.bodyText ?? "",
        attachments: b.attachments,
      });
      return json(result, result.ok ? 201 : 400);
    }

    // --- Outlook integration --------------------------------------------
    if (path === "/api/integrations/outlook/connect" && method === "GET") {
      const orgId = url.searchParams.get("org");
      if (!orgId) return json({ error: "org query parameter is required" }, 400);
      try {
        return Response.redirect(outlookConnectUrl(orgId), 302);
      } catch (error: unknown) {
        return json({ error: error instanceof Error ? error.message : "could not start Outlook OAuth" }, 400);
      }
    }

    if (path === "/api/integrations/outlook/callback" && method === "GET") {
      const state = url.searchParams.get("state") ?? "";
      const orgId = state ? consumeOutlookOAuthState(state) : null;
      if (!orgId) return json({ error: "invalid or expired OAuth state" }, 400);
      const destination = new URL("/inbox", url.origin);
      destination.searchParams.set("org", orgId);
      const oauthError = url.searchParams.get("error");
      if (oauthError) {
        destination.searchParams.set(
          "outlook_error",
          url.searchParams.get("error_description") || oauthError,
        );
        return Response.redirect(destination, 302);
      }
      const code = url.searchParams.get("code");
      if (!code) return json({ error: "Microsoft did not return an authorization code" }, 400);
      try {
        await completeOutlookOAuth(orgId, code);
        destination.searchParams.set("outlook", "connected");
      } catch (error: unknown) {
        destination.searchParams.set(
          "outlook_error",
          error instanceof Error ? error.message : "Outlook connection failed",
        );
      }
      return Response.redirect(destination, 302);
    }

    if (path === "/api/integrations/outlook/status" && method === "GET") {
      const orgId = url.searchParams.get("org");
      if (!orgId) return json({ error: "org query parameter is required" }, 400);
      return json(outlookConnectionStatus(orgId));
    }

    if (path === "/api/integrations/outlook/messages" && method === "GET") {
      const orgId = url.searchParams.get("org");
      if (!orgId) return json({ error: "org query parameter is required" }, 400);
      try {
        return json(await syncOutlookInbox(orgId));
      } catch (error: unknown) {
        return json({ error: error instanceof Error ? error.message : "Outlook inbox sync failed" }, 502);
      }
    }

    const outlookAttachmentMatch = path.match(/^\/api\/integrations\/outlook\/attachments\/([^/]+)\/([^/]+)$/);
    if (outlookAttachmentMatch && method === "GET") {
      const orgId = url.searchParams.get("org");
      if (!orgId) return json({ error: "org query parameter is required" }, 400);
      try {
        const attachment = await downloadOutlookAttachment(
          orgId,
          decodeURIComponent(outlookAttachmentMatch[1]!),
          decodeURIComponent(outlookAttachmentMatch[2]!),
        );
        const previewable = new Set([
          "image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp",
          "application/pdf",
        ]).has(attachment.mimeType.toLowerCase());
        const disposition = url.searchParams.get("inline") === "1" && previewable
          ? "inline"
          : "attachment";
        return new Response(attachment.bytes, {
          headers: {
            "content-type": attachment.mimeType,
            "content-disposition": `${disposition}; filename*=UTF-8''${encodeURIComponent(attachment.filename)}`,
            "cache-control": "private, no-store",
            "x-content-type-options": "nosniff",
          },
        });
      } catch (error: unknown) {
        return json({ error: error instanceof Error ? error.message : "attachment download failed" }, 404);
      }
    }

    if (path === "/api/integrations/outlook/disconnect" && method === "POST") {
      const b = await body<{ orgId?: string }>(req);
      if (!b?.orgId) return json({ error: "orgId is required" }, 400);
      try {
        disconnectOutlook(b.orgId);
        return json({ ok: true });
      } catch (error: unknown) {
        return json({ error: error instanceof Error ? error.message : "Outlook disconnect failed" }, 400);
      }
    }

    if (path === "/api/integrations/email/send" && method === "POST") {
      const b = await body<{
        orgId?: string; accountId?: string; to?: string; subject?: string;
        bodyText?: string; attachments?: Attachment[];
      }>(req);
      if (!b?.orgId || !b.accountId || !b.to?.trim() || !b.subject?.trim()
          || (!b.bodyText?.trim() && !b.attachments?.length)) {
        return json({ error: "orgId, accountId, to, subject, and a message or attachment are required" }, 400);
      }
      const account = getAccount(b.accountId);
      if (!account || account.orgId !== b.orgId || account.channelType !== "email") {
        return json({ error: "email account not found for this organisation" }, 404);
      }
      if (!["gmail", "outlook"].includes(account.credentials.provider)
          || !(account.credentials.refreshToken || account.credentials.accessToken)) {
        return json({ error: "selected email account is not connected" }, 400);
      }
      const result = await startConversation({
        accountId: account.id,
        to: b.to,
        subject: b.subject,
        text: b.bodyText ?? "",
        attachments: b.attachments,
      });
      return json(result, result.ok ? 201 : 400);
    }

    // --- Shopify integration ----------------------------------------------
    if (path === "/api/integrations/shopify/status" && method === "GET") {
      const orgId = url.searchParams.get("org");
      if (!orgId) return json({ error: "org query parameter is required" }, 400);
      return json(shopifyConnectionStatus(orgId));
    }

    if (path === "/api/integrations/shopify/connect" && method === "GET") {
      const orgId = url.searchParams.get("org");
      const shop = url.searchParams.get("shop");
      if (!orgId || !shop) return json({ error: "org and shop query parameters are required" }, 400);
      try {
        return Response.redirect(shopifyConnectUrl(orgId, shop), 302);
      } catch (error: unknown) {
        return json({ error: error instanceof Error ? error.message : "could not start Shopify OAuth" }, 400);
      }
    }

    if (path === "/api/integrations/shopify/callback" && method === "GET") {
      // Who lands here varies: an admin already signed into the console
      // (the self-serve "Connect with Shopify" flow) can go straight back to
      // /shopify, which requires that same session. A merchant arriving via
      // Shopify's own install/reinstall redirect (src/index.ts's "/" handler
      // above) has no Patina session at all — /shopify would just bounce them
      // into a login wall, so they get a public confirmation page instead.
      const signedIn = Boolean(userForToken(sessionToken(req)));
      const destination = new URL(signedIn ? "/shopify" : "/shopify/connected", url.origin);
      const oauthError = url.searchParams.get("error");
      if (oauthError) {
        destination.searchParams.set("shopify_error", oauthError);
        return Response.redirect(destination, 302);
      }
      try {
        const r = await completeShopifyOAuth(url.searchParams.get("state") ?? "", url.searchParams);
        destination.searchParams.set("shop", r.shopDomain);
        if (signedIn) destination.searchParams.set("org", r.orgId);
        destination.searchParams.set("shopify", "connected");
      } catch (error: unknown) {
        destination.searchParams.set(
          "shopify_error",
          error instanceof Error ? error.message : "Shopify connection failed",
        );
      }
      return Response.redirect(destination, 302);
    }

    if (path === "/api/integrations/shopify/disconnect" && method === "POST") {
      const b = await body<{ orgId?: string }>(req);
      if (!b?.orgId) return json({ error: "orgId is required" }, 400);
      try {
        disconnectShopify(b.orgId);
        return json({ ok: true });
      } catch (error: unknown) {
        return json({ error: error instanceof Error ? error.message : "Shopify disconnect failed" }, 400);
      }
    }

    const SHOPIFY_RESOURCES: Record<string, (orgId: string) => Promise<unknown>> = {
      products: listShopifyProducts,
      inventory: listShopifyInventory,
      orders: listShopifyOrders,
      customers: listShopifyCustomers,
      content: listShopifyContent,
      policies: listShopifyPolicies,
      discounts: listShopifyDiscounts,
      blogPosts: listShopifyBlogPosts,
      catalog: listShopifyCatalog,
    };
    const shopifyResourceMatch = path.match(/^\/api\/integrations\/shopify\/(products|inventory|orders|customers|content|policies|discounts|blogPosts|catalog)$/);
    if (shopifyResourceMatch && method === "GET") {
      const orgId = url.searchParams.get("org");
      if (!orgId) return json({ error: "org query parameter is required" }, 400);
      try {
        const items = await SHOPIFY_RESOURCES[shopifyResourceMatch[1]!]!(orgId);
        return json({ items });
      } catch (error: unknown) {
        return json({ error: error instanceof Error ? error.message : "Shopify request failed" }, 502);
      }
    }

    // --- Channel accounts ------------------------------------------------
    if (path === "/api/channels" && method === "GET") {
      const orgId = url.searchParams.get("org");
      const accounts = listAccounts(orgId ?? undefined).map(maskAccount);
      return json({
        accounts,
        catalogue: CHANNELS.map((c) => ({
          channelType: c,
          capabilities: connectorFor(c).capabilities(),
          fields: connectorFor(c).credentialFields(),
        })),
      });
    }

    if (path === "/api/channels" && method === "POST") {
      const b = await body<any>(req);
      if (!b) return json({ error: "invalid JSON body" }, 400);
      if (!b.orgId || !b.channelType || !b.externalId?.trim()) {
        return json({ error: "orgId, channelType and externalId are required" }, 400);
      }
      const existing = b.id ? getAccount(b.id) : null;
      try {
        const saved = upsertAccount({
          id: b.id,
          orgId: b.orgId,
          channelType: b.channelType,
          credentialSource: b.credentialSource ?? "byo_keys",
          externalId: String(b.externalId).trim(),
          displayName: b.displayName?.trim() || b.channelType,
          status: "pending",
          credentials: mergeCredentials(existing?.credentials ?? {}, b.credentials ?? {}, b.channelType),
        });
        // A Twilio sender stays pending until Twilio says ONLINE.
        if (saved.credentials.twilioSenderSid && saved.credentials.twilioSenderStatus !== "ONLINE") {
          updateAccountConnection(saved.id, saved.credentials, "pending");
          return json(maskAccount({ ...saved, status: "pending" }));
        }
        return json(maskAccount(saved));
      } catch (err: any) {
        if (String(err?.message).includes("UNIQUE")) {
          return json({ error: `that ${b.channelType} id is already connected to another organisation` }, 409);
        }
        throw err;
      }
    }

    const chanMatch = path.match(/^\/api\/channels\/([^/]+)$/);
    if (chanMatch && method === "DELETE") {
      deleteAccount(chanMatch[1]!);
      return json({ ok: true });
    }

    // --- WhatsApp senders via Twilio Senders API --------------------------
    // Register numbers without the Twilio Console. See
    // docs/whatsapp-channel/twilio-senders-api.md.
    if (path === "/api/whatsapp/twilio/senders" && method === "GET") {
      const r = await twilioSenders.listSenders(
        Number(url.searchParams.get("pageSize")) || 50, url.searchParams.get("pageToken") ?? undefined,
      );
      return r.ok ? json(r.sender) : json({ error: r.error, code: r.code }, r.status);
    }

    if (path === "/api/whatsapp/twilio/senders" && method === "POST") {
      const b = await body<any>(req);
      if (!b) return json({ error: "invalid JSON body" }, 400);
      // Point incoming messages at us unless the caller says otherwise.
      const proto = req.headers.get("x-forwarded-proto") ?? url.protocol.replace(":", "");
      const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? url.host;
      const webhook = b.webhook ?? { callback_url: `${proto}://${host}/webhooks/twilio/whatsapp`, callback_method: "POST" };

      // Refuse before calling Twilio if the number belongs to another org.
      const number = twilioSenders.toE164(String(b.number ?? ""));
      const existing = b.orgId ? accountByExternal("whatsapp", number) : null;
      if (existing && existing.orgId !== b.orgId) {
        return json({ error: "that number is already connected to another organisation" }, 409);
      }

      const r = await twilioSenders.createSender({
        number, profile: b.profile, verificationMethod: b.verificationMethod, webhook,
      });
      if (!r.ok) return json({ error: r.error, code: r.code }, r.status);

      // Optional: connect it to an organisation in the same call.
      let account = null;
      if (b.orgId) {
        try {
          const saved = upsertAccount({
            id: existing?.id,
            orgId: b.orgId,
            channelType: "whatsapp",
            credentialSource: "byo_keys",
            externalId: twilioSenders.senderNumber(r.sender),
            displayName: b.displayName?.trim() || `${b.profile?.name ?? "WhatsApp"} (Twilio)`,
            status: "pending",
            credentials: {
              ...existing?.credentials, provider: "twilio", twilioSenderSid: r.sender.sid,
              twilioVerification: b.verificationMethod === "voice" ? "voice" : "sms",
            },
          });
          account = maskAccount(syncSenderAccount(r.sender) ?? saved);
        } catch (err: any) {
          return json({ sender: r.sender, error: `sender created, but connecting it failed: ${err?.message}` }, 409);
        }
      }
      return json({ sender: r.sender, account }, 201);
    }

    const senderMatch = path.match(/^\/api\/whatsapp\/twilio\/senders\/(XE[0-9a-fA-F]{32})(\/verify)?$/);
    if (senderMatch) {
      const sid = senderMatch[1]!;
      // Every read or verify also refreshes the linked channel account.
      const reply = (r: Awaited<ReturnType<typeof twilioSenders.getSender>>) => {
        if (!r.ok) return json({ error: r.error, code: r.code }, r.status);
        const account = syncSenderAccount(r.sender);
        return json({ sender: r.sender, account: account ? maskAccount(account) : null });
      };
      if (senderMatch[2]) {
        if (method !== "POST") return json({ error: "method not allowed" }, 405);
        const b = await body<{ code?: string }>(req);
        return reply(await twilioSenders.verifySender(sid, b?.code ?? ""));
      }
      if (method === "GET") return reply(await twilioSenders.getSender(sid));
      if (method === "POST") {
        const b = await body<any>(req);
        if (!b) return json({ error: "invalid JSON body" }, 400);
        return reply(await twilioSenders.updateSender(sid, { profile: b.profile, webhook: b.webhook }));
      }
      if (method === "DELETE") {
        const r = await twilioSenders.deleteSender(sid);
        return r.ok ? json({ ok: true }) : json({ error: r.error, code: r.code }, r.status);
      }
    }

    // --- Facebook Login (Messenger + Instagram) ---------------------------
    if (path === "/api/integrations/facebook/status" && method === "GET") {
      return json({ configured: facebookConfigured(), configId: Boolean(appSetting("meta_login_config_id")) });
    }

    if (path === "/api/integrations/facebook/connect" && method === "GET") {
      const orgId = url.searchParams.get("org") ?? "";
      const channel = url.searchParams.get("channel") as FacebookChannel;
      if (!orgId || !FACEBOOK_CHANNELS.includes(channel)) {
        return json({ error: "org and channel (messenger|instagram) are required" }, 400);
      }
      if (!facebookConfigured()) return json({ error: "Meta App ID and App Secret are not set in Settings" }, 400);
      return redirect(facebookLoginUrl(orgId, channel, facebookRedirectUri(req, url)));
    }

    if (path === "/api/integrations/facebook/callback" && method === "GET") {
      const r = await completeFacebookLogin(url.searchParams);
      const back = new URLSearchParams();
      if (r.orgId) back.set("org", r.orgId);
      if (r.channel) back.set("channel", r.channel);
      if (r.ok) back.set("fb", r.session!);
      else back.set("fb_error", r.error ?? "Facebook login failed");
      return redirect(`/channels?${back}`);
    }

    if (path === "/api/integrations/facebook/pages" && method === "GET") {
      const pages = facebookPages(url.searchParams.get("session") ?? "", url.searchParams.get("org") ?? "");
      return pages ? json(pages) : json({ error: "Login expired — please connect with Facebook again." }, 404);
    }

    if (path === "/api/integrations/facebook/pages" && method === "POST") {
      const b = await body<{ session?: string; orgId?: string; pageId?: string; channel?: FacebookChannel }>(req);
      if (!b?.session || !b.orgId || !b.pageId || !FACEBOOK_CHANNELS.includes(b.channel!)) {
        return json({ error: "session, orgId, pageId and channel are required" }, 400);
      }
      const r = await connectFacebookPage({ session: b.session, orgId: b.orgId, pageId: b.pageId, channel: b.channel! });
      return r.ok ? json(maskAccount(r.account!)) : json({ error: `${r.step}: ${r.error}` }, 400);
    }

    // --- Inbox -----------------------------------------------------------
    if (path === "/api/conversations" && method === "GET") {
      const orgId = url.searchParams.get("org");
      if (!orgId) return json({ error: "org query parameter is required" }, 400);
      return json(inbox(orgId));
    }

    if (path === "/api/conversations" && method === "POST") {
      const b = await body<any>(req);
      if (!b) return json({ error: "invalid JSON body" }, 400);
      const res = await startConversation({
        accountId: b.accountId, to: b.to, name: b.name, subject: b.subject, text: b.text,
      });
      return json(res, res.ok ? 201 : 400);
    }

    const replyMatch = path.match(/^\/api\/conversations\/([^/]+)\/reply$/);
    if (replyMatch && method === "POST") {
      const b = await body<{ text?: string; attachments?: Attachment[] }>(req);
      if (!b || (!b.text?.trim() && !b.attachments?.length)) return json({ error: "text or an attachment is required" }, 400);
      const res = await reply(replyMatch[1]!, b.text ?? "", b.attachments);
      return json(res, res.ok ? 200 : 400);
    }

    return new Response("not found", { status: 404 });
  },
});

console.log(`omnichannel concept listening on http://localhost:${server.port}`);
console.log(`  console  → http://localhost:${server.port}/`);
console.log(`  inbox    → http://localhost:${server.port}/inbox`);
console.log(`  webhooks → /webhooks/meta  /webhooks/line  /webhooks/email  /webhooks/twilio/whatsapp  /webhooks/shopify/compliance`);
