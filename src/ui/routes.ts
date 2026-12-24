import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, getSignedCookie, setCookie, setSignedCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import type { Access } from "../auth.ts";
import { domainOf, splitAddresses } from "../core/address.ts";
import { ConflictError, InvalidRequestError, reviewVersion, toView, type Mail, type MessageView, type ThreadStatus } from "../core/mail.ts";
import { CATCHALL, type Actor, type InboxerConfig, type Message, type Session } from "../types.ts";
import { S } from "./strings.ts";
import * as V from "./views.ts";

const SESSION_COOKIE = "inboxer_session";
const THEME_COOKIE = "inboxer_theme";
/** Browsers cap cookie lifetime at 400 days; the session cookie is re-issued on every request. */
const COOKIE_MAX_AGE = 400 * 24 * 60 * 60;
const THEMES = new Set<V.Theme>(["system", "light", "dark"]);
const TIME_ZONE_COOKIE = "inboxer_time_zone";
const HOUR_CYCLE_COOKIE = "inboxer_hour_cycle";
/** The browser's own time zone and hour cycle as `zone|cycle`, kept current by app.js; `auto` settings follow it. */
const LOCAL_CLOCK_COOKIE = "inboxer_local_clock";
const HOUR_CYCLES = new Set<string>(["h12", "h23"]);

export type UiEnv = { Variables: { session: Session; secret: string } };

function theme(c: Context): V.Theme {
    const value = getCookie(c, THEME_COOKIE) as V.Theme | undefined;
    return value && THEMES.has(value) ? value : "system";
}

function isTimeZone(value: string | undefined): value is string {
    if (!value) return false;
    try {
        new Intl.DateTimeFormat("en", { timeZone: value });
        return true;
    } catch {
        return false;
    }
}

const isHourCycle = (value: string | undefined): value is V.HourCycle => !!value && HOUR_CYCLES.has(value);

function clockSettings(c: Context): V.ClockSettings {
    const timeZone = getCookie(c, TIME_ZONE_COOKIE);
    const hourCycle = getCookie(c, HOUR_CYCLE_COOKIE);
    return { timeZone: isTimeZone(timeZone) ? timeZone : "auto", hourCycle: isHourCycle(hourCycle) ? hourCycle : "auto" };
}

/** The clock dates render in: the chosen settings, else the browser's, else UTC on a 24-hour clock until app.js reports it. */
function clock(c: Context): V.Clock {
    const settings = clockSettings(c);
    const [localZone, localCycle] = (getCookie(c, LOCAL_CLOCK_COOKIE) ?? "").split("|");
    return {
        timeZone: settings.timeZone !== "auto" ? settings.timeZone : isTimeZone(localZone) ? localZone : "UTC",
        hourCycle: settings.hourCycle !== "auto" ? settings.hourCycle : isHourCycle(localCycle) ? localCycle : "h23",
    };
}

/** The same-origin page a settings form was posted from, else the root. */
function back(c: Context): string {
    const referer = c.req.header("referer");
    return referer && new URL(referer).origin === new URL(c.req.url).origin ? new URL(referer).pathname + new URL(referer).search : "/";
}

function clientInfo(c: Context) {
    const forwarded = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
    return { ip: forwarded || c.req.header("x-real-ip") || null, userAgent: c.req.header("user-agent") ?? null };
}

function uiActor(session: Session): Actor {
    return { kind: "ui", name: session.label ?? session.id.slice(0, 12), scope: session.scope };
}

export function registerUi(app: Hono<UiEnv>, mail: Mail, access: Access, cfg: InboxerConfig): void {
    const secret = cfg.ui.cookieSecret;
    const cookieOptions = { httpOnly: true, secure: true, sameSite: "Lax", path: "/", maxAge: COOKIE_MAX_AGE } as const;

    const mailDomains = (mailboxes: { address: string; kind: string }[]): string[] =>
        [...new Set(mailboxes.filter(m => m.kind === "mail").map(m => domainOf(m.address)))];
    const mailboxesOf = (session: Session) => mail.listMailboxes(session.scope).filter(m => m.id !== CATCHALL);
    const hue = V.accentHue(mailDomains(mail.listMailboxes(null).filter(m => m.id !== CATCHALL)));
    const isChat = (mailbox: string): boolean => mail.kindOf(mailbox) === "chat";
    const own = (address: string): boolean => mail.isOwn(address);
    /** Recipients that are our own addresses are implied by the mailbox badge. */
    const shown = (m: MessageView): MessageView => ({
        ...m,
        to: m.to.filter(a => !own(a)),
        cc: m.cc.filter(a => !own(a)),
    });

    /** Mailboxes a session can start new mail from: the mail ones in its scope it may write in, but the catch-all. */
    const senders = (session: Session): V.Mailbox[] => mailboxesOf(session).filter(m => m.kind === "mail" && mail.uiCanWrite(m.id));
    const domainsOf = (session: Session): string[] => mailDomains(mailboxesOf(session));

    const page = async (c: Context<UiEnv>, title: string, body: V.View, current: V.Page, status: 200 | 400 | 401 | 404 = 200, fullScreen = false) => {
        const session = c.get("session");
        const shell = session
            ? { draftCount: (await mail.listDrafts(undefined, session.scope)).length, senders: senders(session) }
            : {};
        return c.html(V.layout(title, body, { theme: theme(c), hue, page: current, signedIn: !!session, fullScreen, maxUploadMb: cfg.ui.maxUploadMb, ...shell }), status);
    };

    // Sign-in: GET only shows a button, so link previews and scanners do not burn the link.
    // A used or expired link on a browser that is already signed in just opens the app.
    const signedInSession = async (c: Context<UiEnv>): Promise<Session | null> => {
        const value = await getSignedCookie(c, secret, SESSION_COOKIE);
        return value ? access.authenticate(value) : null;
    };

    app.get("/auth/:token", async c => {
        const valid = await access.isLinkValid(c.req.param("token"));
        if (!valid && (await signedInSession(c))) return c.redirect("/", 303);
        return page(c, S.signInTitle, V.signIn(c.req.param("token"), valid), null, valid ? 200 : 404);
    });

    app.post("/auth/:token", async c => {
        const signedIn = await access.consumeLoginLink(c.req.param("token"), clientInfo(c));
        if (!signedIn && (await signedInSession(c))) return c.redirect("/", 303);
        if (!signedIn) return page(c, S.signInTitle, V.signIn("", false), null, 404);
        await setSignedCookie(c, SESSION_COOKIE, signedIn.secret, secret, cookieOptions);
        return c.redirect(signedIn.next, 303);
    });

    app.post("/theme", async c => {
        const value = String((await c.req.parseBody()).theme ?? "") as V.Theme;
        if (!THEMES.has(value)) return c.text("Invalid theme", 400);
        setCookie(c, THEME_COOKIE, value, { path: "/", sameSite: "Lax", maxAge: COOKIE_MAX_AGE });
        return c.redirect(back(c), 303);
    });

    app.post("/clock", async c => {
        const body = await c.req.parseBody();
        for (const [field, cookie, valid] of [
            ["time_zone", TIME_ZONE_COOKIE, isTimeZone],
            ["hour_cycle", HOUR_CYCLE_COOKIE, isHourCycle],
        ] as const) {
            if (body[field] === undefined) continue;
            const value = String(body[field]);
            if (value !== "auto" && !valid(value)) return c.text(`Invalid ${field}`, 400);
            setCookie(c, cookie, value, { path: "/", sameSite: "Lax", maxAge: COOKIE_MAX_AGE });
        }
        return c.redirect(back(c), 303);
    });

    const ui = ["/", "/inbox", "/threads/*", "/drafts/*", "/attachments/*", "/compose", "/devices", "/devices/*", "/settings", "/logout", "/events"];
    for (const path of ui) {
        app.use(path, async (c, next) => {
            const value = await getSignedCookie(c, secret, SESSION_COOKIE);
            const session = value ? await access.authenticate(value) : null;
            if (!value || !session) {
                if (value) deleteCookie(c, SESSION_COOKIE, { path: "/" });
                return page(c, S.appName, V.message([S.notSignedIn, S.askForLink]), null, 401);
            }
            await setSignedCookie(c, SESSION_COOKIE, value, secret, cookieOptions);
            c.set("session", session);
            c.set("secret", value);
            await next();
        });
    }

    const card = (draft: Message, viewer: V.Clock, changed = false) =>
        mail.isSending(draft.id) ? V.sendingCard(draft) : V.draftCard(draft, mail.uiCanWrite(draft.mailbox), viewer, mail.outgoingBody(draft), mail.sendFailures.get(draft.id), changed);

    /** The card for a draft in whatever state it is now; once sent, its message in the thread. */
    const draftView = async (c: Context<UiEnv>, id: string): Promise<V.View> => {
        const draft = await mail.requireMessage(id, c.get("session").scope);
        if (draft.status === "discarded") return V.draftDone(id, S.discarded);
        if (draft.status !== "draft") return V.messageBubble(shown(toView(draft)), false, draft.html, clock(c));
        return card(draft, clock(c));
    };

    app.get("/", async c => {
        const session = c.get("session");
        const drafts = await mail.listDrafts(undefined, session.scope);
        return page(c, S.navDrafts, V.inboxPage(V.draftList(drafts, domainsOf(session), null, clock(c)), null), "drafts");
    });

    app.get("/drafts/:id", async c => {
        const session = c.get("session");
        const draft = await mail.requireMessage(c.req.param("id"), session.scope);
        if (draft.status !== "draft") return c.redirect(`/threads/${draft.thread_id}?status=all`, 303);
        const { thread, view } = await threadPane(c, draft.thread_id, "/");
        const drafts = await mail.listDrafts(undefined, session.scope);
        return page(c, thread.subject || S.navDrafts, V.inboxPage(V.draftList(drafts, domainsOf(session), draft.id, clock(c)), view), "drafts", 200, true);
    });

    app.get("/drafts/:id/card", async c => c.html(await draftView(c, c.req.param("id"))));

    app.get("/drafts/:id/edit", async c => {
        const draft = await mail.requireMessage(c.req.param("id"), c.get("session").scope);
        if (draft.status !== "draft" || draft.pending || mail.isSending(draft.id)) {
            c.header("HX-Refresh", "true");
            return c.body(null, 204);
        }
        const form = { to: draft.to.join(", "), cc: draft.cc.join(", "), bcc: draft.bcc.join(", "), subject: draft.subject, text: draft.text };
        return c.html(V.draftEditor(draft, form, null, isChat(draft.mailbox)));
    });

    app.post("/drafts/:id/save", async c => {
        const id = c.req.param("id");
        const body = await c.req.parseBody();
        const form = { to: String(body.to ?? ""), cc: String(body.cc ?? ""), bcc: String(body.bcc ?? ""), subject: String(body.subject ?? ""), text: String(body.text ?? "") };
        const actor = uiActor(c.get("session"));
        try {
            const saved = await mail.updateDraft(id, Number(body.version), {
                to: splitAddresses(form.to),
                cc: splitAddresses(form.cc),
                bcc: splitAddresses(form.bcc),
                subject: form.subject,
                text: form.text,
            }, actor);
            if (body.send === "1") await mail.schedule(id, "send", actor, reviewVersion(saved, String(body.attachment_ids ?? "")));
            c.header("HX-Refresh", "true");
            return c.html(await draftView(c, id));
        } catch (err) {
            if (err instanceof ConflictError) return c.html(V.draftEditor(err.current, form, err.current, isChat(err.current.mailbox)));
            if (err instanceof InvalidRequestError) return c.text(err.message, 400);
            throw err;
        }
    });

    /** Uploaded files within the size limit, and a message naming the last one over it. */
    const uploads = (body: Record<string, unknown>): { files: File[]; error: string | null } => {
        const all = ([] as unknown[]).concat(body.files ?? []).filter((f): f is File => f instanceof File && f.name !== "");
        const limit = cfg.ui.maxUploadMb * 1024 * 1024;
        const over = all.filter(f => f.size > limit).at(-1);
        return { files: all.filter(f => f.size <= limit), error: over ? `${over.name} ${S.tooLarge} ${cfg.ui.maxUploadMb} MB` : null };
    };
    const attachAll = async (draftId: string, files: File[], actor: Actor) => {
        const ids: string[] = [];
        for (const file of files) {
            const draft = await mail.attach(draftId, { filename: file.name, contentType: file.type, body: new Uint8Array(await file.arrayBuffer()) }, actor);
            ids.push(draft.attachments.at(-1)!.id);
        }
        return ids.join(".");
    };

    app.post("/drafts/:id/attachments", async c => {
        const id = c.req.param("id");
        const actor = uiActor(c.get("session"));
        const { files, error } = uploads(await c.req.parseBody({ all: true }));
        await attachAll(id, files, actor);
        return c.html(V.draftFiles(await mail.requireMessage(id, actor.scope), error));
    });

    app.post("/drafts/:id/attachments/:attachmentId/remove", async c => {
        const draft = await mail.detach(c.req.param("id"), c.req.param("attachmentId"), uiActor(c.get("session")));
        return c.html(V.draftFiles(draft, null));
    });

    // Send, discard and undo answer with the draft's current card, so a late click shows what happened.
    for (const path of ["send", "discard", "undo"] as const) {
        app.post(`/drafts/:id/${path}`, async c => {
            const id = c.req.param("id");
            try {
                const actor = uiActor(c.get("session"));
                if (path === "undo") await mail.undo(id, actor);
                else await mail.schedule(id, path, actor, String((await c.req.parseBody()).version));
            } catch (err) {
                if (err instanceof ConflictError) return c.html(card(err.current, clock(c), true));
                if (!(err instanceof InvalidRequestError)) throw err;
            }
            return c.html(await draftView(c, id));
        });
    }

    /** The inbox filter from the query, carried along when a thread opens beside the list. */
    const inboxFilter = (c: Context<UiEnv>): V.InboxFilter => {
        const requested = c.req.query("status");
        const status = requested === "all" || requested === "archived" ? requested : "unanswered";
        return { mailbox: c.req.query("mailbox") ?? "", status, q: c.req.query("q")?.trim() ?? "" };
    };

    const threadList = async (c: Context<UiEnv>, current: string | null): Promise<V.View> => {
        const session = c.get("session");
        const filter = inboxFilter(c);
        const threads = filter.q
            ? await mail.searchThreads(filter.q, filter.mailbox || undefined, session.scope, 200)
            : await mail.listThreads({ mailbox: filter.mailbox || undefined, status: filter.status as ThreadStatus, limit: 200 }, session.scope);
        const accounts = await mail.listAccounts(session.scope);
        return V.threadList(threads, { accounts, accountOf: t => mail.accountOf(t), addressOf: a => mail.addressOf(a), domains: domainsOf(session), filter, own, isChat, current, clock: clock(c) });
    };

    app.get("/inbox", async c => page(c, S.navInbox, V.inboxPage(await threadList(c, null), null), "inbox"));

    /** A thread with its drafts in place; opening it marks it read. */
    const threadPane = async (c: Context<UiEnv>, id: string, back: string) => {
        const session = c.get("session");
        let thread = await mail.requireThread(id, session.scope);
        if (thread.unread) {
            await mail.mark([id], { read: true }, uiActor(session));
            thread = await mail.requireThread(id, session.scope);
        }
        const { messages, context, contacts } = await mail.getThread(id, session.scope);
        const people = thread.participants.filter(p => !own(p));
        const viewer = clock(c);
        const entries = await Promise.all(messages.map(async m => {
            const stored = await mail.store.requireMessage(m.id);
            return {
                at: m.date,
                view: m.status === "draft" ? card(stored, viewer) : V.messageBubble(shown(m), people.length > 1, stored.html, viewer),
            };
        }));
        const account = mail.accountOf(thread);
        const chat = isChat(thread.mailbox);
        const reply = { allowed: messages.some(m => m.status !== "draft") && account !== CATCHALL && mail.uiCanWrite(thread.mailbox), replyAll: people.length > 1 && !chat };
        return { thread, view: V.threadView(thread, entries, { context, contacts }, { back, filter: inboxFilter(c), own, account, chat, reply, clock: viewer }) };
    };

    app.get("/threads/:id", async c => {
        const id = c.req.param("id");
        const { thread, view } = await threadPane(c, id, `/inbox?${V.inboxQuery(inboxFilter(c))}`);
        return page(c, thread.subject || S.navInbox, V.inboxPage(await threadList(c, id), view), "inbox", 200, true);
    });

    /** Replies to the latest message; a reply sent from here gets the same undo window as a draft. */
    /** The reply box's full form, for Cc, subject and files; nothing is created until it is posted. */
    app.get("/threads/:id/reply/full", async c => {
        const id = c.req.param("id");
        const scope = c.get("session").scope;
        const { messages } = await mail.getThread(id, scope);
        const latest = messages.filter(m => m.status !== "draft").at(-1);
        if (!latest) throw new InvalidRequestError(S.noReply);
        const reply = await mail.replyTo(latest.id, c.req.query("reply_all") === "1", scope);
        const fields = { to: reply.to.join(", "), cc: reply.cc.join(", "), subject: reply.subject, text: c.req.query("text") ?? "" };
        return c.html(V.replyForm(id, V.inboxQuery(inboxFilter(c)), latest.id, fields));
    });

    app.post("/threads/:id/reply/full", async c => {
        const actor = uiActor(c.get("session"));
        const body = await c.req.parseBody({ all: true });
        const { files, error } = uploads(body);
        if (error) return page(c, S.reply, V.message([error]), "inbox", 400);
        try {
            const draft = await mail.createDraft({
                replyToId: String(body.reply_to_id ?? ""),
                to: splitAddresses(String(body.to ?? "")),
                cc: splitAddresses(String(body.cc ?? "")),
                subject: String(body.subject ?? ""),
                text: String(body.text ?? ""),
            }, actor);
            const ids = await attachAll(draft.id, files, actor);
            if (body.action === "send") await mail.schedule(draft.id, "send", actor, reviewVersion(draft, ids));
        } catch (err) {
            if (err instanceof InvalidRequestError) return page(c, S.reply, V.message([err.message]), "inbox", 400);
            throw err;
        }
        return c.redirect(`/threads/${c.req.param("id")}?${V.inboxQuery(inboxFilter(c))}`, 303);
    });

    app.post("/threads/:id/reply", async c => {
        const id = c.req.param("id");
        const actor = uiActor(c.get("session"));
        const body = await c.req.parseBody();
        const text = String(body.text ?? "");
        const { messages } = await mail.getThread(id, actor.scope);
        const latest = messages.filter(m => m.status !== "draft").at(-1);
        const back = `/threads/${id}?${V.inboxQuery(inboxFilter(c))}`;
        if (!latest) return c.text(S.noReply, 400);
        if (!text.trim()) return c.text(S.emptyReply, 400);
        try {
            const draft = await mail.createDraft({ replyToId: latest.id, replyAll: body.reply_all === "1", text }, actor);
            if (body.action === "send") await mail.schedule(draft.id, "send", actor, reviewVersion(draft));
        } catch (err) {
            if (err instanceof InvalidRequestError) return page(c, S.reply, V.message([err.message]), "inbox", 400);
            throw err;
        }
        return c.redirect(back, 303);
    });

    app.post("/compose", async c => {
        const actor = uiActor(c.get("session"));
        const body = await c.req.parseBody({ all: true });
        const { files, error } = uploads(body);
        if (error) return page(c, S.newMail, V.message([error]), null, 400);
        try {
            const draft = await mail.createDraft({
                mailbox: String(body.mailbox ?? ""),
                to: splitAddresses(String(body.to ?? "")),
                cc: splitAddresses(String(body.cc ?? "")),
                subject: String(body.subject ?? ""),
                text: String(body.text ?? ""),
            }, actor);
            const ids = await attachAll(draft.id, files, actor);
            if (body.action === "send") await mail.schedule(draft.id, "send", actor, reviewVersion(draft, ids));
            return c.redirect(`/threads/${draft.thread_id}?status=all`, 303);
        } catch (err) {
            if (err instanceof InvalidRequestError) return page(c, S.newMail, V.message([err.message]), null, 400);
            throw err;
        }
    });

    app.post("/threads/:id/archive", async c => {
        const id = c.req.param("id");
        const archived = (await c.req.parseBody()).archived === "1";
        await mail.mark([id], { archived }, uiActor(c.get("session")));
        return c.html(V.archiveButton(await mail.store.requireThread(id)));
    });

    // Attachments are untrusted: only plain images and PDFs open in the browser, everything runs sandboxed.
    app.get("/attachments/:messageId/:attachmentId", async c => {
        const { meta, body } = await mail.getAttachment(c.req.param("messageId"), c.req.param("attachmentId"), c.get("session").scope);
        const opens = V.isPreviewable(meta.content_type) || meta.content_type === "application/pdf";
        return c.body(body as Uint8Array<ArrayBuffer>, 200, {
            "Content-Type": opens ? meta.content_type : "application/octet-stream",
            "Content-Disposition": `${opens ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(meta.filename)}`,
            "Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'",
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "private, max-age=31536000, immutable",
        });
    });

    app.get("/devices", async c => {
        const session = c.get("session");
        return page(c, S.navDevices, V.devicesPage(await access.listSessions(session.scope), session.id, a => mail.addressOf(a), clock(c)), "devices");
    });

    // Every write pings open pages, which refetch their live regions; the stream carries no mail data.
    app.get("/events", c => streamSSE(c, async stream => {
        const ping = () => void stream.writeSSE({ event: "change", data: "1" });
        mail.changes.addEventListener("change", ping);
        await new Promise<void>(resolve => stream.onAbort(resolve));
        mail.changes.removeEventListener("change", ping);
    }));

    app.get("/settings", async c => page(c, S.navSettings, V.settingsPage(theme(c), clockSettings(c), clock(c)), "settings"));

    app.post("/devices/:id/revoke", async c => {
        await access.revokeSession(c.req.param("id"), uiActor(c.get("session")));
        return c.body(null, 200);
    });

    app.post("/logout", async c => {
        const session = c.get("session");
        await access.revokeSession(session.id, uiActor(session), "session.logout");
        deleteCookie(c, SESSION_COOKIE, { path: "/", secure: true });
        return c.html(V.layout(S.signedOut, V.message([S.signedOut]), { theme: theme(c), hue, page: null, signedIn: false }));
    });
}
