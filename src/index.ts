#!/usr/bin/env node

import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {z} from "zod";
import {StdioServerTransport} from "@modelcontextprotocol/sdk/server/stdio.js";
import {MailClient} from "./mail-client.js";
import {attachmentToContent} from "./attachment-content.js";
import {createRequire} from "node:module";

const require = createRequire(import.meta.url);
const {version} = require("../package.json") as {version: string};

const server = new McpServer(
    {
        name: "Infomaniak Mail MCP Server",
        version,
    },
    {
        capabilities: {
            completions: {},
            prompts: {},
            resources: {},
            tools: {},
        },
    },
);

if (!process.env.MAIL_TOKEN) {
    console.error("Please set MAIL_TOKEN environment variable");
    process.exit(1);
}

const token = process.env.MAIL_TOKEN;

const mailClient = new MailClient(token);

server.tool(
    "mail_list_mailboxes",
    "List all mailboxes in the Infomaniak account",
    {},
    { readOnlyHint: true, idempotentHint: true },
    async () => {
        const mailboxes = await mailClient.listMailboxes();
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify(mailboxes, null, 2),
                },
            ],
        };
    },
);

server.tool(
    "mail_list_folders",
    "List all folders in a mailbox",
    {
        mailbox_uuid: z
            .string()
            .describe("Mailbox UUID (optional, uses primary if omitted)")
            .optional(),
    },
    { readOnlyHint: true, idempotentHint: true },
    async ({mailbox_uuid}) => {
        const uuid = mailbox_uuid || await mailClient.getMailboxUuid();
        const folders = await mailClient.listFolders(uuid);
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify(folders, null, 2),
                },
            ],
        };
    },
);

server.tool(
    "mail_create_folder",
    "Create a new folder in the mailbox",
    {
        name: z.string().describe("Name of the folder to create"),
        parent_folder_id: z
            .string()
            .describe("Parent folder ID (omit for root-level folder)")
            .optional(),
        mailbox_uuid: z
            .string()
            .describe("Mailbox UUID (optional, uses primary if omitted)")
            .optional(),
    },
    { readOnlyHint: false },
    async ({name, parent_folder_id, mailbox_uuid}) => {
        const uuid = mailbox_uuid || await mailClient.getMailboxUuid();
        const result = await mailClient.createFolder(uuid, name, parent_folder_id);
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify(result, null, 2),
                },
            ],
        };
    },
);

server.tool(
    "mail_delete_folder",
    "Delete a folder from the mailbox",
    {
        folder_id: z.string().describe("Folder ID to delete"),
        mailbox_uuid: z
            .string()
            .describe("Mailbox UUID (optional, uses primary if omitted)")
            .optional(),
    },
    { readOnlyHint: false, destructiveHint: true },
    async ({folder_id, mailbox_uuid}) => {
        const uuid = mailbox_uuid || await mailClient.getMailboxUuid();
        const result = await mailClient.deleteFolder(uuid, folder_id);
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify(result, null, 2),
                },
            ],
        };
    },
);

server.tool(
    "mail_rename_folder",
    "Rename a folder in the mailbox",
    {
        folder_id: z.string().describe("Folder ID to rename"),
        name: z.string().describe("New folder name"),
        mailbox_uuid: z
            .string()
            .describe("Mailbox UUID (optional, uses primary if omitted)")
            .optional(),
    },
    { readOnlyHint: false },
    async ({folder_id, name, mailbox_uuid}) => {
        const uuid = mailbox_uuid || await mailClient.getMailboxUuid();
        const result = await mailClient.renameFolder(uuid, folder_id, name);
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify(result, null, 2),
                },
            ],
        };
    },
);

server.tool(
    "mail_list_emails",
    "List emails in a folder",
    {
        folder_id: z.string().describe("Folder ID (e.g., INBOX folder id)"),
        mailbox_uuid: z
            .string()
            .describe("Mailbox UUID (optional, uses primary if omitted)")
            .optional(),
        limit: z
            .number()
            .describe("Maximum number of emails to return")
            .default(50),
        offset: z
            .number()
            .describe("Offset for pagination")
            .default(0),
        unseen: z
            .boolean()
            .describe("Only return unread emails in this folder (cannot be combined with flagged)")
            .optional(),
        flagged: z
            .boolean()
            .describe("Only return starred/flagged emails in this folder (cannot be combined with unseen)")
            .optional(),
        threaded: z
            .boolean()
            .describe("Group messages into conversations (default true). Set to false to list every message of the folder individually; first_message_uid is then that message's uid. In threaded mode, message_uids lists the uids of all thread messages that are in this folder.")
            .optional(),
    },
    { readOnlyHint: true, idempotentHint: true },
    async ({folder_id, mailbox_uuid, limit, offset, unseen, flagged, threaded}) => {
        const uuid = mailbox_uuid || await mailClient.getMailboxUuid();
        const emails = await mailClient.listEmails(uuid, folder_id, limit, offset, {unseen, flagged, threaded});
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify(emails, null, 2),
                },
            ],
        };
    },
);

server.tool(
    "mail_search_emails",
    "Search emails by keyword, sender, recipient, subject, or date range across all folders or within a specific folder",
    {
        query: z
            .string()
            .describe("Full-text search in message body and metadata")
            .optional(),
        from: z
            .string()
            .describe("Filter by sender email or name")
            .optional(),
        to: z
            .string()
            .describe("Filter by recipient email or name")
            .optional(),
        subject: z
            .string()
            .describe("Filter by subject")
            .optional(),
        since: z
            .string()
            .describe("Start date (YYYY-MM-DD)")
            .optional(),
        before: z
            .string()
            .describe("End date (YYYY-MM-DD)")
            .optional(),
        folder_id: z
            .string()
            .describe("Limit search to a specific folder. If omitted, searches all folders.")
            .optional(),
        mailbox_uuid: z
            .string()
            .describe("Mailbox UUID (optional, uses primary if omitted)")
            .optional(),
        limit: z
            .number()
            .describe("Maximum number of results to return")
            .default(50),
        offset: z
            .number()
            .describe("Offset for pagination")
            .default(0),
    },
    { readOnlyHint: true, idempotentHint: true },
    async ({query, from, to, subject, since, before, folder_id, mailbox_uuid, limit, offset}) => {
        const uuid = mailbox_uuid || await mailClient.getMailboxUuid();
        const results = await mailClient.searchEmails(uuid, {
            query,
            from,
            to,
            subject,
            since,
            before,
            folderId: folder_id,
            limit,
            offset,
        });
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify(results, null, 2),
                },
            ],
        };
    },
);

server.tool(
    "mail_read_email",
    "Read a specific email",
    {
        folder_id: z.string().describe("Folder ID containing the email"),
        message_id: z.string().describe("Message ID or UID"),
        mailbox_uuid: z
            .string()
            .describe("Mailbox UUID (optional, uses primary if omitted)")
            .optional(),
    },
    { readOnlyHint: true, idempotentHint: true },
    async ({folder_id, message_id, mailbox_uuid}) => {
        const uuid = mailbox_uuid || await mailClient.getMailboxUuid();
        const email = await mailClient.readEmail(uuid, folder_id, message_id);
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify(email, null, 2),
                },
            ],
        };
    },
);

server.tool(
    "mail_download_attachment",
    "Download a specific attachment from an email. Common web image formats (png/jpeg/gif/webp) are returned as image content, everything else as an embedded resource (base64 blob with its MIME type)",
    {
        folder_id: z.string().describe("Folder ID containing the email"),
        message_id: z.string().describe("Message ID or UID"),
        attachment_id: z.string().describe("Attachment ID from mail_read_email response"),
        mailbox_uuid: z
            .string()
            .describe("Mailbox UUID (optional, uses primary if omitted)")
            .optional(),
    },
    { readOnlyHint: true, idempotentHint: true },
    async ({folder_id, message_id, attachment_id, mailbox_uuid}) => {
        const uuid = mailbox_uuid || await mailClient.getMailboxUuid();
        const attachment = await mailClient.downloadAttachment(uuid, folder_id, message_id, attachment_id);
        const uri = "infomaniak-mail://" + [uuid, folder_id, message_id, attachment_id].map(encodeURIComponent).join("/");
        return {
            content: attachmentToContent(attachment, uri),
        };
    },
);

server.tool(
    "mail_send_email",
    "Send an email",
    {
        to: z
            .string()
            .describe("Recipient email address(es), comma-separated"),
        subject: z.string().describe("Email subject"),
        body: z.string().describe("Email body (plain text, or HTML when body_format is 'html')"),
        body_format: z
            .enum(["text", "html"])
            .describe("Format of body: 'text' (HTML-escaped, line breaks kept) or 'html' (sanitized: tables, inline styles, images and links are kept; scripts, forms, embeds, event handlers, remote CSS resources and unsafe URLs are removed. Use inline CSS only). When omitted, a body starting with <!DOCTYPE html> or <html> is treated as HTML, anything else as text")
            .optional(),
        cc: z
            .string()
            .describe("CC recipient(s), comma-separated")
            .optional(),
        bcc: z
            .string()
            .describe("BCC recipient(s), comma-separated")
            .optional(),
        attachments: z
            .array(z.string())
            .describe("Array of local file paths to attach to the email")
            .optional(),
        mailbox_uuid: z
            .string()
            .describe("Mailbox UUID (optional, uses primary if omitted)")
            .optional(),
        in_reply_to: z
            .string()
            .describe("Message-ID of the email being replied to (for threading)")
            .optional(),
        in_reply_to_uid: z
            .string()
            .describe("UID of the email being replied to (format: 'UID@resource')")
            .optional(),
        references: z
            .string()
            .describe("References header for threading (Message-IDs, space-separated)")
            .optional(),
        from_email: z
            .string()
            .describe("Sending address: the mailbox address or one of its aliases (optional, defaults to the mailbox address)")
            .optional(),
        from_name: z
            .string()
            .describe("Sender display name (optional; defaults to the identity or profile name)")
            .optional(),
    },
    { readOnlyHint: false },
    async ({to, subject, body, cc, bcc, attachments, mailbox_uuid, in_reply_to, in_reply_to_uid, references, from_email, from_name, body_format}) => {
        const result = await mailClient.sendEmail(to, subject, body, cc, bcc, attachments, mailbox_uuid, in_reply_to, in_reply_to_uid, references, from_email, from_name, body_format);
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify(result, null, 2),
                },
            ],
        };
    },
);

server.tool(
    "mail_create_draft",
    "Create a new email draft",
    {
        to: z
            .string()
            .describe("Recipient email address(es), comma-separated"),
        subject: z.string().describe("Draft subject"),
        body: z.string().describe("Draft body (plain text, or HTML when body_format is 'html')"),
        body_format: z
            .enum(["text", "html"])
            .describe("Format of body: 'text' (HTML-escaped, line breaks kept) or 'html' (sanitized: tables, inline styles, images and links are kept; scripts, forms, embeds, event handlers, remote CSS resources and unsafe URLs are removed. Use inline CSS only). When omitted, a body starting with <!DOCTYPE html> or <html> is treated as HTML, anything else as text")
            .optional(),
        cc: z
            .string()
            .describe("CC recipient(s), comma-separated")
            .optional(),
        bcc: z
            .string()
            .describe("BCC recipient(s), comma-separated")
            .optional(),
        mailbox_uuid: z
            .string()
            .describe("Mailbox UUID (optional, uses primary if omitted)")
            .optional(),
        in_reply_to: z
            .string()
            .describe("Message-ID of the email being replied to (for threading)")
            .optional(),
        in_reply_to_uid: z
            .string()
            .describe("UID of the email being replied to (format: 'UID@resource')")
            .optional(),
        references: z
            .string()
            .describe("References header for threading (Message-IDs, space-separated)")
            .optional(),
        from_email: z
            .string()
            .describe("Sending address: the mailbox address or one of its aliases (optional, defaults to the mailbox address)")
            .optional(),
        from_name: z
            .string()
            .describe("Sender display name (optional; defaults to the identity or profile name)")
            .optional(),
    },
    { readOnlyHint: false },
    async ({to, subject, body, cc, bcc, mailbox_uuid, in_reply_to, in_reply_to_uid, references, from_email, from_name, body_format}) => {
        const result = await mailClient.createDraft(to, subject, body, cc, bcc, mailbox_uuid, in_reply_to, in_reply_to_uid, references, from_email, from_name, body_format);
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify(result, null, 2),
                },
            ],
        };
    },
);

server.tool(
    "mail_update_draft",
    "Update an existing email draft. Only fields you want to change need to be provided.",
    {
        draft_uuid: z.string().describe("Draft UUID to update"),
        subject: z.string().describe("New draft subject").optional(),
        body: z.string().describe("New draft body (plain text, or HTML when body_format is 'html')").optional(),
        body_format: z
            .enum(["text", "html"])
            .describe("Format of body: 'text' (HTML-escaped, line breaks kept) or 'html' (sanitized: tables, inline styles, images and links are kept; scripts, forms, embeds, event handlers, remote CSS resources and unsafe URLs are removed. Use inline CSS only). When omitted, a body starting with <!DOCTYPE html> or <html> is treated as HTML, anything else as text")
            .optional(),
        to: z.string().describe("New recipient(s), comma-separated").optional(),
        cc: z.string().describe("New CC recipient(s), comma-separated").optional(),
        bcc: z.string().describe("New BCC recipient(s), comma-separated").optional(),
        attachments: z
            .array(z.string())
            .describe("Files to attach to the draft")
            .optional(),
        mailbox_uuid: z
            .string()
            .describe("Mailbox UUID (optional)")
            .optional(),
    },
    { readOnlyHint: false },
    async ({draft_uuid, subject, body, to, cc, bcc, attachments, mailbox_uuid, body_format}) => {
        const options: any = {};
        if (subject !== undefined) options.subject = subject;
        if (body !== undefined) options.body = body;
        if (body_format !== undefined) options.bodyFormat = body_format;
        if (to !== undefined) options.to = to;
        if (cc !== undefined) options.cc = cc;
        if (bcc !== undefined) options.bcc = bcc;
        if (attachments !== undefined) options.attachments = attachments;
        
        const result = await mailClient.updateDraft(draft_uuid, options, mailbox_uuid);
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify(result, null, 2),
                },
            ],
        };
    },
);

server.tool(
    "mail_send_draft",
    "Send an existing email draft",
    {
        draft_uuid: z.string().describe("Draft UUID to send"),
        delay: z
            .number()
            .describe("Delay in seconds before sending (default: 0)")
            .default(0),
        mailbox_uuid: z
            .string()
            .describe("Mailbox UUID (optional)")
            .optional(),
    },
    { readOnlyHint: false },
    async ({draft_uuid, delay, mailbox_uuid}) => {
        const result = await mailClient.sendDraft(draft_uuid, delay, mailbox_uuid);
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify(result, null, 2),
                },
            ],
        };
    },
);

server.tool(
    "mail_delete_draft",
    "Delete an email draft",
    {
        draft_uuid: z.string().describe("Draft UUID to delete"),
        mailbox_uuid: z
            .string()
            .describe("Mailbox UUID (optional)")
            .optional(),
    },
    { readOnlyHint: false, destructiveHint: true },
    async ({draft_uuid, mailbox_uuid}) => {
        const result = await mailClient.deleteDraft(draft_uuid, mailbox_uuid);
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify(result, null, 2),
                },
            ],
        };
    },
);

server.tool(
    "mail_list_drafts",
    "List all drafts in the mailbox",
    {
        mailbox_uuid: z
            .string()
            .describe("Mailbox UUID (optional, uses primary if omitted)")
            .optional(),
    },
    { readOnlyHint: true, idempotentHint: true },
    async ({mailbox_uuid}) => {
        const drafts = await mailClient.listDrafts(mailbox_uuid);
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify(drafts, null, 2),
                },
            ],
        };
    },
);

server.tool(
    "mail_mark_email",
    "Mark one or more emails as read or unread",
    {
        folder_id: z.string().describe("Folder ID containing the messages"),
        message_ids: z
            .array(z.string())
            .describe("Message sequence UIDs (numeric, without @folder_id suffix)"),
        read: z
            .boolean()
            .describe("true to mark as read, false to mark as unread"),
        mailbox_uuid: z
            .string()
            .describe("Mailbox UUID (optional, uses primary if omitted)")
            .optional(),
    },
    { readOnlyHint: false },
    async ({folder_id, message_ids, read, mailbox_uuid}) => {
        const uuid = mailbox_uuid || await mailClient.getMailboxUuid();
        const result = await mailClient.markEmails(uuid, folder_id, message_ids, read);
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify(result, null, 2),
                },
            ],
        };
    },
);

server.tool(
    "mail_move_email",
    "Move one or more emails to a different folder",
    {
        message_ids: z
            .array(z.string())
            .describe("Message sequence UIDs (numeric, without @folder_id suffix)"),
        from_folder_id: z.string().describe("Source folder ID"),
        to_folder_id: z.string().describe("Destination folder ID"),
        mailbox_uuid: z
            .string()
            .describe("Mailbox UUID (optional, uses primary if omitted)")
            .optional(),
    },
    { readOnlyHint: false },
    async ({message_ids, from_folder_id, to_folder_id, mailbox_uuid}) => {
        const uuid = mailbox_uuid || await mailClient.getMailboxUuid();
        const result = await mailClient.moveEmails(uuid, message_ids, from_folder_id, to_folder_id);
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify(result, null, 2),
                },
            ],
        };
    },
);

server.tool(
    "mail_flag_email",
    "Flag (star) or unflag (unstar) one or more emails",
    {
        folder_id: z.string().describe("Folder ID containing the messages"),
        message_ids: z
            .array(z.string())
            .describe("Message sequence UIDs (numeric, without @folder_id suffix)"),
        flagged: z
            .boolean()
            .describe("true to star/flag, false to unstar/unflag"),
        mailbox_uuid: z
            .string()
            .describe("Mailbox UUID (optional, uses primary if omitted)")
            .optional(),
    },
    { readOnlyHint: false },
    async ({folder_id, message_ids, flagged, mailbox_uuid}) => {
        const uuid = mailbox_uuid || await mailClient.getMailboxUuid();
        const result = await mailClient.flagEmails(uuid, folder_id, message_ids, flagged);
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify(result, null, 2),
                },
            ],
        };
    },
);

server.tool(
    "mail_archive_email",
    "Archive one or more emails (move to the Archives folder)",
    {
        folder_id: z.string().describe("Folder ID currently containing the messages"),
        message_ids: z
            .array(z.string())
            .describe("Message sequence UIDs (numeric, without @folder_id suffix)"),
        mailbox_uuid: z
            .string()
            .describe("Mailbox UUID (optional, uses primary if omitted)")
            .optional(),
    },
    { readOnlyHint: false },
    async ({folder_id, message_ids, mailbox_uuid}) => {
        const uuid = mailbox_uuid || await mailClient.getMailboxUuid();
        const result = await mailClient.archiveEmails(uuid, folder_id, message_ids);
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify(result, null, 2),
                },
            ],
        };
    },
);

server.tool(
    "mail_delete_email",
    "Delete one or more emails (move to Trash by default, or permanently delete)",
    {
        folder_id: z.string().describe("Folder ID currently containing the messages"),
        message_ids: z
            .array(z.string())
            .describe("Message sequence UIDs (numeric, without @folder_id suffix)"),
        permanent: z
            .boolean()
            .describe("If true, permanently delete. If false (default), move to Trash.")
            .default(false),
        mailbox_uuid: z
            .string()
            .describe("Mailbox UUID (optional, uses primary if omitted)")
            .optional(),
    },
    { readOnlyHint: false, destructiveHint: true },
    async ({folder_id, message_ids, permanent, mailbox_uuid}) => {
        const uuid = mailbox_uuid || await mailClient.getMailboxUuid();
        const result = await mailClient.deleteEmails(uuid, folder_id, message_ids, permanent);
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify(result, null, 2),
                },
            ],
        };
    },
);

async function main() {
    const transport = new StdioServerTransport();
    await server.connect(transport);
}

main().catch((error) => {
    console.error("Fatal error in main():", error);
    process.exit(1);
});
