import fs from "node:fs";
import path from "node:path";
import sanitizeHtml from "sanitize-html";
import type {DownloadedAttachment} from "./types.js";

const API_BASE = "https://mail.infomaniak.com/api";
const MANAGER_API_V1_BASE = "https://api.infomaniak.com/1";
const MAX_ATTACHMENT_SIZE = 25 * 1024 * 1024;

export type BodyFormat = "text" | "html";

// Allowlist for HTML email bodies: layout, text formatting, tables, images and
// links are kept; scripts, forms, embeds, event handlers and non-web URL
// schemes are dropped.
const EMAIL_HTML_OPTIONS: sanitizeHtml.IOptions = {
    allowedTags: [
        "a", "abbr", "b", "blockquote", "br", "caption", "center", "code", "col", "colgroup",
        "dd", "del", "div", "dl", "dt", "em", "font", "h1", "h2", "h3", "h4", "h5", "h6",
        "hr", "i", "img", "ins", "li", "mark", "ol", "p", "pre", "q", "s", "small", "span",
        "strike", "strong", "sub", "sup", "table", "tbody", "td", "tfoot", "th", "thead",
        "tr", "u", "ul",
    ],
    allowedAttributes: {
        "*": ["style", "align", "valign", "width", "height", "dir", "lang", "title"],
        a: ["href", "name", "target", "rel"],
        img: ["src", "alt", "border"],
        table: ["border", "cellpadding", "cellspacing", "bgcolor"],
        td: ["colspan", "rowspan", "bgcolor", "nowrap"],
        th: ["colspan", "rowspan", "bgcolor", "nowrap", "scope"],
        tr: ["bgcolor"],
        col: ["span"],
        colgroup: ["span"],
        font: ["color", "face", "size"],
        ol: ["start", "type"],
    },
    allowedSchemes: ["http", "https", "mailto", "tel"],
    allowedSchemesByTag: { img: ["http", "https", "cid", "data"] },
    allowProtocolRelative: false,
    nonTextTags: ["script", "style", "textarea", "option", "noscript", "title", "head"],
    transformTags: {
        // Keep the document-level styling (background, padding) of full HTML documents.
        body: "div",
        a: (tagName, attribs) => ({
            tagName,
            attribs: attribs.target ? { ...attribs, rel: "noopener noreferrer" } : attribs,
        }),
        img: (tagName, attribs) => {
            const src = attribs.src ?? "";
            if (/^data:/i.test(src) && !SAFE_DATA_IMAGE.test(src)) {
                const { src: _dropped, ...rest } = attribs;
                return { tagName, attribs: rest };
            }
            return { tagName, attribs };
        },
        "*": (tagName, attribs) => {
            if (attribs.style === undefined) {
                return { tagName, attribs };
            }
            const style = sanitizeInlineStyle(attribs.style);
            const { style: _dropped, ...rest } = attribs;
            return { tagName, attribs: style ? { ...rest, style } : rest };
        },
    },
};

const SAFE_DATA_IMAGE = /^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i;

// Inline CSS cannot run scripts in mail clients, but url() loads remote content
// (tracking, spoofed images) and position lets a message overlay the client UI.
// Escapes and comments are dropped too, as they can hide those keywords.
const UNSAFE_CSS = /url\s*\(|image-set\s*\(|expression\s*\(|javascript:|behavior\s*:|-moz-binding|@import|\\|\/\*/i;
const UNSAFE_CSS_PROPERTIES = new Set(["position", "behavior", "-moz-binding"]);

function sanitizeInlineStyle(style: string): string {
    return style
        .split(";")
        .map((declaration) => declaration.trim())
        .filter((declaration) => {
            const property = declaration.split(":", 1)[0].trim().toLowerCase();
            return declaration.includes(":")
                && !UNSAFE_CSS.test(declaration)
                && !UNSAFE_CSS_PROPERTIES.has(property);
        })
        .join(";");
}

export class MailClient {
    private readonly headers: { Authorization: string; "Content-Type": string };
    private mailboxUuid: string | null = null;
    // null = not fetched yet; [] = fetched but no mailbox is accessible
    private mailboxes: any[] | null = null;
    private readonly draftsCache: Map<string, any> = new Map();
    private readonly identitiesCache: Record<string, any[]> = {};

    constructor(token: string) {
        this.headers = {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
        };
    }

    private parseRecipients(recipientString?: string): any[] | null {
        if (!recipientString) return null;
        const recipients = recipientString
            .split(",")
            .map((email) => email.trim())
            .filter(Boolean)
            .map((email) => ({
                name: "",
                email,
            }));

        return recipients.length > 0 ? recipients : null;
    }

    private escapeHtml(text: string): string {
        const replacements: Record<string, string> = {
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            "\"": "&quot;",
            "'": "&#39;",
        };

        return text.replace(/[&<>"']/g, (char) => replacements[char]);
    }

    private createHtmlBody(body: string, bodyFormat?: BodyFormat): string {
        // Agents often send a full HTML document without knowing about body_format,
        // so a body that starts like one is treated (and sanitized) as HTML.
        const format = bodyFormat ?? (/^\s*(<!doctype html|<html[\s>])/i.test(body) ? "html" : "text");
        const content = format === "html"
            ? sanitizeHtml(body, EMAIL_HTML_OPTIONS)
            : this.escapeHtml(body).replace(/\n/g, "<br>");
        return `<html><body><div style="font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; font-size: 14px;">${content}</div></body></html>`;
    }

    private async apiRequestFull(url: string, options: RequestInit = {}): Promise<any> {
        const response = await fetch(url, {
            ...options,
            headers: {
                ...this.headers,
                ...(options.headers as Record<string, string> || {}),
            },
        });

        if (!response.ok) {
            const text = await response.text();
            throw new Error(
                `API request failed: ${response.status} ${response.statusText}\n${text}`,
            );
        }

        return response.json();
    }

    private async apiRequest(path: string, options: RequestInit = {}): Promise<any> {
        return this.apiRequestFull(`${API_BASE}${path}`, options);
    }

    async init(): Promise<void> {
        const mailboxesResponse = await this.apiRequest(
            "/mailbox?with=aliases,permissions,accountId,count_users",
        );
        if (mailboxesResponse.result !== "success") {
            // Transient or auth failure: left uncached on purpose so the next
            // call can retry, e.g. after a network blip.
            throw new Error("Failed to list mailboxes. Check your MAIL_TOKEN.");
        }

        const mailboxes = mailboxesResponse.data || [];
        this.mailboxes = mailboxes;
        this.mailboxUuid = mailboxes[0]?.uuid ?? null;
    }

    async getMailboxUuid(): Promise<string> {
        if (this.mailboxes === null) await this.init();
        if (!this.mailboxUuid) throw new Error("No mailboxes found. Check your MAIL_TOKEN.");
        return this.mailboxUuid;
    }

    private getMimeType(fileName: string): string {
        const ext = path.extname(fileName).toLowerCase();
        const mimeTypes: Record<string, string> = {
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".png": "image/png",
            ".gif": "image/gif",
            ".webp": "image/webp",
            ".pdf": "application/pdf",
            ".txt": "text/plain",
            ".html": "text/html",
            ".ics": "text/calendar",
            ".csv": "text/csv",
            ".doc": "application/msword",
            ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            ".xls": "application/vnd.ms-excel",
            ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            ".ppt": "application/vnd.ms-powerpoint",
            ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            ".zip": "application/zip",
            ".rar": "application/x-rar-compressed",
            ".7z": "application/x-7z-compressed",
            ".mp3": "audio/mpeg",
            ".mp4": "video/mp4",
            ".mov": "video/quicktime",
            ".avi": "video/x-msvideo",
        };
        return mimeTypes[ext] || "application/octet-stream";
    }

    private async getMailboxInfo(mailboxUuid: string) {
        if (this.mailboxes === null) await this.init();
        const mb = (this.mailboxes || []).find((m: any) => m.uuid === mailboxUuid);
        if (!mb) {
            throw new Error(
                this.mailboxes?.length
                    ? `Mailbox not found: ${mailboxUuid}`
                    : "No mailbox accessible with this token",
            );
        }
        return mb;
    }

    private async getIdentities(mailboxUuid: string, mbInfo: any): Promise<any[]> {
        if (this.identitiesCache[mailboxUuid]) return this.identitiesCache[mailboxUuid];

        if (!mbInfo.hosting_id || !mbInfo.mailbox) {
            throw new Error("Mailbox is missing hosting_id or mailbox name; cannot load identities");
        }

        const response = await this.apiRequestFull(
            `${MANAGER_API_V1_BASE}/mail_hostings/${mbInfo.hosting_id}/mailboxes/${encodeURIComponent(mbInfo.mailbox)}/signatures`,
        );

        const signatures = response?.data?.signatures;
        if (!Array.isArray(signatures)) {
            throw new Error("Unexpected signatures response");
        }

        this.identitiesCache[mailboxUuid] = signatures;
        return signatures;
    }

    private async resolveFrom(
        mailboxUuid: string,
        mbInfo: any,
        fromEmailParam?: string,
        fromNameParam?: string,
    ): Promise<{ email: string; name: string; identityId: string | null; warnings: string[] }> {
        const warnings: string[] = [];

        const allowedEmails = [
            mbInfo.email,
            ...(Array.isArray(mbInfo.aliases) ? mbInfo.aliases : []),
        ].filter((e: any) => typeof e === "string" && e.trim().length > 0);

        let fromEmail = mbInfo.email;
        if (fromEmailParam) {
            const requested = fromEmailParam.trim().toLowerCase();
            const match = allowedEmails.find((e: string) => e.toLowerCase() === requested);
            if (!match) {
                throw new Error(
                    `from_email "${fromEmailParam}" is not allowed: use the mailbox address or one of its aliases (${allowedEmails.join(", ")})`,
                );
            }
            fromEmail = match;
        }

        // The API builds the From header from the sending identity (identity_id):
        // - identity_id set  -> signature sender + signature full_name
        // - identity_id null -> default identity sender + account profile display name
        // The from.name payload field is ignored by the API.
        let identity: any = null;
        try {
            const identities = await this.getIdentities(mailboxUuid, mbInfo);
            const candidates = identities.filter(
                (s: any) => typeof s?.sender === "string" && s.sender.toLowerCase() === fromEmail.toLowerCase(),
            );

            if (fromNameParam) {
                const requested = fromNameParam.trim().toLowerCase();
                identity =
                    candidates.find(
                        (s: any) => typeof s?.full_name === "string" && s.full_name.trim().toLowerCase() === requested,
                    ) || null;
                if (!identity) {
                    warnings.push(
                        `No identity named "${fromNameParam}" for ${fromEmail}: the display name comes from the matching identity or the account profile, not from from_name`,
                    );
                }
            }

            if (!identity) {
                // A signature with an empty full_name would produce an anonymous From header
                const named = candidates.filter(
                    (s: any) => typeof s?.full_name === "string" && s.full_name.trim().length > 0,
                );
                identity = named.find((s: any) => s.is_default) || named[0] || null;
            }

            if (fromEmailParam && !identity && fromEmail.toLowerCase() !== String(mbInfo.email).toLowerCase()) {
                warnings.push(
                    `No sending identity exists for ${fromEmail}: the API will send from the default identity address instead. Create an identity for this alias in kMail to use it`,
                );
            }
        } catch {
            // Identities are optional: on failure the API falls back to the account profile display name
        }

        return {
            email: fromEmail,
            name: identity?.full_name || fromNameParam || fromEmail.split("@")[0],
            identityId: identity ? String(identity.id) : null,
            warnings,
        };
    }

    async uploadAttachment(filePath: string, mailboxUuid?: string): Promise<string> {
        const uuid = mailboxUuid || await this.getMailboxUuid();
        if (!uuid) throw new Error("Mailbox not initialized");

        const fileBuffer = fs.readFileSync(filePath);
        const fileName = path.basename(filePath);
        const mimeType = this.getMimeType(fileName);

        const response = await this.apiRequest(
            `/mail/${uuid}/draft/attachment`,
            {
                method: "POST",
                body: fileBuffer,
                headers: {
                    "Content-Type": "application/x-www-form-urlencoded",
                    "x-ws-attachment-disposition": "attachment",
                    "x-ws-attachment-filename": fileName,
                    "x-ws-attachment-mime-type": mimeType,
                },
            },
        );

        if (response.result !== "success") {
            throw new Error(
                `Failed to upload attachment: ${JSON.stringify(response)}`,
            );
        }

        return response.data.uuid;
    }

    async listMailboxes(): Promise<any[]> {
        if (!this.mailboxes?.length) {
            const response = await this.apiRequest(
                "/mailbox?with=aliases,permissions,accountId,count_users",
            );
            if (response.result === "success") {
                const mailboxes = response.data || [];
                this.mailboxes = mailboxes;
                // getMailboxUuid()/getMailboxInfo() only reload via init() while
                // the cache is null, so populating the cache here must also
                // populate the default mailbox. Otherwise a fresh client that
                // lists mailboxes first would later fail with
                // "No mailboxes found. Check your MAIL_TOKEN.".
                this.mailboxUuid ??= mailboxes[0]?.uuid ?? null;
            }
            // Non-success results are not cached: the next call retries, like init().
        }
        return (this.mailboxes || []).map((m: any) => ({
            uuid: m.uuid,
            email: m.email,
            mailbox: m.mailbox,
            is_primary: m.is_primary,
            hosting_id: m.hosting_id,
        }));
    }

    async listFolders(mailboxUuid: string): Promise<any[]> {
        const response = await this.apiRequest(
            `/mail/${mailboxUuid}/folder?with=ik-static`,
        );

        const flatten = (folders: any[], prefix = ""): any[] => {
            const result: any[] = [];
            for (const folder of folders || []) {
                const fullPath = prefix
                    ? `${prefix}${folder.separator}${folder.name}`
                    : folder.name;
                result.push({
                    id: folder.id,
                    name: folder.name,
                    path: fullPath,
                    role: folder.role,
                    unread_count: folder.unread_count,
                    total_count: folder.total_count,
                });
                if (folder.children?.length) {
                    result.push(...flatten(folder.children, fullPath));
                }
            }
            return result;
        };

        return flatten(response.data || []);
    }

    async createFolder(
        mailboxUuid: string,
        name: string,
        parentFolderId?: string,
    ): Promise<any> {
        const payload: any = {
            name,
        };
        if (parentFolderId) {
            payload.parent = parentFolderId;
        }

        const response = await this.apiRequest(`/mail/${mailboxUuid}/folder`, {
            method: "POST",
            body: JSON.stringify(payload),
        });

        if (response.result !== "success") {
            throw new Error(`Failed to create folder: ${JSON.stringify(response)}`);
        }

        return {
            id: response.data?.id,
            name: response.data?.name,
            parent_folder_id: parentFolderId || null,
        };
    }

    async deleteFolder(
        mailboxUuid: string,
        folderId: string,
    ): Promise<any> {
        const response = await this.apiRequest(`/mail/${mailboxUuid}/folder/${folderId}`, {
            method: "DELETE",
        });

        if (response.result !== "success") {
            throw new Error(`Failed to delete folder: ${JSON.stringify(response)}`);
        }

        return {
            result: "success",
            folder_id: folderId,
        };
    }

    async renameFolder(
        mailboxUuid: string,
        folderId: string,
        name: string,
    ): Promise<any> {
        const response = await this.apiRequest(`/mail/${mailboxUuid}/folder/${folderId}/rename`, {
            method: "POST",
            body: JSON.stringify({ name }),
        });

        if (response.result !== "success") {
            throw new Error(`Failed to rename folder: ${JSON.stringify(response)}`);
        }

        return {
            id: folderId,
            name,
        };
    }

    async listEmails(
        mailboxUuid: string,
        folderId: string,
        limit: number = 50,
        offset: number = 0,
        options: { unseen?: boolean; flagged?: boolean; threaded?: boolean } = {},
    ): Promise<any[]> {
        if (options.unseen && options.flagged) {
            throw new Error(
                "The mail API supports only one filter at a time; request unseen or flagged, not both.",
            );
        }

        const filter = options.unseen ? "unseen" : options.flagged ? "starred" : null;
        const filterParam = filter ? `&filters=${filter}` : "";

        const threadMode = options.threaded === false ? "off" : "on";
        const response = await this.apiRequest(
            `/mail/${mailboxUuid}/folder/${folderId}/message?offset=${offset}&thread=${threadMode}&severywhere=0&limit=${limit}${filterParam}`,
        );

        return (response.data?.threads || []).map((thread: any) => {
            const messages: any[] = thread.messages || [];
            // A thread can span several folders (e.g. some replies were moved to
            // another folder). Only the messages that live in the requested
            // folder can be acted upon with this folder_id, so pick the
            // representative message from those and expose all of their uids.
            const inFolder = messages.filter(
                (m: any) => !m.folder_id || m.folder_id === folderId,
            );
            const representative = inFolder[0] ?? messages[0];
            return {
                thread_uid: thread.uid,
                subject: thread.subject || "(no subject)",
                from: thread.from?.map((f: any) => `${f.name} <${f.email}>`).join(", ") || "",
                date: thread.date,
                messages_count: thread.messages_count,
                messages_in_folder: inFolder.length,
                unseen_messages: thread.unseen_messages,
                seen: (thread.unseen_messages ?? 0) === 0,
                flagged: thread.flagged ?? messages.some((m: any) => m.flagged) ?? false,
                preview: representative?.preview || "",
                first_message_uid: representative?.uid?.split("@")[0] || null,
                message_uids: inFolder
                    .map((m: any) => m.uid?.split("@")[0])
                    .filter((uid: any) => !!uid),
                folder_id: representative?.folder_id || null,
                folder: representative?.folder || null,
            };
        });
    }

    async searchEmails(
        mailboxUuid: string,
        options: {
            query?: string;
            from?: string;
            to?: string;
            subject?: string;
            since?: string;
            before?: string;
            folderId?: string;
            limit?: number;
            offset?: number;
        },
    ): Promise<any[]> {
        const {
            query,
            from,
            to,
            subject,
            since,
            before,
            folderId,
            limit = 50,
            offset = 0,
        } = options;

        if (!query && !from && !to && !subject && !since && !before) {
            throw new Error(
                "At least one search filter (query, from, to, subject, since, or before) must be provided.",
            );
        }

        let searchFolderId = folderId;
        let severywhere = "0";

        if (!searchFolderId) {
            severywhere = "1";
            const folders = await this.listFolders(mailboxUuid);
            const inbox = folders.find(
                (f: any) => f.role === "INBOX" || f.role === "inbox",
            );
            if (!inbox) {
                throw new Error("INBOX folder not found for search base.");
            }
            searchFolderId = inbox.id;
        }

        const params = new URLSearchParams();
        params.set("offset", String(offset));
        params.set("thread", "off");
        params.set("severywhere", severywhere);
        params.set("limit", String(limit));

        if (query) params.set("scontains", query);
        if (from) params.set("sfrom", from);
        if (to) params.set("sto", to);
        if (subject) params.set("ssubject", subject);
        if (since) params.set("sfromdate", `${since} 00:00:00`);
        if (before) params.set("stodate", `${before} 00:00:00`);

        const response = await this.apiRequest(
            `/mail/${mailboxUuid}/folder/${searchFolderId}/message?${params.toString()}`,
        );

        let results = (response.data?.threads || []).map((thread: any) => ({
            thread_uid: thread.uid,
            subject: thread.subject || "(no subject)",
            from: thread.from?.map((f: any) => `${f.name} <${f.email}>`).join(", ") || "",
            to: thread.to?.map((t: any) => `${t.name} <${t.email}>`).join(", ") || "",
            date: thread.date,
            messages_count: thread.messages_count,
            unseen_messages: thread.unseen_messages,
            seen: (thread.unseen_messages ?? 0) === 0,
            flagged: thread.flagged ?? thread.messages?.some((m: any) => m.flagged) ?? false,
            preview: thread.messages?.[0]?.preview || "",
            first_message_uid: thread.messages?.[0]?.uid?.split("@")[0] || null,
            folder_id: thread.messages?.[0]?.folder_id || null,
            folder: thread.messages?.[0]?.folder || null,
        }));

        return results;
    }

    async readEmail(
        mailboxUuid: string,
        folderId: string,
        messageId: string,
    ): Promise<any> {
        const response = await this.apiRequest(
            `/mail/${mailboxUuid}/folder/${folderId}/message/${messageId}?prefered_format=html&with=auto_uncrypt,thread_context`,
        );

        const data = response.data;
        return {
            uid: data.uid,
            msg_id: data.msg_id,
            subject: data.subject || "(no subject)",
            from: data.from?.map((f: any) => `${f.name} <${f.email}>`).join(", ") || "",
            to: data.to?.map((t: any) => `${t.name} <${t.email}>`).join(", ") || "",
            cc: data.cc?.map((c: any) => `${c.name} <${c.email}>`).join(", ") || "",
            bcc: data.bcc?.map((b: any) => `${b.name} <${b.email}>`).join(", ") || "",
            date: data.date,
            body: data.body,
            html: data.html,
            preview: data.preview,
            has_attachments: data.has_attachments,
            attachments: (data.attachments || []).map((att: any) => ({
                id: att.resource ? att.resource.split("/").pop() : String(att.part_id),
                filename: att.name,
                mime_type: att.mime_type || 'application/octet-stream',
                size: att.size || 0,
                url: att.resource || null,
            })),
            seen: data.seen,
            flagged: data.flagged,
            folder: data.folder,
            headers: data.headers,
        };
    }

    async downloadAttachment(
        mailboxUuid: string,
        folderId: string,
        messageId: string,
        attachmentId: string,
    ): Promise<DownloadedAttachment> {
        const url = `${API_BASE}/mail/${encodeURIComponent(mailboxUuid)}/folder/${encodeURIComponent(folderId)}/message/${encodeURIComponent(messageId)}/attachment/${encodeURIComponent(attachmentId)}`;

        const response = await fetch(url, {
            headers: { Authorization: this.headers.Authorization },
        });

        if (!response.ok) {
            if (response.status === 404) {
                throw new Error(`Attachment ${attachmentId} not found for message ${messageId}`);
            }
            const text = await response.text();
            throw new Error(
                `Failed to download attachment: ${response.status} ${response.statusText}\n${text}`,
            );
        }

        const filename = this.parseFilename(
            response.headers.get("content-disposition") || "",
            attachmentId,
        );

        const contentType = response.headers.get("content-type") || "application/octet-stream";
        const mimeType = contentType.split(";")[0].trim();

        const contentLength = parseInt(response.headers.get("content-length") || "0", 10);
        if (contentLength > MAX_ATTACHMENT_SIZE) {
            throw new Error(
                `Attachment too large (${contentLength} bytes, max ${MAX_ATTACHMENT_SIZE} bytes)`,
            );
        }

        const arrayBuffer = await response.arrayBuffer();
        const size = arrayBuffer.byteLength;
        if (size > MAX_ATTACHMENT_SIZE) {
            throw new Error(
                `Attachment too large (${size} bytes, max ${MAX_ATTACHMENT_SIZE} bytes)`,
            );
        }
        const base64Content = Buffer.from(arrayBuffer).toString("base64");

        return {
            filename,
            mime_type: mimeType,
            size,
            content: base64Content,
        };
    }

    private parseFilename(contentDisposition: string, fallback: string): string {
        const starMatch = contentDisposition.match(/filename\*=([^;]+)/);
        if (starMatch) {
            const raw = starMatch[1].trim();
            const encodingMatch = raw.match(/([^']*)'([^']*)'(.+)/);
            if (encodingMatch) {
                return decodeURIComponent(encodingMatch[3]);
            }
            try {
                return decodeURIComponent(raw);
            } catch {
                return raw;
            }
        }

        const match = contentDisposition.match(/filename="?([^";]+)"?/);
        return match ? match[1].trim() : fallback;
    }

    async sendEmail(
        to: string,
        subject: string,
        body: string,
        cc?: string,
        bcc?: string,
        attachments?: string[],
        mailboxUuid?: string,
        inReplyTo?: string,
        inReplyToUid?: string,
        references?: string,
        fromEmail?: string,
        fromName?: string,
        bodyFormat?: BodyFormat,
    ): Promise<any> {
        const draftInfo = await this.createDraft(to, subject, body, cc, bcc, mailboxUuid, inReplyTo, inReplyToUid, references, fromEmail, fromName, bodyFormat);

        if (attachments && attachments.length > 0) {
            await this.updateDraft(draftInfo.uuid, { attachments }, mailboxUuid);
        }

        return this.sendDraft(draftInfo.uuid, 0, mailboxUuid);
    }

    private parseInReplyToUid(inReplyToUid: string): { uid: string; folderId: string } {
        const atIndex = inReplyToUid.lastIndexOf("@");
        if (atIndex === -1) {
            throw new Error(
                `Invalid in_reply_to_uid format: ${inReplyToUid}. Expected format: 'UID@folder_id'`,
            );
        }
        return {
            uid: inReplyToUid.substring(0, atIndex),
            folderId: inReplyToUid.substring(atIndex + 1),
        };
    }

    private async resolveThreadingHeaders(
        mailboxUuid: string,
        inReplyToUid: string,
    ): Promise<{ inReplyTo: string; references: string }> {
        const { uid, folderId } = this.parseInReplyToUid(inReplyToUid);
        const sourceEmail = await this.readEmail(mailboxUuid, folderId, uid);

        const sourceMsgId = sourceEmail.msg_id;
        if (!sourceMsgId) {
            throw new Error(
                `Source message ${inReplyToUid} has no msg_id; cannot build threading headers`,
            );
        }

        const headers = (sourceEmail.headers || {}) as Record<string, string>;
        const sourceRefs: string =
            headers.references ||
            headers.References ||
            headers["References"] ||
            headers["references"] ||
            "";

        const refParts = sourceRefs.split(/\s+/).filter((r: string) => r.length > 0);
        if (!refParts.includes(sourceMsgId)) {
            refParts.push(sourceMsgId);
        }

        return {
            inReplyTo: sourceMsgId,
            references: refParts.join(" "),
        };
    }

    async createDraft(
        to: string,
        subject: string,
        body: string,
        cc?: string,
        bcc?: string,
        mailboxUuid?: string,
        inReplyTo?: string,
        inReplyToUid?: string,
        references?: string,
        fromEmail?: string,
        fromName?: string,
        bodyFormat?: BodyFormat,
    ): Promise<any> {
        const uuid = mailboxUuid || await this.getMailboxUuid();
        const mbInfo = await this.getMailboxInfo(uuid);

        let resolvedInReplyTo = inReplyTo || null;
        let resolvedReferences = references || "";

        if (inReplyToUid && (!inReplyTo || !references)) {
            const threading = await this.resolveThreadingHeaders(uuid, inReplyToUid);
            if (!inReplyTo) {
                resolvedInReplyTo = threading.inReplyTo;
            }
            if (!references) {
                resolvedReferences = threading.references;
            }
        }

        const from = await this.resolveFrom(uuid, mbInfo, fromEmail, fromName);

        const toRecipients = this.parseRecipients(to);
        const ccRecipients = this.parseRecipients(cc);
        const bccRecipients = this.parseRecipients(bcc);
        const htmlBody = this.createHtmlBody(body, bodyFormat);

        const payload: any = {
            uuid: null,
            subject,
            body: htmlBody,
            quote: null,
            mime_type: "text/html",
            from: {
                id: null,
                name: from.name,
                email: from.email,
            },
            reply_to: {
                name: from.name,
                email: from.email,
            },
            to: toRecipients,
            cc: ccRecipients,
            bcc: bccRecipients,
            references: resolvedReferences,
            in_reply_to: resolvedInReplyTo,
            in_reply_to_uid: inReplyToUid || null,
            forwarded_uid: null,
            attachments: [],
            identity_id: from.identityId,
            ack_request: false,
            st_uuid: null,
            uid: null,
            resource: null,
            priority: "normal",
            encrypted: false,
            encryption_password: "",
            event_poll_uuid: null,
            action: "save",
            delay: 0,
        };

        const response = await this.apiRequest(`/mail/${uuid}/draft`, {
            method: "POST",
            body: JSON.stringify(payload),
        });

        if (response.result !== "success") {
            throw new Error(`Failed to create draft: ${JSON.stringify(response)}`);
        }

        const draftUuid = response.data.uuid;
        payload.uuid = draftUuid;
        payload.uid = response.data.uid;
        this.draftsCache.set(draftUuid, payload);

        const result: any = {
            uuid: draftUuid,
            uid: response.data.uid,
            subject,
            body,
            to,
            cc,
            bcc,
            resolved_from: {
                email: from.email,
                name: from.name,
                identity_id: from.identityId,
            },
        };
        if (from.warnings.length > 0) {
            result.warnings = from.warnings;
        }
        return result;
    }

    async updateDraft(
        draftUuid: string,
        options: {
            to?: string;
            subject?: string;
            body?: string;
            bodyFormat?: BodyFormat;
            cc?: string;
            bcc?: string;
            attachments?: string[];
        },
        mailboxUuid?: string,
    ): Promise<any> {
        const uuid = mailboxUuid || await this.getMailboxUuid();
        const cached = this.draftsCache.get(draftUuid);

        if (!cached) {
            throw new Error(
                `Draft ${draftUuid} not found in cache. ` +
                `Please recreate the draft or provide the full draft state.`,
            );
        }

        const payload = { ...cached };

        if (options.to !== undefined) {
            payload.to = this.parseRecipients(options.to);
        }
        if (options.subject !== undefined) {
            payload.subject = options.subject;
        }
        if (options.body !== undefined) {
            payload.body = this.createHtmlBody(options.body, options.bodyFormat);
        }
        if (options.cc !== undefined) {
            payload.cc = this.parseRecipients(options.cc);
        }
        if (options.bcc !== undefined) {
            payload.bcc = this.parseRecipients(options.bcc);
        }

        payload.action = "save";
        payload.uuid = draftUuid;
        payload.resource = `/api/mail/${uuid}/draft/${draftUuid}`;

        if (options.attachments && options.attachments.length > 0) {
            const attachmentUuids: string[] = [];
            for (const filePath of options.attachments) {
                const attachmentUuid = await this.uploadAttachment(filePath, uuid);
                attachmentUuids.push(attachmentUuid);
            }
            payload.attachments = attachmentUuids;
        }

        const response = await this.apiRequest(`/mail/${uuid}/draft/${draftUuid}`, {
            method: "PUT",
            body: JSON.stringify(payload),
        });

        if (response.result !== "success") {
            throw new Error(`Failed to update draft: ${JSON.stringify(response)}`);
        }

        payload.uid = response.data?.uid || payload.uid;
        this.draftsCache.set(draftUuid, payload);

        return {
            uuid: draftUuid,
            uid: payload.uid,
            subject: payload.subject,
            body: options.body !== undefined ? options.body : cached.body,
            to: options.to !== undefined ? options.to : cached.to,
            cc: options.cc !== undefined ? options.cc : cached.cc,
            bcc: options.bcc !== undefined ? options.bcc : cached.bcc,
        };
    }

    async sendDraft(
        draftUuid: string,
        delay: number = 0,
        mailboxUuid?: string,
    ): Promise<any> {
        const uuid = mailboxUuid || await this.getMailboxUuid();
        const cached = this.draftsCache.get(draftUuid);

        if (!cached) {
            throw new Error(
                `Draft ${draftUuid} not found in cache. ` +
                `Cannot send a draft that was not created in this session.`,
            );
        }

        const payload = { ...cached };
        payload.action = "send";
        payload.delay = delay;
        payload.uuid = draftUuid;
        payload.resource = `/api/mail/${uuid}/draft/${draftUuid}`;

        const response = await this.apiRequest(`/mail/${uuid}/draft/${draftUuid}`, {
            method: "PUT",
            body: JSON.stringify(payload),
        });

        if (response.result !== "success") {
            throw new Error(`Failed to send draft: ${JSON.stringify(response)}`);
        }

        this.draftsCache.delete(draftUuid);
        return response.data;
    }

    async deleteDraft(
        draftUuid: string,
        mailboxUuid?: string,
    ): Promise<any> {
        const uuid = mailboxUuid || await this.getMailboxUuid();

        const response = await this.apiRequest(`/mail/${uuid}/draft/${draftUuid}`, {
            method: "DELETE",
        });

        if (response.result !== "success") {
            throw new Error(`Failed to delete draft: ${JSON.stringify(response)}`);
        }

        this.draftsCache.delete(draftUuid);
        return response.data;
    }

    async listDrafts(mailboxUuid?: string): Promise<any[]> {
        const uuid = mailboxUuid || await this.getMailboxUuid();
        const folders = await this.listFolders(uuid);

        const draftsFolder = folders.find(
            (f: any) => f.role === "draft" || f.role === "DRAFT",
        );

        if (!draftsFolder) {
            throw new Error("Drafts folder not found");
        }

        return this.listEmails(uuid, draftsFolder.id, 50, 0);
    }

    private formatUids(messageIds: string[], folderId: string): string[] {
        return messageIds.map((id) => (id.includes("@") ? id : `${id}@${folderId}`));
    }

    async markEmails(
        mailboxUuid: string,
        folderId: string,
        messageIds: string[],
        read: boolean,
    ): Promise<any> {
        if (!messageIds || messageIds.length === 0) {
            throw new Error("At least one message_id must be provided.");
        }

        const endpoint = read ? "seen" : "unseen";
        const uids = this.formatUids(messageIds, folderId);

        const response = await this.apiRequest(
            `/mail/${mailboxUuid}/message/${endpoint}`,
            {
                method: "POST",
                body: JSON.stringify({ uids }),
            },
        );

        if (response.result !== "success") {
            throw new Error(`Failed to mark emails: ${JSON.stringify(response)}`);
        }

        return {
            result: "success",
            marked: uids.length,
            read,
        };
    }

    async moveEmails(
        mailboxUuid: string,
        messageIds: string[],
        fromFolderId: string,
        toFolderId: string,
    ): Promise<any> {
        if (!messageIds || messageIds.length === 0) {
            throw new Error("At least one message_id must be provided.");
        }

        const uids = this.formatUids(messageIds, fromFolderId);

        const response = await this.apiRequest(
            `/mail/${mailboxUuid}/message/move`,
            {
                method: "POST",
                body: JSON.stringify({
                    uids,
                    to: toFolderId,
                    move_reactions: false,
                }),
            },
        );

        if (response.result !== "success") {
            throw new Error(`Failed to move emails: ${JSON.stringify(response)}`);
        }

        return {
            result: "success",
            moved: uids.length,
            to: toFolderId,
        };
    }

    async flagEmails(
        mailboxUuid: string,
        folderId: string,
        messageIds: string[],
        flagged: boolean,
    ): Promise<any> {
        if (!messageIds || messageIds.length === 0) {
            throw new Error("At least one message_id must be provided.");
        }

        const endpoint = flagged ? "star" : "unstar";
        const uids = this.formatUids(messageIds, folderId);

        const response = await this.apiRequest(
            `/mail/${mailboxUuid}/message/${endpoint}`,
            {
                method: "POST",
                body: JSON.stringify({ uids }),
            },
        );

        if (response.result !== "success") {
            throw new Error(`Failed to ${flagged ? "star" : "unstar"} emails: ${JSON.stringify(response)}`);
        }

        return {
            result: "success",
            flagged,
            [flagged ? "starred" : "unstarred"]: uids.length,
        };
    }

    private async findFolderByRole(mailboxUuid: string, role: string): Promise<string> {
        const folders = await this.listFolders(mailboxUuid);
        const folder = folders.find(
            (f: any) => f.role && f.role.toUpperCase() === role.toUpperCase(),
        );
        if (!folder) {
            throw new Error(`${role} folder not found`);
        }
        return folder.id;
    }

    async archiveEmails(
        mailboxUuid: string,
        folderId: string,
        messageIds: string[],
    ): Promise<any> {
        if (!messageIds || messageIds.length === 0) {
            throw new Error("At least one message_id must be provided.");
        }

        const archiveFolderId = await this.findFolderByRole(mailboxUuid, "ARCHIVE");
        await this.moveEmails(mailboxUuid, messageIds, folderId, archiveFolderId);

        return {
            result: "success",
            archived: messageIds.length,
        };
    }

    async deleteEmails(
        mailboxUuid: string,
        folderId: string,
        messageIds: string[],
        permanent: boolean = false,
    ): Promise<any> {
        if (!messageIds || messageIds.length === 0) {
            throw new Error("At least one message_id must be provided.");
        }

        if (permanent) {
            const uids = this.formatUids(messageIds, folderId);
            const response = await this.apiRequest(
                `/mail/${mailboxUuid}/message/delete`,
                {
                    method: "POST",
                    body: JSON.stringify({
                        uids,
                        move_reactions: false,
                    }),
                },
            );

            if (response.result !== "success") {
                throw new Error(`Failed to delete emails: ${JSON.stringify(response)}`);
            }

            return {
                result: "success",
                deleted: uids.length,
                permanent: true,
            };
        }

        const trashFolderId = await this.findFolderByRole(mailboxUuid, "TRASH");
        await this.moveEmails(mailboxUuid, messageIds, folderId, trashFolderId);

        return {
            result: "success",
            deleted: messageIds.length,
            permanent: false,
        };
    }
}
