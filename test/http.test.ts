import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createLoginLink } from "../src/index.ts";
import { FEEDBACK_TOKEN, startHarness, TOKEN, testConfig, webhook, type Harness } from "./helpers.ts";

const BASE = "http://localhost";
const NativeResponse = globalThis.Response;

async function mcpClient(h: Harness, token = TOKEN): Promise<Client> {
    const client = new Client({ name: "test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
        fetch: (input, init) => h.inboxer.fetch(new Request(input, init)),
    });
    await client.connect(transport);
    return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    return { error: !!res.isError, data: JSON.parse(text) };
}

function req(h: Harness, path: string, init: RequestInit & { cookie?: string } = {}) {
    const headers = new Headers(init.headers);
    if (init.cookie) headers.set("cookie", init.cookie);
    return h.inboxer.fetch(new Request(BASE + path, { ...init, headers }));
}

function sessionCookie(res: Response): string {
    const header = res.headers.get("set-cookie") ?? "";
    const match = /inboxer_session=[^;]+/.exec(header);
    assert.ok(match, `no session cookie in ${header}`);
    return match[0];
}

async function signIn(h: Harness): Promise<string> {
    const client = await mcpClient(h);
    const { data } = await call(client, "create_login_link", { label: "laptop" });
    await client.close();
    const res = await req(h, new URL(data.url).pathname, { method: "POST" });
    assert.equal(res.status, 303);
    return sessionCookie(res);
}

describe("http", () => {
    let h: Harness;
    beforeEach(async () => { h = await startHarness(); });
    afterEach(async () => { await h.close(); });

    test("leaves the host's globals alone, so fetch works under Bun.serve and handler under node:http", async () => {
        assert.equal(globalThis.Response, NativeResponse);
        assert.ok((await req(h, "/")) instanceof NativeResponse);

        const server = createServer(h.inboxer.handler);
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        try {
            const { port } = server.address() as AddressInfo;
            assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 401);
        } finally {
            await new Promise(resolve => server.close(resolve));
        }
    });

    test("webhook: 401 on a bad signature, 404 for another provider, ingests once", async () => {
        h.provider.addInbound({ providerId: "in-1" });
        assert.equal((await webhook(h, [{ type: "message", providerId: "in-1" }], "bad")).status, 401);
        const other = await req(h, "/webhooks/resend", { method: "POST", body: "[]" });
        assert.equal(other.status, 404);
        assert.equal((await webhook(h, [{ type: "message", providerId: "in-1" }])).status, 200);
        assert.equal((await webhook(h, [{ type: "message", providerId: "in-1" }])).status, 200);

        const client = await mcpClient(h);
        const { data } = await call(client, "list_threads");
        assert.equal(data.length, 1);
        await client.close();
    });

    test("webhook answers 500 when processing fails, so the provider retries", async () => {
        const res = await webhook(h, [{ type: "message", providerId: "missing" }]);
        assert.equal(res.status, 500);
    });

    test("mcp rejects unknown bearers and records the token name as actor", async () => {
        const res = await req(h, "/mcp", { method: "POST", headers: { Authorization: "Bearer nope", "content-type": "application/json" }, body: "{}" });
        assert.equal(res.status, 401);

        const client = await mcpClient(h);
        const tools = (await client.listTools()).tools.map(t => t.name);
        for (const name of ["list_mailboxes", "list_threads", "search", "get_thread", "label", "mark", "create_draft", "update_draft",
            "list_drafts", "discard_draft", "send_draft", "send", "reply", "get_attachment", "create_login_link", "list_sessions", "revoke_session",
            "get_contact", "set_contact", "set_thread_meta"]) {
            assert.ok(tools.includes(name), `missing tool ${name}`);
        }

        h.provider.addInbound({ providerId: "q" });
        await webhook(h, [{ type: "message", providerId: "q" }]);
        const [thread] = (await call(client, "list_threads", { mailbox: "support" })).data;
        const { data: full } = await call(client, "get_thread", { thread_id: thread.id });
        const { data: draft } = await call(client, "create_draft", { reply_to_id: full.messages[0].id, text: "Seven days.", note: "extend trial first" });
        assert.equal(draft.version, 1);
        assert.equal(draft.url, `http://localhost:4000/threads/${thread.id}#draft-${draft.id}`);
        assert.equal(thread.url, `http://localhost:4000/threads/${thread.id}`);
        const stale = await call(client, "update_draft", { id: draft.id, version: 0, text: "x" });
        assert.equal(stale.error, true);
        assert.equal(stale.data.current.version, 1);
        const { data: sent } = await call(client, "send_draft", { id: draft.id });
        assert.equal(sent.status, "sent");
        assert.equal(sent.url, `http://localhost:4000/threads/${thread.id}`);
        await client.close();
    });

    test("a login link: GET does not consume it, only one POST wins, then it is gone", async () => {
        const client = await mcpClient(h);
        const { data } = await call(client, "create_login_link", { label: "phone" });
        await client.close();
        const path = new URL(data.url).pathname;

        assert.equal((await req(h, path)).status, 200);
        assert.equal((await req(h, path)).status, 200);

        const results = await Promise.all([req(h, path, { method: "POST" }), req(h, path, { method: "POST" })]);
        assert.deepEqual(results.map(r => r.status).sort(), [303, 404]);
        assert.equal((await req(h, path)).status, 404);
        assert.match(await (await req(h, path)).text(), /already used or expired/);
    });

    test("a login link with a thread lands on that thread", async () => {
        h.provider.addInbound({ providerId: "q" });
        await webhook(h, [{ type: "message", providerId: "q" }]);
        const client = await mcpClient(h);
        const [thread] = (await call(client, "list_threads")).data;
        const { data } = await call(client, "create_login_link", { thread_id: thread.id });
        const unknown = await call(client, "create_login_link", { thread_id: "nope" });
        await client.close();
        assert.equal(unknown.error, true);

        const res = await req(h, new URL(data.url).pathname, { method: "POST" });
        assert.equal(res.status, 303);
        assert.equal(res.headers.get("location"), `/threads/${thread.id}`);
        assert.equal((await req(h, `/threads/${thread.id}`, { cookie: sessionCookie(res) })).status, 200);
    });

    test("a used link opens the app on a browser that is already signed in", async () => {
        const link = await createLoginLink(testConfig(h.dataDir), {});
        const path = new URL(link.url).pathname;
        const cookie = sessionCookie(await req(h, path, { method: "POST" }));

        for (const method of ["GET", "POST"]) {
            const res = await req(h, path, { method, cookie });
            assert.equal(res.status, 303);
            assert.equal(res.headers.get("location"), "/");
            assert.equal((await req(h, path, { method })).status, 404);
        }
    });

    test("createLoginLink mints a link from a script, without an MCP client", async () => {
        h.provider.addInbound({ providerId: "q" });
        await webhook(h, [{ type: "message", providerId: "q" }]);
        const client = await mcpClient(h);
        const [thread] = (await call(client, "list_threads")).data;

        const link = await createLoginLink(testConfig(h.dataDir), { label: "server", threadId: thread.id });
        assert.ok(link.url.startsWith("http://localhost:4000/auth/"));
        const res = await req(h, new URL(link.url).pathname, { method: "POST" });
        assert.equal(res.headers.get("location"), `/threads/${thread.id}`);
        const { data: sessions } = await call(client, "list_sessions");
        assert.deepEqual(sessions.map((s: { label: string; scope: unknown }) => [s.label, s.scope]), [["server", null]]);
        await client.close();
    });

    test("the UI needs a session; sessions are independent and revocable", async () => {
        assert.equal((await req(h, "/")).status, 401);
        const laptop = await signIn(h);
        const phone = await signIn(h);

        const home = await req(h, "/", { cookie: laptop });
        assert.equal(home.status, 200);
        assert.ok(home.headers.get("set-cookie")?.includes("Max-Age=34560000"), "cookie is re-issued");

        const client = await mcpClient(h);
        const { data: sessions } = await call(client, "list_sessions");
        assert.equal(sessions.length, 2);
        const devices = await (await req(h, "/devices", { cookie: phone })).text();
        assert.equal(devices.match(/action="\/logout"/g)?.length, 1, "own session offers log out");
        assert.equal(devices.match(/\/revoke"/g)?.length, 1, "other session offers revoke");
        await req(h, "/logout", { method: "POST", cookie: phone });
        assert.equal((await req(h, "/", { cookie: phone })).status, 401);
        assert.equal((await req(h, "/", { cookie: laptop })).status, 200);

        const { data: remaining } = await call(client, "list_sessions");
        await call(client, "revoke_session", { id: remaining[0].id });
        assert.equal((await req(h, "/", { cookie: laptop })).status, 401);
        await client.close();
    });

    test("labels set over MCP narrow search, and the inbox searches every thread", async () => {
        h.provider.addInbound({ providerId: "a", subject: "Refund request", text: "please refund my order" });
        h.provider.addInbound({ providerId: "b", from: "bob@other.test", subject: "Shipping", text: "where is my order" });
        await webhook(h, [{ type: "message", providerId: "a" }, { type: "message", providerId: "b" }]);
        const client = await mcpClient(h);
        const refund = (await call(client, "search", { query: "refund" })).data[0];
        await call(client, "label", { ids: [refund.thread_id], add: ["billing"] });
        await call(client, "mark", { ids: [refund.thread_id], archived: true });
        assert.deepEqual((await call(client, "search", { query: "order", labels: ["Billing"] })).data.map((m: { id: string }) => m.id), [refund.id]);
        assert.deepEqual((await call(client, "search", { labels: ["billing"] })).data[0].labels, ["billing"]);
        await client.close();

        const cookie = await signIn(h);
        const found = await (await req(h, "/inbox?q=refund", { cookie })).text();
        assert.ok(found.includes("Refund request"), "an archived thread is found");
        assert.ok(!found.includes("Shipping"));
        assert.ok(found.includes(`href="/threads/${refund.thread_id}?status=unanswered&amp;q=refund"`));
        assert.ok((await (await req(h, "/inbox?q=order", { cookie })).text()).includes("Shipping"));
        assert.ok((await (await req(h, "/inbox?q=%3F%3F", { cookie })).text()).includes("No threads."));
    });

    test("a mailbox token sees only its mailbox, and so do the browsers it signs in", async () => {
        h.provider.addInbound({ providerId: "s", subject: "Support question" });
        h.provider.addInbound({ providerId: "f", from: "bob@other.test", to: ["feedback@inboxer.test"], subject: "Feedback idea" });
        await webhook(h, [{ type: "message", providerId: "s" }, { type: "message", providerId: "f" }]);
        const admin = await mcpClient(h);
        const bot = await mcpClient(h, FEEDBACK_TOKEN);

        const { data: mailboxes } = await call(bot, "list_mailboxes");
        assert.deepEqual(mailboxes.map((m: { id: string }) => m.id), ["feedback"]);
        const { data: threads } = await call(bot, "list_threads", { status: "all" });
        assert.deepEqual(threads.map((t: { subject: string }) => t.subject), ["Feedback idea"]);
        const support = (await call(admin, "list_threads", { mailbox: "support" })).data[0];
        assert.match((await call(bot, "get_thread", { thread_id: support.id })).data.error, /not found/);
        assert.equal((await call(bot, "create_login_link", { thread_id: support.id })).error, true);

        await signIn(h);
        const { data: link } = await call(bot, "create_login_link", { label: "feedback phone" });
        const cookie = sessionCookie(await req(h, new URL(link.url).pathname, { method: "POST" }));
        const inbox = await (await req(h, "/inbox?status=all", { cookie })).text();
        assert.ok(inbox.includes("Feedback idea"));
        assert.ok(!inbox.includes("Support question"));
        assert.equal((await req(h, `/threads/${support.id}`, { cookie })).status, 404);

        const { data: botSessions } = await call(bot, "list_sessions");
        assert.deepEqual(botSessions.map((s: { label: string }) => s.label), ["feedback phone"]);
        assert.equal((await call(admin, "list_sessions")).data.length, 2);
        const laptop = (await call(admin, "list_sessions")).data.find((s: { label: string }) => s.label === "laptop");
        assert.equal((await call(bot, "revoke_session", { id: laptop.id })).data.revoked, false);
        await admin.close();
        await bot.close();
    });

    test("attachments: the UI serves them safely and get_attachment returns their content", async () => {
        const cookie = await signIn(h);
        const meta = (id: string, filename: string, content_type: string) => ({ id, filename, content_type, size: null, inline: false, content_id: null });
        h.provider.addInbound({ providerId: "a", text: "see [image: photo.png] here", attachments: [
            meta("img", "photo.png", "image/png"), meta("page", "x.html", "text/html"), meta("pdf", "terms.pdf", "application/pdf"), meta("big", "big.bin", "application/zip"),
        ] });
        h.provider.files.set("a/img", new Uint8Array([137, 80, 78, 71]));
        h.provider.files.set("a/page", new TextEncoder().encode("<script>alert(1)</script>"));
        h.provider.files.set("a/pdf", new TextEncoder().encode("%PDF-1.7"));
        h.provider.files.set("a/big", new Uint8Array(1024 * 1024 + 1));
        await webhook(h, [{ type: "message", providerId: "a" }]);
        const client = await mcpClient(h);
        const [thread] = (await call(client, "list_threads")).data;
        const { data } = await call(client, "get_thread", { thread_id: thread.id });
        const messageId = data.messages[0].id;

        const page = await (await req(h, `/threads/${thread.id}`, { cookie })).text();
        assert.ok(page.includes(`<img src="/attachments/${messageId}/img"`));
        assert.ok(!page.includes("[image: photo.png]"));
        const image = await req(h, `/attachments/${messageId}/img`, { cookie });
        assert.equal(image.headers.get("content-type"), "image/png");
        assert.match(image.headers.get("content-disposition")!, /^inline/);
        const html = await req(h, `/attachments/${messageId}/page`, { cookie });
        assert.equal(html.headers.get("content-type"), "application/octet-stream");
        assert.match(html.headers.get("content-disposition")!, /^attachment; filename\*=UTF-8''x\.html/);
        assert.match(html.headers.get("content-security-policy")!, /sandbox/);
        assert.equal((await req(h, `/attachments/${messageId}/img`)).status, 401);

        const get = (attachment_id: string) => client.callTool({ name: "get_attachment", arguments: { message_id: messageId, attachment_id } });
        const content = async (id: string) => ((await get(id)).content as { type: string; [k: string]: unknown }[])[1]!;
        assert.deepEqual(await content("img"), { type: "image", data: "iVBORw==", mimeType: "image/png" });
        assert.deepEqual(await content("page"), { type: "text", text: "<script>alert(1)</script>" });
        const pdf = await content("pdf") as { resource: { mimeType: string; blob: string } };
        assert.equal(pdf.resource.mimeType, "application/pdf");
        assert.equal(Buffer.from(pdf.resource.blob, "base64").toString(), "%PDF-1.7");
        const big = await get("big");
        assert.equal(big.isError, true);
        assert.match((big.content as { text: string }[])[0]!.text, /over the 1 MB limit/);
        await client.close();
    });

    test("the editor uploads files, refuses ones over the limit, and sends them", async () => {
        const cookie = await signIn(h);
        const client = await mcpClient(h);
        const { data: draft } = await call(client, "create_draft", { mailbox: "support", to: ["ana@customer.test"], subject: "Hi", text: "see attached" });
        const editor = await (await req(h, `/drafts/${draft.id}/edit`, { cookie })).text();
        assert.ok(editor.includes("data-drop"));

        const form = new FormData();
        form.append("files", new File(["hello"], "notes.txt", { type: "text/plain" }));
        form.append("files", new File([new Uint8Array(1024 * 1024 + 1)], "huge.zip", { type: "application/zip" }));
        const list = await (await req(h, `/drafts/${draft.id}/attachments`, { method: "POST", cookie, body: form })).text();
        assert.match(list, /notes\.txt/);
        assert.match(list, /huge\.zip is larger than 1 MB/);

        const { data: drafts } = await call(client, "list_drafts");
        assert.deepEqual(drafts[0].attachments.map((a: { filename: string }) => a.filename), ["notes.txt"]);
        await call(client, "send_draft", { id: draft.id });
        assert.equal(new TextDecoder().decode(h.provider.sent[0]!.message.attachments[0]!.content), "hello");
        await client.close();
    });

    test("mobile review selects the requested draft and protects unfinished mail", { skip: !process.env.CHROME_BIN, timeout: 15000 }, async () => {
        const cookie = await signIn(h);
        h.provider.addInbound({ providerId: "one", text: "Contact bob@customer.test or mailto:list@customer.test?subject=unsubscribe&body=Stop%20it" });
        await webhook(h, [{ type: "message", providerId: "one" }]);
        const client = await mcpClient(h);
        const [thread] = (await call(client, "list_threads")).data;
        const reply_to_id = thread.message_ids[0];
        await call(client, "set_thread_meta", { thread_id: thread.id, meta: { ticket: 1 } });
        const { data: first } = await call(client, "create_draft", { reply_to_id, text: "First" });
        await call(client, "create_draft", { reply_to_id, text: "Second\n".repeat(100) });
        await client.close();
        const path = `/drafts/${first.id}`;
        const html = await (await req(h, path, { cookie })).text();

        // Run against the real browser DOM and shipped scripts without a browser automation dependency.
        async function checkReview() {
            const get = (selector: string) => document.querySelector<HTMLElement>(selector)!;
            const check = (ok: boolean, message: string) => { if (!ok) throw new Error(message); };
            const first = get(".card.draft").getBoundingClientRect();
            const messages = get("#messages").getBoundingClientRect();
            check(first.top >= messages.top && first.bottom <= messages.bottom, "the first draft must be visible");
            get(".thread-title").click();
            get("#archive button").focus();
            check(get("#context").matches(":modal") && get("#context").contains(document.activeElement), "focus escaped context");
            get("#context button").click();
            get("#messages [data-compose]").click();
            const form = get("#compose form") as HTMLFormElement;
            const files = form.elements.namedItem("files") as HTMLInputElement;
            const attach = (size: number) => {
                const transfer = new DataTransfer();
                transfer.items.add(new File([new Uint8Array(size)], "report.csv"));
                files.files = transfer.files;
                files.dispatchEvent(new Event("change", { bubbles: true }));
            };
            (get("#compose-to") as HTMLInputElement).value = "first@customer.test";
            (get("#compose textarea") as HTMLTextAreaElement).value = "Keep me";
            (get("#compose-subject") as HTMLInputElement).value = "First subject";
            get("#compose textarea").dispatchEvent(new Event("input", { bubbles: true }));
            attach(1024 * 1024 + 1);
            check(!files.files!.length && get("#compose [role=alert]").innerText.includes("report.csv"), "oversized upload");
            // The server may have a lower upload limit than the page that is still open.
            get("main").dataset.uploadMb = "2";
            attach(1024 * 1024 + 1);
            const rejected = new Promise(resolve => document.addEventListener("htmx:afterRequest", resolve, { once: true }));
            get("#compose button[value=save]").click();
            await rejected;
            check(get("#compose [role=alert]").innerText.includes("report.csv") && new FormData(form).get("text") === "Keep me", "upload rejection lost the message");
            attach(1);
            window.confirm = () => false;
            get("#compose [data-close]").click();
            check(form.matches("dialog[open] form") && new FormData(form).get("text") === "Keep me", "close lost the message");
            window.confirm = () => true;
            const closed = new Promise(resolve => get("#compose").addEventListener("close", resolve, { once: true }));
            get("#compose [data-close]").click();
            await closed;
            get("#messages [data-compose]").click();
            const next = new FormData(form);
            check(next.get("to") === "bob@customer.test" && !next.get("text") && !next.get("subject") && !files.files!.length, "stale mail");
            check(document.activeElement === get("#compose-subject"), "the first empty field must have focus");
            const reopened = new Promise(resolve => get("#compose").addEventListener("close", resolve, { once: true }));
            get("#compose [data-close]").click();
            await reopened;
            get("#messages [data-subject]").click();
            const prefilled = new FormData(form);
            check(prefilled.get("to") === "list@customer.test" && prefilled.get("subject") === "unsubscribe" && prefilled.get("text") === "Stop it", "mailto fields");
            get("#compose [data-close]").click();
            const reply = get(".composer textarea") as HTMLTextAreaElement;
            reply.value = "Unfinished";
            reply.dispatchEvent(new Event("input", { bubbles: true }));
            window.confirm = () => false;
            const navigation = new Promise<boolean>(resolve => document.addEventListener("htmx:beforeRequest",
                event => resolve(event.defaultPrevented), { once: true }));
            get(".thread-head .back").click();
            check(await navigation && reply.value === "Unfinished", "navigation lost the quick reply");
        }

        const result = Promise.withResolvers<string>();
        const timeout = setTimeout(() => result.reject(new Error("Browser did not finish the review")), 10000);
        const server = createServer((request, response) => {
            if (request.url === path) {
                response.setHeader("Content-Type", "text/html");
                response.setHeader("Set-Cookie", cookie + "; Path=/; HttpOnly");
                response.end(html.replace("</body>", `<script>
                    window.addEventListener("load", () => (${checkReview.toString()})()
                        .then(() => "ok", error => error.message)
                        .then(body => fetch("/result", { method: "POST", body })));
                </script></body>`));
            } else if (request.url === "/result") {
                let message = "";
                request.on("data", chunk => message += chunk);
                request.on("end", () => { response.end(); result.resolve(message); });
            } else h.inboxer.handler(request, response);
        });
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        const browser = spawn(process.env.CHROME_BIN!, ["--headless", "--window-size=390,780",
            `--user-data-dir=${h.dataDir}/browser`, `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`], { stdio: "ignore" });
        browser.on("error", result.reject);
        browser.on("exit", () => result.reject(new Error("Browser exited before checking the UI")));
        try {
            assert.equal(await result.promise, "ok");
        } finally {
            clearTimeout(timeout);
            server.close();
            server.closeAllConnections();
            if (browser.pid && browser.exitCode === null) {
                const exited = new Promise(resolve => browser.once("exit", resolve));
                browser.kill();
                await exited;
            }
        }
    });

    test("a standalone draft has no reply box and cannot silently accept a quick reply", async () => {
        const cookie = await signIn(h);
        const body = new URLSearchParams({ mailbox: "support", to: "ana@customer.test", subject: "Quote", text: "Price", action: "save" });
        const saved = await req(h, "/compose", { method: "POST", cookie, body });
        const path = new URL(saved.headers.get("location")!, BASE).pathname;
        const page = await (await req(h, path, { cookie })).text();
        assert.doesNotMatch(page, /class="composer"|reply\/full/);
        assert.match(page, /\/edit"/);
        const reply = await req(h, path + "/reply", { method: "POST", cookie, body });
        assert.equal(reply.status, 400);
    });

    test("a file added after review blocks sending even when the text version still matches", async () => {
        const cookie = await signIn(h);
        const client = await mcpClient(h);
        const { data: draft } = await call(client, "create_draft", {
            mailbox: "support", to: ["ana@customer.test"], subject: "Quote", text: "Price",
        });
        const path = `/drafts/${draft.id}`;
        const files = new FormData();
        files.append("files", new File(["amount"], "quote.csv"));
        await req(h, path + "/attachments", { method: "POST", cookie, body: files });
        const body = new URLSearchParams({ version: String(draft.version) });
        const review = await (await req(h, path + "/send", { method: "POST", cookie, body })).text();
        const [kept] = (await call(client, "list_drafts")).data;
        await client.close();
        assert.equal(kept.pending, null);
        assert.match(review, /quote\.csv/);
    });

    test("review rejects an outdated or missing version and shows the actual outgoing copies", async t => {
        const cookie = await signIn(h);
        const client = await mcpClient(h);
        t.after(() => client.close());
        const { data: draft } = await call(client, "create_draft", {
            mailbox: "support", to: ["ana@customer.test"], subject: "Quote", text: "Price 10",
        });
        const path = `/drafts/${draft.id}`;
        const send = async (version?: string) => (await req(h, path + "/send", {
            method: "POST", cookie, body: new URLSearchParams(version ? { version } : {}),
        })).text();
        await call(client, "update_draft", {
            id: draft.id, version: 1, bcc: ["copy@customer.test"], html: "<b>Price 20</b>", text: "New price",
        });
        for (const version of ["1", undefined]) {
            const review = await send(version);
            assert.match(review, /<p [^>]*role="alert"\s*>This draft changed/);
            assert.match(review, /copy@customer.test/);
            assert.match(review, /&lt;b&gt;Price 20&lt;\/b&gt;/);
            assert.doesNotMatch(review, /<b>Price 20<\/b>/);
            assert.match(review, /&lt;p&gt;-- Support&lt;\/p&gt;/);
        }
        assert.equal((await call(client, "list_drafts")).data[0].pending, null);
        const editor = await (await req(h, path + "/edit", { cookie })).text();
        assert.match(editor, /copy@customer.test/);
        const pending = await send("2");
        assert.match(pending, /Quote/);
        assert.match(pending, /New price/);
        assert.match(pending, /copy@customer.test/);
        await new Promise(resolve => setTimeout(resolve, 120));
        assert.deepEqual(h.provider.sent[0]!.message.bcc, ["copy@customer.test"]);
        assert.equal(h.provider.sent[0]!.message.html, "<b>Price 20</b>\n<p>-- Support</p>");
    });

    test("a failed scheduled send offers a retry of the same draft", async () => {
        const cookie = await signIn(h);
        const client = await mcpClient(h);
        const { data: draft } = await call(client, "create_draft", {
            mailbox: "support", to: ["ana@customer.test"], subject: "Retry", text: "Hello",
        });
        await client.close();
        const path = `/drafts/${draft.id}`;
        const attempt = async () => {
            await req(h, path + "/send", { method: "POST", cookie, body: new URLSearchParams({ version: "1" }) });
            await new Promise(resolve => setTimeout(resolve, 120));
            return (await req(h, path + "/card", { cookie })).text();
        };
        h.provider.failNextSend = true;
        const failure = await attempt();
        assert.match(failure, /role="alert">Send failed\. The provider did not confirm delivery/);
        assert.doesNotMatch(failure, /provider down/);
        assert.match(failure, /Retry send/);
        assert.equal(h.provider.sent.length, 0);
        assert.doesNotMatch(await attempt(), /Retry send/);
        assert.deepEqual(h.provider.sent.map(m => m.idempotencyKey), [draft.id]);
    });

    test("pages load while the provider answers, and the draft shows as being sent without actions", async () => {
        const cookie = await signIn(h);
        const client = await mcpClient(h);
        const { data: draft } = await call(client, "create_draft", { mailbox: "support", to: ["ana@customer.test"], subject: "Slow", text: "Hello" });
        const send = h.provider.send.bind(h.provider);
        let answer!: () => void, called!: () => void;
        const answered = new Promise<void>(resolve => { answer = resolve; });
        const reached = new Promise<void>(resolve => { called = resolve; });
        h.provider.send = async (message, key) => {
            called();
            await answered;
            return send(message, key);
        };
        const sending = call(client, "send_draft", { id: draft.id });
        await reached;
        const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the page waited for the provider")), 1000).unref());
        const card = await Promise.race([req(h, `/drafts/${draft.id}/card`, { cookie }).then(r => r.text()), timeout]).finally(() => answer());
        assert.match(card, /Sending to <strong>ana@customer.test/);
        assert.doesNotMatch(card, /<button/);
        await sending;
        assert.match(await (await req(h, `/drafts/${draft.id}/card`, { cookie })).text(), /class="msg mine"/);
        await client.close();
    });

    test("editing a draft in the UI detects agent changes and never overwrites silently", async () => {
        const cookie = await signIn(h);
        const client = await mcpClient(h);
        const { data: draft } = await call(client, "create_draft", {
            mailbox: "support", to: ["ana@customer.test"], subject: "Hi", text: "agent v1", note: "<b>check</b>",
        });

        const list = await (await req(h, "/", { cookie })).text();
        assert.ok(list.includes(`href="/drafts/${draft.id}"`), "Drafts lists the draft");
        const page = await (await req(h, `/drafts/${draft.id}`, { cookie })).text();
        assert.ok(page.includes("&lt;b&gt;check&lt;/b&gt;"), "note is escaped");
        assert.ok(page.includes(`hx-target="#edit-sheet"`), "Edit opens the one edit sheet");

        const editor = await (await req(h, `/drafts/${draft.id}/edit`, { cookie })).text();
        assert.match(editor, new RegExp(`id="cc-row-${draft.id}" hidden`), "an empty Cc starts hidden");

        await call(client, "update_draft", { id: draft.id, version: 1, text: "agent v2" });
        const form = new URLSearchParams({ version: "1", to: "ana@customer.test", cc: "", subject: "Hi", text: "human edit" });
        const conflict = await (await req(h, `/drafts/${draft.id}/save`, { method: "POST", cookie, body: form })).text();
        assert.match(conflict, /changed while you were editing/);
        assert.match(conflict, /agent v2/);
        assert.match(conflict, /human edit/);

        form.set("version", "2");
        form.set("send", "1");
        const pending = await (await req(h, `/drafts/${draft.id}/save`, { method: "POST", cookie, body: form })).text();
        assert.match(pending, /Sending to <strong>ana@customer.test/);
        assert.equal(h.provider.sent.length, 0);

        const undone = await (await req(h, `/drafts/${draft.id}/undo`, { method: "POST", cookie })).text();
        assert.match(undone, /human edit/);
        await new Promise(resolve => setTimeout(resolve, 120));
        assert.equal(h.provider.sent.length, 0, "an undone send never goes out");

        await req(h, `/drafts/${draft.id}/send`, { method: "POST", cookie, body: new URLSearchParams({ version: "3" }) });
        assert.equal((await call(client, "update_draft", { id: draft.id, version: 3, text: "late", force: true })).error, true);
        await new Promise(resolve => setTimeout(resolve, 120));
        assert.equal(h.provider.sent[0]!.message.text, "human edit\n\n-- Support");
        assert.match(await (await req(h, `/drafts/${draft.id}/undo`, { method: "POST", cookie })).text(), /class="msg mine"[\s\S]*human edit/, "a late undo shows the sent message");

        const blocked = await call(client, "list_drafts");
        assert.deepEqual(blocked.data, []);
        await client.close();
    });

    test("a reply from the thread view goes out after the undo window; a saved one stays a draft", async () => {
        const cookie = await signIn(h);
        h.provider.addInbound({ providerId: "r" });
        await webhook(h, [{ type: "message", providerId: "r" }]);
        const client = await mcpClient(h);
        const [thread] = (await call(client, "list_threads")).data;

        const page = await (await req(h, `/threads/${thread.id}`, { cookie })).text();
        assert.ok(page.includes(`action="/threads/${thread.id}/reply?status=unanswered"`));

        const saved = await req(h, `/threads/${thread.id}/reply?status=all`, { method: "POST", cookie, body: new URLSearchParams({ text: "Draft only", action: "save" }) });
        assert.equal(saved.headers.get("location"), `/threads/${thread.id}?status=all`);
        const { data: drafts } = await call(client, "list_drafts");
        assert.deepEqual(drafts.map((d: { text: string; to: string[] }) => [d.text, d.to]), [["Draft only", ["Ana <ana@customer.test>"]]]);
        assert.equal(h.provider.sent.length, 0);

        await req(h, `/threads/${thread.id}/reply`, { method: "POST", cookie, body: new URLSearchParams({ text: "Sent now", action: "send" }) });
        assert.equal(h.provider.sent.length, 0, "the send waits for the undo window");
        await new Promise(resolve => setTimeout(resolve, 120));
        const [sent] = h.provider.sent;
        assert.deepEqual(sent!.message.to, ["Ana <ana@customer.test>"]);
        assert.equal(sent!.message.subject, "Re: Trial question");
        assert.ok(sent!.message.headers["In-Reply-To"], "threaded as a reply");
        assert.match(sent!.message.text, /^Sent now/);

        const { data: { messages } } = await call(client, "get_thread", { thread_id: thread.id });
        const reply = messages.at(-1);
        const card = await (await req(h, `/drafts/${reply.id}/card`, { cookie, headers: { "hx-current-url": `${BASE}/threads/${thread.id}` } })).text();
        assert.ok(card.includes(`class="msg mine"`), "the sent reply takes its place as a bubble");
        assert.ok(card.includes("Sent now"));

        const before = (await call(client, "list_drafts")).data.length;
        const full = await (await req(h, `/threads/${thread.id}/reply/full?text=Longer+answer`, { cookie })).text();
        assert.ok(full.includes(`value="Re: Trial question"`) && full.includes(`type="file"`) && full.includes("Longer answer"), "the full reply edits subject and takes files");
        assert.equal((await call(client, "list_drafts")).data.length, before, "opening the full reply creates nothing");

        const replyToId = /name="reply_to_id" value="([^"]+)"/.exec(full)![1]!;
        const body = new FormData();
        for (const [k, v] of Object.entries({ reply_to_id: replyToId, to: "ana@customer.test", cc: "", subject: "Re: Trial question", text: "Longer answer", action: "save" })) body.set(k, v);
        body.append("files", new File(["x"], "terms.txt", { type: "text/plain" }));
        assert.equal((await req(h, `/threads/${thread.id}/reply/full`, { method: "POST", cookie, body })).status, 303);
        const { data: after } = await call(client, "list_drafts");
        const created = after.find((d: { text: string }) => d.text === "Longer answer");
        assert.deepEqual([after.length, created.thread_id, created.attachments.map((a: { filename: string }) => a.filename)], [before + 1, thread.id, ["terms.txt"]]);
        await client.close();
    });

    test("a catch-all thread shows the address it was written to and can be answered from it", async () => {
        const cookie = await signIn(h);
        h.provider.addInbound({ providerId: "c", to: ["info@inboxer.test"] });
        await webhook(h, [{ type: "message", providerId: "c" }]);
        const client = await mcpClient(h);
        const [thread] = (await call(client, "list_threads")).data;
        await client.close();

        const page = await (await req(h, `/threads/${thread.id}`, { cookie })).text();
        assert.ok(page.includes(`<span class="who">ana@customer.test</span>`), "our own address is not a participant");
        assert.ok(page.includes(`<span class="badge mailbox">info</span>`) && !page.includes(">catchall<"), "tagged by the address, not the catch-all");
        assert.ok(page.includes(`<option value="info@inboxer.test" `), "the address is an account to filter by");
        assert.ok(page.includes(`action="/threads/${thread.id}/reply?status=unanswered"`), "the reply box is there");

        await req(h, `/threads/${thread.id}/reply`, { method: "POST", cookie, body: new URLSearchParams({ text: "Hi Ana", action: "send" }) });
        await new Promise(resolve => setTimeout(resolve, 120));
        assert.deepEqual(h.provider.sent.map(s => [s.message.from, s.message.to]), [[`"Inboxer Support" <info@inboxer.test>`, ["Ana <ana@customer.test>"]]]);
    });

    test("New mail starts a thread with a draft, or sends it", async () => {
        const cookie = await signIn(h);
        const home = await (await req(h, "/", { cookie })).text();
        assert.ok(home.includes(`<option value="support">support@inboxer.test</option>`), "the sheet offers sending mailboxes");
        assert.ok(!home.includes(`<option value="catchall">`), "never the catch-all");

        const form = { mailbox: "support", to: "bob@other.test", cc: "", subject: "Hello", text: "First line", action: "save" };
        const saved = await req(h, "/compose", { method: "POST", cookie, body: new URLSearchParams(form) });
        assert.equal(saved.status, 303);
        const thread = await (await req(h, saved.headers.get("location")!, { cookie })).text();
        assert.ok(thread.includes("First line"));
        assert.equal(h.provider.sent.length, 0);

        await req(h, "/compose", { method: "POST", cookie, body: new URLSearchParams({ ...form, subject: "Now", action: "send" }) });
        await new Promise(resolve => setTimeout(resolve, 120));
        assert.deepEqual(h.provider.sent.map(s => [s.message.to, s.message.subject]), [[["bob@other.test"], "Now"]]);

        const refused = await req(h, "/compose", { method: "POST", cookie, body: new URLSearchParams({ ...form, mailbox: "catchall" }) });
        assert.equal(refused.status, 400);
    });

    test("New mail sends the files attached to it", async () => {
        const cookie = await signIn(h);
        const home = await (await req(h, "/", { cookie })).text();
        assert.ok(home.includes(`enctype="multipart/form-data"`) && home.includes(`name="files"`), "the sheet takes files");

        const body = new FormData();
        for (const [k, v] of Object.entries({ mailbox: "support", to: "bob@other.test", subject: "Report", text: "Attached", action: "send" })) body.set(k, v);
        body.append("files", new File(["a,b\n1,2\n"], "report.csv", { type: "text/csv" }));
        assert.equal((await req(h, "/compose", { method: "POST", cookie, body })).status, 303);
        await new Promise(resolve => setTimeout(resolve, 120));
        const [sent] = h.provider.sent;
        assert.deepEqual(sent!.message.attachments.map(a => [a.filename, new TextDecoder().decode(a.content)]), [["report.csv", "a,b\n1,2\n"]]);

        const big = new FormData();
        for (const [k, v] of Object.entries({ mailbox: "support", to: "bob@other.test", subject: "Big", text: "x", action: "send" })) big.set(k, v);
        big.append("files", new File([new Uint8Array(1024 * 1024 + 1)], "big.bin"));
        assert.equal((await req(h, "/compose", { method: "POST", cookie, body: big })).status, 400, "an oversized file stops the mail");
        const client = await mcpClient(h);
        assert.equal((await call(client, "list_drafts")).data.length, 0, "and creates no draft");
        await client.close();
    });

    test("context set through MCP shows in get_thread and, escaped, in the UI", async () => {
        const cookie = await signIn(h);
        h.provider.addInbound({ providerId: "q" });
        await webhook(h, [{ type: "message", providerId: "q" }]);
        const client = await mcpClient(h);
        const [thread] = (await call(client, "list_threads")).data;
        await call(client, "set_contact", { address: "ana@customer.test", meta: { license_id: "BL-2231" }, note: "<i>VIP</i>" });
        await call(client, "set_thread_meta", { thread_id: thread.id, meta: { ticket: 45 } });
        const { data } = await call(client, "get_thread", { thread_id: thread.id });
        assert.equal(data.contacts[0].meta.license_id, "BL-2231");
        assert.equal(data.context.meta.ticket, 45);
        const found = await call(client, "list_threads", { meta: { license_id: "BL-2231" } });
        assert.equal(found.data[0].id, thread.id);
        await client.close();

        const body = await (await req(h, `/threads/${thread.id}`, { cookie })).text();
        assert.ok(body.includes("<dt>license_id</dt><dd>BL-2231</dd>"));
        assert.ok(body.includes("<dt>ticket</dt><dd>45</dd>"));
        assert.ok(body.includes("&lt;i&gt;VIP&lt;/i&gt;"));
    });

    test("dates follow the browser's clock until Settings pins a time zone or hour cycle", async () => {
        const cookie = await signIn(h);
        h.provider.addInbound({ providerId: "late", at: "2026-01-15T23:30:00.000Z" });
        await webhook(h, [{ type: "message", providerId: "late" }]);
        const client = await mcpClient(h);
        const [thread] = (await call(client, "list_threads")).data;
        await client.close();
        const view = async (cookies: string) => (await req(h, `/threads/${thread.id}`, { cookie: `${cookie}; ${cookies}` })).text();

        const utc = await view("inboxer_local_clock=bogus");
        assert.ok(utc.includes('<div class="day">Jan 15</div>') && utc.includes('<span class="msg-time">23:30</span>'));

        const local = await view(`inboxer_local_clock=${encodeURIComponent("America/Argentina/Buenos_Aires|h23")}`);
        assert.ok(local.includes('<div class="day">Jan 15</div>') && local.includes('<span class="msg-time">20:30</span>'));

        const pin = async (body: Record<string, string>) => {
            const res = await req(h, "/clock", { method: "POST", body: new URLSearchParams(body), cookie });
            return { status: res.status, cookie: /inboxer_\w+=[^;]+/.exec(res.headers.get("set-cookie") ?? "")?.[0] ?? "" };
        };
        assert.equal((await pin({ time_zone: "Mars/Olympus" })).status, 400);
        assert.equal((await pin({ hour_cycle: "h25" })).status, 400);
        const zone = await pin({ time_zone: "Asia/Tokyo" });
        const cycle = await pin({ hour_cycle: "h12" });
        assert.equal(zone.status, 303);
        const pinned = await view(`inboxer_local_clock=${encodeURIComponent("America/Argentina/Buenos_Aires|h23")}; ${zone.cookie}; ${cycle.cookie}`);
        assert.ok(pinned.includes('<div class="day">Jan 16</div>') && pinned.includes('<span class="msg-time">8:30 AM</span>'));

        const settings = await (await req(h, "/settings", { cookie: `${cookie}; ${zone.cookie}` })).text();
        assert.match(settings, /<option value="Asia\/Tokyo" selected>\(UTC\+09:00\) Asia\/Tokyo<\/option>/);
        assert.match(settings, /<option value="UTC" >\(UTC\+00:00\) UTC<\/option>/);
        assert.match(settings, /<option value="auto" selected>Automatic<\/option>\s*<option value="h23"/);
    });

    test("incoming HTML is never rendered in the thread view", async () => {
        const cookie = await signIn(h);
        h.provider.addInbound({ providerId: "x", text: null, html: "<script>alert(1)</script><p>Hello <b>there</b></p>" });
        await webhook(h, [{ type: "message", providerId: "x" }]);
        const client = await mcpClient(h);
        const [thread] = (await call(client, "list_threads")).data;
        await client.close();
        const body = await (await req(h, `/threads/${thread.id}`, { cookie })).text();
        assert.ok(!body.includes("<script>alert"));
        assert.ok(body.includes("Hello there"));
    });

    test("addresses in a message are links, and the ones in brackets after a label stay out of the way", async () => {
        const cookie = await signIn(h);
        h.provider.addInbound({ providerId: "x", text: 'See https://example.com/a?b=1&c=2. Also (https://example.com/wiki/Mail_(disambiguation)) and <https://example.com/x>"onmouseover="y\nhttps://example.com/v?t=1\n[https://example.com/v?t=1]\nSite [https://example.com/s]\n(pic [https://example.com/i.png?v=2])\nWrite to hi@there.test (hi@there.test).' });
        await webhook(h, [{ type: "message", providerId: "x" }]);
        const client = await mcpClient(h);
        const [thread] = (await call(client, "list_threads")).data;
        await client.close();
        const body = await (await req(h, `/threads/${thread.id}`, { cookie })).text();
        const hrefs = [...body.matchAll(/<pre class="body">[^]*?<\/pre>/g)].flatMap(pre => [...pre[0].matchAll(/<a href="([^"]*)" target="_blank" rel="noopener noreferrer"/g)].map(a => a[1]));
        assert.deepEqual(hrefs, [
            "https://example.com/a?b=1&amp;c=2",
            "https://example.com/wiki/Mail_(disambiguation)",
            "https://example.com/x",
            "https://example.com/v?t=1",
            "https://example.com/s",
        ]);
        assert.ok(body.includes('</a>\nSite [<a href="https://example.com/s" target="_blank" rel="noopener noreferrer">example.com</a>]\n(pic)\n'));
        assert.ok(body.includes('Write to <a href="mailto:hi@there.test" data-compose="hi@there.test">hi@there.test</a>.'));
        assert.ok(!body.includes('"onmouseover="'));
    });

    test("a mailto: address is one link that carries its recipient, subject and body to New mail", async () => {
        const cookie = await signIn(h);
        const text = "No more? Unsubscribe: mailto:hi@there.test?subject=unsubscribe\nPlain (mailto:hi@there.test).\nList: mailto:u-a=b.test@there.test?subject=Re%3A+1&amp;body=100%\nStop: mailto:stop@there.test?body=https://there.test/1";
        h.provider.addInbound({ providerId: "x", text, html: '<p><a href="mailto:stop@there.test">Stop</a></p>' });
        await webhook(h, [{ type: "message", providerId: "x" }]);
        const client = await mcpClient(h);
        const [thread] = (await call(client, "list_threads")).data;
        const { data: draft } = await call(client, "create_draft", { mailbox: "support", to: ["ana@customer.test"], subject: "Hi", text: "Write to mailto:hi@there.test?subject=yes" });
        await client.close();
        const body = await (await req(h, `/threads/${thread.id}`, { cookie })).text();
        assert.ok(body.includes([
            'No more? Unsubscribe: <a href="mailto:hi@there.test?subject=unsubscribe" data-compose="hi@there.test" data-subject="unsubscribe">hi@there.test</a>',
            'Plain (<a href="mailto:hi@there.test" data-compose="hi@there.test">hi@there.test</a>).',
            'List: <a href="mailto:u-a=b.test@there.test?subject=Re%3A+1&amp;body=100%" data-compose="u-a=b.test@there.test" data-subject="Re:+1" data-body="100%">u-a=b.test@there.test</a>',
            '<a href="mailto:stop@there.test?body=https://there.test/1" data-compose="stop@there.test" data-body="https://there.test/1">Stop</a>',
        ].join("\n")));
        const review = await (await req(h, `/drafts/${draft.id}`, { cookie })).text();
        assert.ok(review.includes('data-subject="yes">mailto:hi@there.test?subject=yes</a>'));
    });

    test("a web address escaped by the sender's template links to the address it stands for", async () => {
        const cookie = await signIn(h);
        h.provider.addInbound({ providerId: "x", text: "Verify: https://example.com/verify?token&#x3D;abc&amp;pad&#61;&#x3D;\nThen 1 &lt; 2. https://example.com/?a&#x99999999;", html: "<p><a href=\"https://t.example.com/c\">Verify</a></p>" });
        await webhook(h, [{ type: "message", providerId: "x" }]);
        const client = await mcpClient(h);
        const [thread] = (await call(client, "list_threads")).data;
        await client.close();
        const body = await (await req(h, `/threads/${thread.id}`, { cookie })).text();
        assert.ok(body.includes('<a href="https://example.com/verify?token=abc&amp;pad==" target="_blank" rel="noopener noreferrer">Verify</a>\nThen 1 &amp;lt; 2. <a href="https://example.com/?a&amp;#x99999999;"'));
    });

    test("an address padded inside its brackets reads like one that isn't", async () => {
        const cookie = await signIn(h);
        h.provider.addInbound({ providerId: "x", text: "Stories ( https://www.example.com/stories ), or\nUnsubscribe\n(\nhttps://example.com/u?token=abc )\nWrite to us ( hi@there.test )!\n(pic [ https://example.com/i.png ])\nNot (a label) https://example.com/free )", html: "<p><a href=\"https://t.example.com/c\">Stories</a> <a href=\"https://t.example.com/c\"><b>Unsubscribe</b></a></p>" });
        await webhook(h, [{ type: "message", providerId: "x" }]);
        const client = await mcpClient(h);
        const [thread] = (await call(client, "list_threads")).data;
        await client.close();
        const body = await (await req(h, `/threads/${thread.id}`, { cookie })).text();
        const a = (href: string, shown: string, bare = false) => `<a href="${href}" target="_blank" rel="noopener noreferrer"${bare ? ' class="address"' : ""}>${shown}</a>`;
        assert.ok(body.includes([
            `${a("https://www.example.com/stories", "Stories")}, or`,
            a("https://example.com/u?token=abc", "Unsubscribe"),
            'Write to us (<a href="mailto:hi@there.test" data-compose="hi@there.test">hi@there.test</a>)!',
            "(pic)",
            `Not (a label) ${a("https://example.com/free", "example.com/free", true)} )`,
        ].join("\n")));
    });

    test("a received address shows as the label its link has in the HTML part, or as its host and path", async () => {
        const cookie = await signIn(h);
        h.provider.addInbound({ providerId: "x", text: "Tired of v2.0 mail? Unsubscribe here: https://example.com/u?token=abc\n- Privacy: https://example.com/privacy | Terms: https://example.com/terms\nOur links:\nhttps://www.example.com/a/b/?utm=1#top and https://example.com/\nMail: hi@there.test", html: "<p><a href=\"https://t.example.com/c\">Unsubscribe here</a> <a href=\"https://t.example.com/c\">Privacy</a> <a href=\"https://t.example.com/c\">Terms</a></p>" });
        await webhook(h, [{ type: "message", providerId: "x" }]);
        const client = await mcpClient(h);
        const [thread] = (await call(client, "list_threads")).data;
        await client.close();
        const body = await (await req(h, `/threads/${thread.id}`, { cookie })).text();
        const a = (href: string, shown: string, bare = false) => `<a href="${href}" target="_blank" rel="noopener noreferrer"${bare ? ' class="address"' : ""}>${shown}</a>`;
        assert.ok(body.includes([
            `Tired of v2.0 mail? ${a("https://example.com/u?token=abc", "Unsubscribe here")}`,
            `- ${a("https://example.com/privacy", "Privacy")} | ${a("https://example.com/terms", "Terms")}`,
            "Our links:",
            `${a("https://www.example.com/a/b/?utm=1#top", "www.example.com/a/b", true)} and ${a("https://example.com/", "example.com", true)}`,
            'Mail: <a href="mailto:hi@there.test" data-compose="hi@there.test">hi@there.test</a>',
        ].join("\n")));
    });

    test("a link label reads as one line, and the line its address broke is joined again", async () => {
        const cookie = await signIn(h);
        h.provider.addInbound({ providerId: "x", text: "You can also:\n\n* View your invoice online \n( https://example.com/i/1 )\n\n* Edit details\n(https://example.com/i/1/edit)\n (add VAT ID, etc.)\nAcme ( https://example.com/ ) says hi\nNo more? Pause or\nStop mail \n( https://example.com/stop )\n\n(https://example.com/alone)", html: "<p><a href=\"https://t.example.com/c\">View your invoice online</a> <a href=\"https://t.example.com/c\">Edit details</a> <a href=\"https://t.example.com/c\">Pause or  Stop\nmail</a></p>" });
        await webhook(h, [{ type: "message", providerId: "x" }]);
        const client = await mcpClient(h);
        const [thread] = (await call(client, "list_threads")).data;
        await client.close();
        const body = await (await req(h, `/threads/${thread.id}`, { cookie })).text();
        const a = (href: string, shown: string) => `<a href="${href}" target="_blank" rel="noopener noreferrer">${shown}</a>`;
        assert.ok(body.includes([
            "You can also:",
            "",
            `* ${a("https://example.com/i/1", "View your invoice online")}`,
            "",
            `* ${a("https://example.com/i/1/edit", "Edit details")} (add VAT ID, etc.)`,
            `Acme (${a("https://example.com/", "example.com")}) says hi`,
            `No more? ${a("https://example.com/stop", "Pause or Stop mail")}`,
            "",
            `(<a href="https://example.com/alone" target="_blank" rel="noopener noreferrer" class="address">example.com/alone</a>)`,
        ].join("\n")));
    });

    test("an address the HTML part shows, or one in mail without HTML, stays in sight", async () => {
        const cookie = await signIn(h);
        h.provider.addInbound({ providerId: "x", text: "Launch URL: https://example.com/launch?a=1&b=2\nDocs: https://example.com/docs", html: "<ul><li>Launch URL: https://example.com/launch?a=1&amp;b=2</li><li><a href=\"https://example.com/docs\">Docs</a></li></ul>" });
        h.provider.addInbound({ providerId: "y", from: "Bea <bea@customer.test>", subject: "Plain", text: "Look at this: https://example.com/plain" });
        await webhook(h, [{ type: "message", providerId: "x" }, { type: "message", providerId: "y" }]);
        const client = await mcpClient(h);
        const threads = (await call(client, "list_threads")).data;
        await client.close();
        const bodies = (await Promise.all(threads.map(async (t: { id: string }) => (await req(h, `/threads/${t.id}`, { cookie })).text()))).join("");
        const a = (href: string, shown: string, bare = false) => `<a href="${href}" target="_blank" rel="noopener noreferrer"${bare ? ' class="address"' : ""}>${shown}</a>`;
        assert.ok(bodies.includes(`Launch URL: ${a("https://example.com/launch?a=1&amp;b=2", "example.com/launch", true)}\n${a("https://example.com/docs", "Docs")}`));
        assert.ok(bodies.includes(`Look at this: ${a("https://example.com/plain", "example.com/plain", true)}`));
    });

    test("received text wrapped at a fixed width flows again, and text that was not stays as written", async () => {
        const cookie = await signIn(h);
        const wrapped = [
            "Quick version: every day we feature new tech products on our",
            "homepage. The community votes, the best ones climb the rankings,",
            "and great tools get discovered.",
            "",
            "Three things to do, each one as long as a full line of this mail:",
            "- vote",
            "> a quoted line",
            "All your invoices are always available at",
            "https://example.com/settings/billing/invoices",
            "Thomas",
        ];
        const signature = "Thanks for the quick answer, I will try it tomorrow morning ok\nJuan Carlos Pérez\nHead of Operations, Acme";
        h.provider.addInbound({ providerId: "x", text: wrapped.join("\n") });
        h.provider.addInbound({ providerId: "y", from: "Bea <bea@customer.test>", subject: "Plain", text: signature });
        await webhook(h, [{ type: "message", providerId: "x" }, { type: "message", providerId: "y" }]);
        const client = await mcpClient(h);
        const threads = (await call(client, "list_threads")).data;
        await client.close();
        const bodies = (await Promise.all(threads.map(async (t: { id: string }) => (await req(h, `/threads/${t.id}`, { cookie })).text()))).join("");
        assert.ok(bodies.includes([
            "Quick version: every day we feature new tech products on our homepage. The community votes, the best ones climb the rankings, and great tools get discovered.",
            "",
            "Three things to do, each one as long as a full line of this mail:",
            "- vote",
            "&gt; a quoted line",
            'All your invoices are always available at <a href="https://example.com/settings/billing/invoices" target="_blank" rel="noopener noreferrer" class="address">example.com/settings/billing/invoices</a>',
            "Thomas",
        ].join("\n")));
        assert.ok(bodies.includes(signature));
    });

    test("a draft shows its addresses whole", async () => {
        const cookie = await signIn(h);
        const client = await mcpClient(h);
        const draft = (await call(client, "create_draft", { mailbox: "support", to: ["ana@customer.test"], subject: "Link", text: "Download: https://example.com/d?k=1\nPhoto [https://example.com/receipt.png]\nMore (https://example.com/full/path)" })).data;
        await client.close();
        const body = await (await req(h, `/drafts/${draft.id}/card`, { cookie })).text();
        assert.ok(body.includes('Download: <a href="https://example.com/d?k=1" target="_blank" rel="noopener noreferrer">https://example.com/d?k=1</a>'));
        assert.ok(body.includes(">https://example.com/receipt.png</a>"));
        assert.ok(body.includes(">https://example.com/full/path</a>"));
    });

    test("events: a signed-in page hears every change to the mail, a signed-out one gets 401", async () => {
        assert.equal((await req(h, "/events")).status, 401);
        const cookie = await signIn(h);
        const abort = new AbortController();
        const res = await req(h, "/events", { cookie, signal: abort.signal });
        assert.equal(res.headers.get("content-type"), "text/event-stream");
        const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();

        h.provider.addInbound({ providerId: "in-1" });
        await webhook(h, [{ type: "message", providerId: "in-1" }]);
        let text = "";
        while (!text.includes("event: change")) text += (await reader.read()).value;
        abort.abort();
    });
});
