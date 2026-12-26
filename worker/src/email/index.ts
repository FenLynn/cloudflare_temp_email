import { Context } from "hono";

import { getBooleanValue, getJsonSetting } from "../utils";
import { sendMailToTelegram } from "../telegram_api";
import { auto_reply } from "./auto_reply";
import { isBlocked } from "./black_list";
import { triggerWebhook, triggerAnotherWorker, commonParseMail } from "../common";
import { check_if_junk_mail } from "./check_junk";
import { remove_attachment_if_need } from "./check_attachment";
import { extractEmailInfo } from "./ai_extract";
import { forwardEmail } from "./forward";
import { EmailRuleSettings } from "../models";
import { CONSTANTS } from "../constants";
import { ensureMailEvents, dispatchMailEvents } from "../mail-events";
import { acceptDotReply } from "../dot-mail";


async function email(message: ForwardableEmailMessage, env: Bindings, ctx: ExecutionContext) {
    if (await isBlocked(message.from, env)) {
        message.setReject("Reject from address");
        console.log(`Reject message from ${message.from} to ${message.to}`);
        return;
    }
    const dotCandidate = /^dot@/i.test(message.to) && !getBooleanValue(env.REMOVE_ALL_ATTACHMENT) &&
        /@(?:[a-z0-9-]{1,63}\.)?dotmail\.com\b/i.test(message.headers.get('From') || '');
    const source = new Response(message.raw);
    const raw = dotCandidate ? await source.arrayBuffer() : await source.text();
    // Junk checks use headers only. Don't decode a large attachment twice in a Worker.
    const checkContext: ParsedEmailContext = {
        rawEmail: typeof raw === 'string' ? raw : new TextDecoder().decode(raw.slice(0, 96 * 1024)).split(/\r?\n\r?\n/,1)[0] + '\r\n\r\n'
    };

    // check if junk mail
    try {
        const is_junk = await check_if_junk_mail(env, message.to, checkContext, message.headers.get("Message-ID"));
        if (is_junk) {
            message.setReject("Junk mail");
            console.log(`Junk mail from ${message.from} to ${message.to}`);
            return;
        }
    } catch (error) {
        console.error("check junk mail error", error);
    }

    // check if unknown address mail
    try {
        const emailRuleSettings = await getJsonSetting<EmailRuleSettings>(
            { env: env } as Context<HonoCustomType>, CONSTANTS.EMAIL_RULE_SETTINGS_KEY
        );
        if (emailRuleSettings?.blockReceiveUnknowAddressEmail) {
            const db_address_id = await env.DB.prepare(
                `SELECT id FROM address where name = ? `
            ).bind(message.to).first("id");
            if (!db_address_id) {
                message.setReject("Unknown address");
                console.log(`Unknown address mail from ${message.from} to ${message.to}`);
                return;
            }
        }
    } catch (error) {
        console.error("check unknown address mail error", error);
    }

    // Do not turn an archive error into an ordinary notification or strip the file.
    if (dotCandidate) {
        try {
            if (await acceptDotReply(env.DB, message.to, raw, env.R2)) return;
        } catch {
            message.setReject('Dot archive temporarily unavailable. Please resend later.');
            return;
        }
    }
    const rawEmail = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
    const parsedEmailContext: ParsedEmailContext = dotCandidate ? {rawEmail} : checkContext;

    // remove attachment if configured or size > 2MB
    try {
        await remove_attachment_if_need(env, parsedEmailContext, message.from, message.to, message.rawSize);
    } catch (error) {
        console.error("remove attachment error", error);
    }

    const message_id = message.headers.get("Message-ID");
    // save email
    try {
        if (env.MAIL_EVENTS_ENABLED === true || env.MAIL_EVENTS_ENABLED === 'true') await ensureMailEvents(env);
        const { success, meta } = await env.DB.prepare(
            `INSERT INTO raw_mails (source, address, raw, message_id) VALUES (?, ?, ?, ?)`
        ).bind(
            message.from, message.to, parsedEmailContext.rawEmail, message_id
        ).run();
        if (!success) {
            message.setReject(`Failed save message to ${message.to}`);
            console.error(`Failed save message from ${message.from} to ${message.to}`);
            return;
        }
        // Do not await calendar/provider work on the inbound mail path. The
        // outbox was inserted atomically with this message, so a failed RPC is
        // recoverable by the Dashboard's existing 15-minute clock.
        ctx.waitUntil(dispatchMailEvents(env, Number(meta.last_row_id)).catch(() => console.error('Mail event dispatch failed')));
    }
    catch (error) {
        console.error("save email error", error);
        message.setReject('Mailbox temporarily unavailable');
        return;
    }

    // forward email
    await forwardEmail(message, env);

    // send email to telegram
    try {
        await sendMailToTelegram(
            { env: env } as Context<HonoCustomType>,
            message.to, parsedEmailContext, message_id);
    } catch (error) {
        console.error("send mail to telegram error", error);
    }

    // send webhook
    try {
        await triggerWebhook(
            { env: env } as Context<HonoCustomType>,
            message.to, parsedEmailContext, message_id
        );
    } catch (error) {
        console.error("send webhook error", error);
    }

    // trigger another worker
    try {
        const parsedEmail = (await commonParseMail(parsedEmailContext));
        const parsedText = parsedEmail?.text ?? ""
        const rpcEmail: RPCEmailMessage = {
            from: message.from,
            to: message.to,
            rawEmail: rawEmail,
            headers: message.headers
        }
        await triggerAnotherWorker({ env: env } as Context<HonoCustomType>, rpcEmail, parsedText);
    } catch (error) {
        console.error("trigger another worker error", error);
    }

    // auto reply email
    await auto_reply(message, env);

    // AI email content extraction
    await extractEmailInfo(parsedEmailContext, env, message_id, message.to);
}

export { email }
