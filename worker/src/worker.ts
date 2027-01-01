import { Context, Hono } from 'hono'
import { cors } from 'hono/cors';
import { jwt } from 'hono/jwt'
import { Jwt } from 'hono/utils/jwt'
import { WorkerEntrypoint } from 'cloudflare:workers'
import { getDashboardInbox } from './dashboard-inbox';

import { api as commonApi } from './commom_api';
import { api as openAuthApi } from './open_api/auth';
import { api as mailsApi } from './mails_api'
import { api as userApi } from './user_api';
import { api as adminApi } from './admin_api';
import { api as apiSendMail, sendMail, dotDeliveryEvent } from './mails_api/send_mail_api'
import { getDomains } from './utils'
import { readDot, sendDot, sendDotUpload, downloadDot, controlDotQueue, runDueDot } from './dot-mail'
import { readSharedFile } from './dot-transfer'
import { manageDot } from './dot-storage'
import { api as telegramApi } from './telegram_api'

import i18n from './i18n';
import { email } from './email';
import { scheduled } from './scheduled';
import { dotNotices, type Receipt } from './dot-notices';
import { indexKey as dotIndexKey } from './dot-catalog';
import { getPasswords, getBooleanValue, getStringArray, checkIsAdmin } from './utils';
import { checkAccessControl } from './ip_blacklist';
import { getMailNotifications, getMailNotificationStatus, getMailMessages, getMailMessage } from './admin_api/admin_mail_api';
import { listPendingMailEvents, acknowledgeMailEvent, readMailEventReference, markMailEventRead, mailEventStatus } from './mail-events';

const API_PATHS = [
	"/api/",
	"/open_api/",
	"/user_api/",
	"/admin/",
	"/telegram/",
	"/external/",
];

const app = new Hono<HonoCustomType>()
//cors
app.use('/*', cors());
// error handler
app.onError((err, c) => {
	console.error(err)
	return c.text(`${err.name} ${err.message}`, 500)
})
// global middlewares
app.use('/*', async (c, next) => {

	// check if the request is for static files
	if (c.env.ASSETS && !API_PATHS.some(path => c.req.path.startsWith(path))) {
		const url = new URL(c.req.raw.url);
		if (!url.pathname.includes('.')) {
			url.pathname = ""
		}
		return c.env.ASSETS.fetch(url);
	}

	// save language in context
	const lang = c.req.raw.headers.get("x-lang");
	if (lang) { c.set("lang", lang); }
	const msgs = i18n.getMessages(lang || c.env.DEFAULT_LANG);

	// check header x-custom-auth
	const passwords = getPasswords(c);
	if (!c.req.path.startsWith("/open_api") && !c.req.path.startsWith("/telegram/") && passwords && passwords.length > 0) {
		const auth = c.req.raw.headers.get("x-custom-auth");
		if (!auth || !passwords.includes(auth)) {
			return c.text(msgs.CustomAuthPasswordMsg, 401)
		}
	}

	// rate limit for specific endpoints
	if (
		c.req.path.startsWith("/api/new_address")
		|| c.req.path.startsWith("/api/send_mail")
		|| c.req.path.startsWith("/external/api/send_mail")
		|| c.req.path.startsWith("/user_api/register")
		|| c.req.path.startsWith("/user_api/verify_code")
	) {
		const reqIp = c.req.raw.headers.get("cf-connecting-ip")
		if (reqIp && c.env.RATE_LIMITER) {
			const { success } = await c.env.RATE_LIMITER.limit(
				{ key: `${c.req.path}|${reqIp}` }
			)
			if (!success) {
				return c.text(`IP=${reqIp} Rate limit exceeded for ${c.req.path}`, 429)
			}
		}
		// Check access control (blacklist and daily limit)
		const accessControlResponse = await checkAccessControl(c);
		if (accessControlResponse) {
			return accessControlResponse;
		}
	}
	// webhook check
	if (
		c.req.path.startsWith("/api/webhook")
		|| c.req.path.startsWith("/admin/webhook")
		|| c.req.path.startsWith("/admin/mail_webhook")
	) {
		if (!c.env.KV) {
			return c.text(msgs.KVNotAvailableMsg, 400);
		}
		if (!getBooleanValue(c.env.ENABLE_WEBHOOK)) {
			return c.text(msgs.WebhookNotEnabledMsg, 403);
		}
	}
	if (!c.env.DB) {
		return c.text(msgs.DBNotAvailableMsg, 400);
	}
	if (!c.env.JWT_SECRET) {
		return c.text(msgs.JWTSecretNotSetMsg, 400);
	}
	await next()
});

const checkUserPayload = async (
	c: Context<HonoCustomType>
): Promise<void> => {
	try {
		const token = c.req.raw.headers.get("x-user-token");
		if (!token) return;
		const payload = await Jwt.verify(token, c.env.JWT_SECRET, "HS256");
		// check expired
		if (!payload.exp) return;
		// exp is in seconds
		if (payload.exp < Math.floor(Date.now() / 1000)) {
			return;
		}
		c.set("userPayload", payload as UserPayload);
	} catch (e) {
		console.error(e);
	}
}

const checkoutUserRolePayload = async (
	c: Context<HonoCustomType>
): Promise<void> => {
	try {
		const token = c.req.raw.headers.get("x-user-access-token");
		if (!token) return;
		const payload = await Jwt.verify(token, c.env.JWT_SECRET, "HS256");
		// check expired
		if (!payload.exp) return;
		// exp is in seconds
		if (payload.exp < Math.floor(Date.now() / 1000)) {
			return;
		}
		if (typeof payload?.user_role !== "string") return;
		c.set("userRolePayload", payload.user_role);
	} catch (e) {
		console.error(e);
	}
}

// api auth
app.use('/api/*', async (c, next) => {
	if (c.req.path.startsWith("/api/new_address")) {
		await checkUserPayload(c);
		await next();
		return;
	}
	if (c.req.path.startsWith("/api/settings")
		|| c.req.path.startsWith("/api/send_mail")
	) {
		await checkoutUserRolePayload(c);
	}
	if (c.req.path.startsWith("/api/address_login")) {
		await next();
		return;
	}

	try {
		return await jwt({ secret: c.env.JWT_SECRET, alg: "HS256" })(c, next);
	} catch (e) {
		console.warn(e);
		const lang = c.get("lang") || c.env.DEFAULT_LANG;
		const msgs = i18n.getMessages(lang);
		return c.text(msgs.InvalidAddressCredentialMsg, 401)
	}
});
// user_api auth
app.use('/user_api/*', async (c, next) => {
	if (
		c.req.path.startsWith("/user_api/open_settings")
		|| c.req.path.startsWith("/user_api/register")
		|| c.req.path.startsWith("/user_api/login")
		|| c.req.path.startsWith("/user_api/verify_code")
		|| c.req.path.startsWith("/user_api/passkey/authenticate_")
		|| c.req.path.startsWith("/user_api/oauth2")
	) {
		await next();
		return;
	}

	const lang = c.req.raw.headers.get("x-lang") || c.env.DEFAULT_LANG;
	const msgs = i18n.getMessages(lang);

	try {
		const token = c.req.raw.headers.get("x-user-token");
		if (!token) return c.text(msgs.UserTokenExpiredMsg, 401)
		const payload = await Jwt.verify(token, c.env.JWT_SECRET, "HS256");
		// check expired
		if (!payload.exp) return c.text(msgs.UserTokenExpiredMsg, 401);
		// exp is in seconds
		if (payload.exp < Math.floor(Date.now() / 1000)) {
			return c.text(msgs.UserTokenExpiredMsg, 401)
		}
		c.set("userPayload", payload as UserPayload);
	} catch (e) {
		console.error(e);
		return c.text(msgs.UserTokenExpiredMsg, 401)
	}
	if (c.req.path.startsWith("/user_api/bind_address")) {
		await checkoutUserRolePayload(c);
	}
	if (c.req.path.startsWith('/user_api/bind_address')
		&& c.req.method === 'POST'
	) {
		return jwt({ secret: c.env.JWT_SECRET, alg: "HS256" })(c, next);
	}
	await next();
});
// admin auth
app.use('/admin/*', async (c, next) => {

	// check header x-admin-auth
	if (checkIsAdmin(c)) {
		await next();
		return;
	}
	const lang = c.req.raw.headers.get("x-lang") || c.env.DEFAULT_LANG;
	const msgs = i18n.getMessages(lang);
	// check if user is admin
	const access_token = c.req.raw.headers.get("x-user-access-token");
	if (c.env.ADMIN_USER_ROLE && access_token) {
		try {
			const payload = await Jwt.verify(access_token, c.env.JWT_SECRET, "HS256");
			// check expired
			if (!payload.exp) return c.text(msgs.UserAcceesTokenExpiredMsg, 401);
			// exp is in seconds
			if (payload.exp < Math.floor(Date.now() / 1000)) {
				return c.text(msgs.UserAcceesTokenExpiredMsg, 401)
			}
			if (payload.user_role !== c.env.ADMIN_USER_ROLE) {
				return c.text(msgs.UserRoleIsNotAdminMsg, 401)
			}
			await next();
			return;
		} catch (e) {
			console.error(e);
		}
	}

	// disable admin api check
	if (getBooleanValue(c.env.DISABLE_ADMIN_PASSWORD_CHECK)) {
		await next();
		return;
	}

	return c.text(msgs.NeedAdminPasswordMsg, 401)
});


app.route('/', commonApi)
app.route('/', openAuthApi)
app.route('/', mailsApi)
app.route('/', userApi)
app.route('/', adminApi)
app.route('/', apiSendMail)
app.route('/', telegramApi)

const health_check = async (c: Context<HonoCustomType>) => {
	const lang = c.req.raw.headers.get("x-lang") || c.env.DEFAULT_LANG;
	const msgs = i18n.getMessages(lang);
	if (!c.env.DB) {
		return c.text(msgs.DBNotAvailableMsg, 400);
	}
	if (!c.env.JWT_SECRET) {
		return c.text(msgs.JWTSecretNotSetMsg, 400);
	}
	if (getStringArray(c.env.DOMAINS).length === 0) {
		return c.text(msgs.DomainsNotSetMsg, 400);
	}
	return c.text("OK");
}

app.get('/', health_check)
app.get('/health_check', health_check)
app.all('/*', async c => c.text("Not Found", 404))

function dotSender(env:Bindings,executionCtx:ExecutionContext) {
    const c = {env,executionCtx,get:()=>undefined,req:{raw:new Request('https://dot.internal/')}} as unknown as Context<HonoCustomType>;
    const deliver:Parameters<typeof sendDot>[3]=async mail=>{
        let id:string|undefined;
        await sendMail(c, mail.sender, {
            from_name:'', to_name:'', to_mail:mail.peer, content:mail.text, subject:mail.subject, is_html:false,
        }, {isAdmin:true,threadHeaders:mail.headers,dotFiles:mail.attachments,dotArchive:true,dotAccepted:value=>{id=value}});
        return id;
    };
    return {domains:getDomains(c),deliver};
}

// Cron can only ask to check the clock. No access to the inbox or force-send.
export class DotQueueEntrypoint extends WorkerEntrypoint<Bindings> {
    async runDueDot() {
        if (!this.env.R2) return;
        const {domains,deliver}=dotSender(this.env,this.ctx);
        await runDueDot(this.env.R2,domains,deliver,(sender,id)=>dotDeliveryEvent(this.env,sender,id));
    }
}

export class DashboardMailEntrypoint extends WorkerEntrypoint<Bindings> {
    async dotNotices(read?:Receipt) {
        return dotNotices(this.env.R2,read);
    }
    // Internal service binding only. Never mount this as a public mail API.
    async getDotChat(input: Parameters<typeof readDot>[2]) {
        const c = { env:this.env } as Context<HonoCustomType>;
        return readDot(this.env.DB, getDomains(c), input, this.env.R2);
    }
    async getDotFile(seq:number, index?:number) {
        return downloadDot(this.env.DB,this.env.R2,seq,index);
    }
    async manageDot(input: Parameters<typeof manageDot>[2]) {
        return manageDot(this.env.DB, this.env.R2, input);
    }
    // A separate method prevents an older deployment silently sending just the text.
    async sendDotWithFiles(input: Parameters<typeof sendDot>[2]) {
        if (!input.files?.length) return {error:'附件不能为空'};
        return this.sendDotTask(input);
    }
    async readDotShare(ticket:string,head:boolean) {
        return readSharedFile(this.env.R2,ticket,head);
    }
    async sendDotUpload(stream:ReadableStream<Uint8Array>,length:number,base:string,trial?:string[]) {
        const {domains,deliver}=dotSender(this.env,this.ctx);
        return sendDotUpload(this.env.DB,domains,stream,length,base,deliver,this.env.R2,trial);
    }
    async sendDotTask(input: Parameters<typeof sendDot>[2]) {
        // Old tabs cannot display the link disclosure or provide a trusted link base.
        if (input.files!==undefined) return {error:'附件已改为 5 天链接，请刷新工作台后重新选择文件，未发送'};
        const {domains,deliver}=dotSender(this.env,this.ctx);
        return sendDot(this.env.DB,domains,input,deliver,this.env.R2);
    }
    async controlDotQueue(input:Parameters<typeof controlDotQueue>[3]) {
        if (!this.env.R2) return {error:'存储不可用'};
        const {domains,deliver}=dotSender(this.env,this.ctx);
        return controlDotQueue(this.env.R2,domains,deliver,input);
    }

    async getInboxPage(input: { address?: string; limit?: number; offset?: number }) { return getDashboardInbox(this.env, input); }
	async markEventRead(id: string) { return markMailEventRead(this.env, id); }
	async getPendingEvents(limit = 20) { return listPendingMailEvents(this.env, limit); }
	async acknowledgeEvent(id: string) { return acknowledgeMailEvent(this.env, id); }
	async getEventStatus() { return mailEventStatus(this.env); }
	async getEventMail(id: string) {
		const row = await readMailEventReference(this.env, id);
		return row ? getMailMessage(this.env, row.id) : null;
	}
	async getNotifications(limit = 8) {
		return getMailNotifications(this.env, limit);
	}

	async getNotificationStatus(seenId = 0, countFromStart = false, includeDot = false) {
		const mail = getMailNotificationStatus(this.env, seenId, countFromStart);
		if (!includeDot || !this.env.R2) return mail;
		const pulse = this.env.R2.head(dotIndexKey).then(obj=>obj?.customMetadata?.unread || '').catch(()=>undefined);
		const [status,dotPulse] = await Promise.all([mail,pulse]);
		return {...status,dotPulse};
	}

	async getMailMessages(address: string, afterId = 0, limit = 20) {
		return getMailMessages(this.env, address, afterId, limit);
	}

	async getMailMessage(id: number) {
		return getMailMessage(this.env, id);
	}
}

export default {
	fetch: app.fetch,
	email: email,
	scheduled: scheduled,
}
