import { handoff, requireReceiver } from "./handoff.js";
import { sha256 } from "./pair-code.js";
import { McpServer } from "@modelcontextprotocol/server";
import { SkillsExtension, memorySkillFiles } from "@modelcontextprotocol/server/ext/skills";
import { skillFiles } from "./generated-skills.js";
import { stageSiteDoc } from "./drafts.js";
import { z } from "zod";
import { aiOperation, aiNode, styles, editContext, requestId } from "./schemas.js";

const skillCatalog = await SkillsExtension.load(memorySkillFiles(skillFiles), { strict: true });

function textResult(value, isError = false) {
  return { isError, content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] };
}

async function grantCall(env, grantId, action, args = {}) {
  const response = await env.PAIRINGS.getByName("global").fetch("https://internal/grant/" + action, {
    method: "POST", body: JSON.stringify({ grantId, ...args }),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || "Site grant unavailable");
  return body;
}

function editorUrl(status, siteId) {
  try {
    const origin = new URL(status?.origin);
    if ((origin.protocol !== "https:" && origin.protocol !== "http:") ||
        origin.pathname !== "/" || origin.search || origin.hash) return null;
    return new URL("/sites/" + encodeURIComponent(siteId), origin).toString();
  } catch { return null; }
}

function openEditorInstruction(site, status) {
  const url = editorUrl(status, site.siteId);
  const name = JSON.stringify(site.siteName);
  return "The Tsumu editor for " + name + " is not connected. Ask the user to open " +
    (url || "the selected site's Tsumu editor") +
    " in the browser that authorized this site, and retry once it is open. " +
    "Do not claim that the operation was completed.";
}

async function execute(env, grantId, action, args = {}) {
  const selected = await grantCall(env, grantId, "resolve");
  const room = env.BROWSER_SESSIONS.getByName(selected.sessionId);
  const infoResponse = await room.fetch("https://internal/info", {
    method: "POST", body: "{}",
  });
  if (!infoResponse.ok) throw new Error("Selected site's authorization has expired or been revoked. Ask the user to authorize it again.");
  const info = await infoResponse.json();
  if (info.siteId !== selected.siteId) throw new Error("Site authorization mismatch");
  if (!info.connected) throw new Error(openEditorInstruction(selected, info));
  const response = await room.fetch("https://internal/call", {
    method: "POST",
    body: JSON.stringify({ action, args }),
  });
  let body;
  try { body = await response.json(); } catch { throw new Error("Invalid bridge response"); }
  if (!response.ok) {
    if (response.status === 503 && /disconnected/i.test(body.error || "")) {
      throw new Error(openEditorInstruction(selected, info));
    }
    throw new Error(body.error || "Tsumu bridge unavailable");
  }
  return body.result;
}

export function createServer(env, grantId, { draftOnly = false, editorOrigin, receiverKey } = {}) {
  const publicRef = async id => "site-" + (await sha256(grantId + ":" + id)).slice(0, 24);
  const server = new McpServer({ name: "tsumu", version: "0.1.0" });
  skillCatalog.attach(server);
  const tool = (name, title, description, inputSchema, action, transform = args => args) => {
    // Safety metadata is used by AI clients and public-directory review.
    const readOnlyHint = ["list_sites", "list_pages", "get_page", "get_element"].includes(name);
    const destructiveHint = ["apply_operations", "set_text", "set_style"].includes(name);
    const annotations = { title, readOnlyHint, destructiveHint, openWorldHint: false };
    server.registerTool(name, { description, inputSchema, annotations }, async (args) => {
      try { return textResult(await execute(env, grantId, action, transform(args))); }
      catch (error) { return textResult(error instanceof Error ? error.message : "Operation failed", true); }
    });
  };

  if (!draftOnly) {
  server.registerTool("list_sites", {
    description: "List only explicitly authorized sites. If connected is false, ask the user to open the provided openUrl in the browser that authorized the site before trying to read or edit it. Do not attempt to open browser tabs yourself.",
    inputSchema: z.strictObject({}),
    annotations: { title: "List authorized sites", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async () => {
    try {
      const grant = await grantCall(env, grantId, "list");
      const sites = (await Promise.all(grant.sites.map(async site => {
        const room = env.BROWSER_SESSIONS.getByName(site.sessionId);
        const status = await room.fetch("https://internal/info", { method: "POST", body: "{}" })
          .then(async res => res.ok ? res.json() : null).catch(() => null);
        // An OAuth client must not retain visibility of sites whose browser
        // permission has been revoked or has exceeded its idle expiry.
        if (!status || status.siteId !== site.siteId) return null;
        return { id: site.siteId, siteRef: await publicRef(site.sessionId), name: site.siteName,
          canEdit: site.canEdit && status.canEdit === true,
          connected: status.connected === true, openUrl: editorUrl(status, site.siteId), selected: site.sessionId === grant.activeSiteRef };
      }))).filter(Boolean);
      const selected = sites.find(site => site.selected);
      return textResult({
        sites, activeSiteId: selected?.id ?? null, activeSiteRef: selected?.siteRef ?? null,
      });
    } catch (error) {
      return textResult(error instanceof Error ? error.message : "Cannot list sites", true);
    }
  });
  server.registerTool("select_site", {
    description: "Select an explicitly authorized site from list_sites. Supply siteId when unique, or siteRef to disambiguate identical IDs. If connected is false, ask the user to open openUrl in their browser before editing.",
    inputSchema: z.strictObject({
      siteId: z.string().min(1).max(100).optional(),
      siteRef: z.string().regex(/^site-[a-f0-9]{24}$/).optional(),
    }).refine(({ siteId, siteRef }) => (siteId === undefined) !== (siteRef === undefined), {
      message: "Specify exactly one of siteId or siteRef",
    }),
    annotations: { title: "Select authorized site", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, async ({ siteId, siteRef }) => {
    try {
      const grant = await grantCall(env, grantId, "list");
      const refs = await Promise.all(grant.sites.map(site => publicRef(site.sessionId)));
      const matches = grant.sites.filter((site, index) =>
        siteRef !== undefined ? refs[index] === siteRef : site.siteId === siteId
      );
      if (matches.length === 0) throw new Error("Site not authorized");
      if (matches.length > 1) throw new Error("Site ID is ambiguous; choose its siteRef from list_sites");
      const room = env.BROWSER_SESSIONS.getByName(matches[0].sessionId);
      const statusResponse = await room.fetch("https://internal/info", {
        method: "POST", body: "{}",
      });
      if (!statusResponse.ok) throw new Error("Site authorization expired or was revoked");
      const status = await statusResponse.json();
      if (status.siteId !== matches[0].siteId) throw new Error("Site authorization does not match");
      const result = await grantCall(env, grantId, "select",
        { siteRef: matches[0].sessionId });
      return textResult({
        activeSiteId: result.activeSiteId, activeSiteRef: await publicRef(matches[0].sessionId), connected: status.connected === true,
        openUrl: editorUrl(status, matches[0].siteId),
        ...(!status.connected ? { instruction: openEditorInstruction(matches[0], status) } : {}),
      });
    } catch (error) {
      return textResult(error instanceof Error ? error.message : "Cannot select site", true);
    }
  });
  server.registerTool("request_site_access", {
    description: "Generate a short-lived approval link so the user can explicitly add another official Tsumu site to the authorized list. Never use this to infer access to unapproved sites. The user must open the link in the browser used for OAuth and approve the site in Tsumu.",
    inputSchema: z.strictObject({}),
    annotations: { title: "Request access to another site", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, async () => {
    try {
      requireReceiver(receiverKey);
      const invitation = await grantCall(env, grantId, "invite");
      return textResult({ approvalUrl: await handoff(env, receiverKey, "https://tsumu.ebii.net/mcp/choose#invite=" +
        encodeURIComponent(grantId + "." + invitation.ticket), invitation.expiresAt), expiresAt: invitation.expiresAt });
    } catch (error) { return textResult(error instanceof Error ? error.message : "Cannot request access", true); }
  });
  tool("list_pages", "List pages", "Returns pages and IDs of the currently paired site.",
    z.object({}), "list_pages");
  tool("get_page", "Get page",
    "Returns a page's editable document, element IDs, and current revision.",
    z.object({ pageId: z.string().min(1).max(100) }), "get_page");
  tool("get_element", "Get element", "Returns one element's text, styles, and children by ID.",
    z.object({ elementId: z.string().min(1).max(100) }), "get_element");

  tool("create_site", "Create site",
    "Creates a new browser-stored Tsumu site without overwriting the currently paired site. Available only on browser-only Tsumu instances, not server storage. Returns a new site URL. Access to the new site requires a separate MCP pairing in the same browser. requestId is a unique creation idempotency key shared by retries of the same request.",
    z.strictObject({ name: z.string().trim().min(1).max(100), requestId }),
    "create_site");
  tool("create_page", "Create page",
    "Creates a named page in the currently paired Tsumu site and returns its generated pageId and slug. Saving is verified. No revision is required. requestId is a unique creation idempotency key shared by retries of the same request.",
    z.strictObject({ name: z.string().trim().min(1).max(100), requestId }),
    "create_page");

  tool("apply_operations", "Apply page edits",
    "Applies 1-100 Tsumu AiOp edits to one page in a single undoable step. Each operation has an op discriminator. Inputs include pageId, target element IDs, expectedRevision, and a unique requestId idempotency key. A stale revision produces a conflict. A timeout may leave the outcome uncertain.",
    z.strictObject({ ...editContext, operations: z.array(aiOperation).min(1).max(100) }),
    "apply_operations");

  tool("set_text", "Set element text",
    "Changes an existing element's text and optional heading level. Inputs include pageId, elementId, expectedRevision, and a unique requestId idempotency key. A stale revision produces a conflict.",
    z.strictObject({ ...editContext, elementId: z.string().min(1).max(100), text: z.string().max(200000), level: z.number().int().min(0).max(6).optional() }),
    "apply_operations",
    ({ elementId, text, level, ...args }) => ({
      ...args, operations: [{ op: "set_text", id: elementId, text, ...(level === undefined ? {} : { level }) }],
    }));
  tool("set_style", "Set element styles",
    "Updates CSS properties on an existing element, with optional breakpoint and interaction state. Inputs include pageId, elementId, expectedRevision, and a unique requestId idempotency key. A stale revision produces a conflict.",
    z.strictObject({ ...editContext, elementId: z.string().min(1).max(100), styles, breakpoint: z.string().max(100).optional(), state: z.enum(["default", "hover", "active", "focus"]).optional() }),
    "apply_operations",
    ({ elementId, styles, breakpoint, state, ...args }) => ({
      ...args, operations: [{ op: "set_style", id: elementId, styles, ...(breakpoint ? { breakpoint } : {}), ...(state ? { state } : {}) }],
    }));
  tool("insert_element", "Insert element",
    "Adds a new Tsumu element with optional nested children to a page. The node includes its type, such as box, text, heading, image, or button. The parent value 'page' denotes the page root. Inputs include expectedRevision and a unique requestId idempotency key, with optional placement fields. A stale revision produces a conflict.",
    z.strictObject({ ...editContext, node: aiNode, parent: z.string().min(1).max(100).optional(), index: z.number().int().min(0).max(100000).optional(), before: z.string().max(100).optional(), after: z.string().max(100).optional() }),
    "apply_operations",
    ({ node, parent, index, before, after, ...args }) => ({
      ...args, operations: [{
        op: "insert", node, ...(parent ? { parent } : {}), ...(index !== undefined ? { index } : {}),
        ...(before ? { before } : {}), ...(after ? { after } : {}),
      }],
    }));
  }
  server.registerTool("get_site_doc_spec", {
    description: "Read-only reference for editable Tsumu SiteDoc documents. Returns an authoring guide and a valid styled example with native node types and responsive style shapes.",
    inputSchema: z.strictObject({}),
    annotations: { title: "Get SiteDoc specification", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async () => textResult({
    guide: skillFiles["tsumu-build-site/references/site-doc.md"],
    example: JSON.parse(skillFiles["tsumu-build-site/references/minimal-site.json"]),
  }));
  server.registerTool("stage_site_doc", {
    description: "Temporarily stores a complete editable SiteDoc for importing as a separate new Tsumu site. Returns importUrl, expiresAt, sizeBytes, and siteName. The importUrl is a private link that only works in the browser used for OAuth and contains no credentials. Opening it in Tsumu imports the document; deletion is confirmed only after the new site is saved. This does not edit the currently paired site or publish a site. Input uses schemaVersion 1 with pages, pageOrder, nodes, assets, and styles.base.default for native CSS. Script element targets must be HTML attrId values (not SiteDoc node IDs), or @self in element scripts; unresolved targets are rejected. Maximum 12 MiB; one-hour lifetime.",
    inputSchema: z.strictObject({
      doc: z.record(z.string(), z.unknown()),
    }),
    annotations: { title: "Stage new site document", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, async ({ doc }) => {
    try {
      requireReceiver(receiverKey);
      const { importUrl, expiresAt, sizeBytes, siteName } = await stageSiteDoc(env, grantId, doc, editorOrigin);
      return textResult({ importUrl: await handoff(env, receiverKey, importUrl, expiresAt), expiresAt, sizeBytes, siteName });
    }
    catch (error) { return textResult(error instanceof Error ? error.message : "Unable to stage site", true); }
  });
  return server;
}
