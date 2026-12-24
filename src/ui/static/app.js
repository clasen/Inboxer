// Dates render on the server in the browser's time zone and hour cycle unless Settings pins them; a page drawn
// before the server knew them, or after they changed, reloads once with them.
{
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const cycle = ["h11", "h12"].includes(new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions().hourCycle) ? "h12" : "h23";
    const local = `${zone}|${cycle}`;
    const read = () => document.cookie.split("; ").find(c => c.startsWith("inboxer_local_clock="))?.slice("inboxer_local_clock=".length);
    if (read() !== encodeURIComponent(local)) {
        document.cookie = `inboxer_local_clock=${encodeURIComponent(local)}; path=/; max-age=34560000; samesite=lax; secure`;
        if (read() === encodeURIComponent(local) && document.body?.classList.contains("app")) location.reload();
    }
}

const settings = () => document.querySelector("main").dataset;
const dirtyForms = () => document.querySelectorAll("form[data-dirty]");
const discardChanges = () => window.confirm(settings().discard);

document.addEventListener("input", event => {
    const form = event.target.form;
    if (form?.matches("[data-drop], .composer") && !event.target.closest(".draft-files")) form.dataset.dirty = "";
});

window.addEventListener("beforeunload", event => {
    if (!dirtyForms().length) return;
    event.preventDefault();
    event.returnValue = true;
});

// Boosted navigation replaces the body without firing beforeunload. A full reply includes the quick reply.
document.addEventListener("htmx:beforeRequest", event => {
    const { boosted, elt } = event.detail;
    if (!boosted && !elt.matches("form[data-drop]")) return;
    const other = [...dirtyForms()].some(form => form !== elt && !(form.matches(".composer") && elt.querySelector("#reply-to")));
    if (other && !discardChanges()) event.preventDefault();
});

document.addEventListener("htmx:beforeOnLoad", event => {
    const { xhr, elt } = event.detail;
    const form = elt.closest("form[data-drop], .composer");
    if (form && xhr.status >= 400) {
        event.preventDefault();
        const error = new DOMParser().parseFromString(xhr.responseText, "text/html");
        form.querySelector(".warn[role=alert]").textContent = error.querySelector(".centered")?.textContent ||
            (xhr.status === 400 ? error.body.textContent : settings().error);
        return;
    }
    if (xhr.getResponseHeader("HX-Refresh") && elt.matches("form[data-drop]")) {
        for (const form of dirtyForms()) delete form.dataset.dirty;
    }
});

function closeSheet(dialog) {
    if (!dialog.querySelector("[data-dirty]") || discardChanges()) dialog.close();
}

document.addEventListener("cancel", event => {
    if (event.target.matches("dialog.sheet") && event.target.querySelector("[data-dirty]") && !discardChanges()) event.preventDefault();
}, true);

document.addEventListener("close", event => {
    const dialog = event.target;
    if (dialog.id === "compose") {
        const form = dialog.querySelector("form");
        form.reset();
        delete form.dataset.dirty;
        form.querySelector(".sheet-files").textContent = "";
        form.querySelector(".warn").textContent = "";
        form.querySelector(".field button.link").hidden = false;
        form.querySelector("#compose-cc-row").hidden = true;
    } else if (dialog.id === "edit-sheet") {
        dialog.replaceChildren();
    } else if (dialog.id === "context") {
        document.body.classList.remove("context-open");
        for (const button of document.querySelectorAll('[aria-controls="context"]')) button.setAttribute("aria-expanded", "false");
    }
}, true);

// The narrow layout uses a native modal. The desktop panel leaves the conversation interactive.
function toggleContext() {
    const panel = document.getElementById("context");
    if (panel.open) return panel.close();
    document.body.classList.add("context-open");
    for (const button of document.querySelectorAll('[aria-controls="context"]')) button.setAttribute("aria-expanded", "true");
    if (getComputedStyle(panel).position === "fixed") {
        panel.setAttribute("closedby", "any");
        panel.showModal();
    } else {
        panel.setAttribute("closedby", "none");
        panel.show();
    }
}

window.addEventListener("resize", () => {
    const panel = document.querySelector("#context[open]");
    if (panel && panel.matches(":modal") !== (getComputedStyle(panel).position === "fixed")) panel.close();
});

document.addEventListener("click", event => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const compose = target.closest("[data-compose]");
    const dialog = document.getElementById("compose");
    // A mail address in a message carries itself in data-compose; without a mailbox to write from, its mailto: link stands.
    if (compose && dialog) {
        event.preventDefault();
        dialog.showModal();
        const { compose: to, subject, body } = compose.dataset;
        const fields = [["#compose-to", to], ["#compose-subject", subject], ["textarea", body]].map(([selector, value]) => {
            const field = dialog.querySelector(selector);
            if (value) field.value = value;
            return field;
        });
        (fields.find(field => !field.value) ?? fields.at(-1)).focus();
    } else if (target.closest("[data-close]")) {
        closeSheet(target.closest("dialog"));
    } else if (target.closest("[data-context-toggle]")) {
        toggleContext();
    }
});

// Where closedby is missing, a press and a release that are both outside the sheet close it,
// so a text selection dragged onto the backdrop does not.
if (!("closedBy" in HTMLDialogElement.prototype)) {
    const outside = (event, dialog) => {
        const box = dialog.getBoundingClientRect();
        return event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom;
    };
    let pressed = null;
    document.addEventListener("pointerdown", event => {
        const dialog = event.target instanceof Element ? event.target.closest('dialog[closedby="any"]') : null;
        pressed = dialog && outside(event, dialog) ? dialog : null;
    });
    document.addEventListener("pointerup", event => {
        if (pressed?.open && outside(event, pressed)) closeSheet(pressed);
        pressed = null;
    });
}

// A draft's editor opens in the edit sheet; one draft is edited at a time.
document.addEventListener("htmx:afterSwap", event => {
    const sheet = event.detail.target;
    if (sheet.id !== "edit-sheet") return;
    if (!sheet.open) sheet.showModal();
    const conflict = sheet.querySelector("form.conflict");
    if (conflict) conflict.dataset.dirty = "";
    sheet.querySelector("textarea")?.focus();
});

document.addEventListener("change", event => {
    const input = event.target;
    if (!input.matches("[data-drop] input[type=file]")) return;
    const { uploadMb, tooLarge } = settings();
    const over = [...input.files].find(file => file.size > Number(uploadMb) * 1024 * 1024);
    input.form.querySelector(".warn[role=alert]").textContent = over ? `${over.name} ${tooLarge} ${uploadMb} MB` : "";
    if (over) {
        input.value = "";
        event.stopPropagation();
    }
    if (input.matches("[data-file-names]")) {
        input.form.querySelector(".sheet-files").textContent = [...input.files].map(f => f.name).join(", ");
        if (input.files.length) input.form.dataset.dirty = "";
    }
}, true);

document.addEventListener("keydown", event => {
    if (event.key === "Escape" && !document.querySelector("dialog:modal")) document.querySelector("#context[open]")?.close();
});

// Cmd+Enter (Ctrl+Enter off a Mac) in a message box presses its form's send button.
document.addEventListener("keydown", event => {
    if (event.isComposing || event.key !== "Enter" || !(event.metaKey || event.ctrlKey) || !(event.target instanceof HTMLTextAreaElement)) return;
    // A click, so htmx posts the button's own name and value along with the form.
    const send = event.target.form?.querySelector("button[type=submit].primary");
    if (!send) return;
    event.preventDefault();
    send.click();
});

// Links and forms load the next page with htmx and swap only the body, so scripts and styles stay loaded.
// The body's classes come from the new page, and an error page shows instead of nothing.
// Back and forward reload the page (see htmx-config), so a page is never restored with stale mail.
document.addEventListener("htmx:beforeSwap", event => {
    if (!event.detail.boosted) return;
    if (event.detail.xhr.status >= 400) {
        event.detail.shouldSwap = true;
        event.detail.isError = false;
    }
    document.body.className = /<body[^>]*class="([^"]*)"/.exec(event.detail.serverResponse)?.[1] ?? "";
});

document.addEventListener("htmx:afterSwap", event => {
    if (event.detail.boosted) pageShown();
});

document.addEventListener("DOMContentLoaded", pageShown);

// A thread opens at its latest message; a signed-in page listens for changes.
function pageShown() {
    const messages = document.querySelector("[data-scroll-end]");
    if (messages) {
        const selected = document.querySelector('#list a[aria-current="page"][href^="/drafts/"]');
        const id = selected ? "draft-" + selected.pathname.split("/").pop() : location.hash.slice(1);
        const draft = id.startsWith("draft-") && document.getElementById(id);
        if (draft) {
            draft.scrollIntoView({ block: "start" });
            draft.classList.add("selected");
        } else messages.scrollTop = messages.scrollHeight;
    }
    listen();
}

// The server reports every change to the mail; the page then refetches itself once and swaps in its
// [data-live] regions by id. A burst of changes waits for a short quiet spell.
const REFRESH_DELAY_MS = 300;
let source = null;
let timer = null;

function listen() {
    const signedIn = document.body.classList.contains("app");
    if (signedIn && !source) {
        source = new EventSource("/events");
        source.addEventListener("change", refreshSoon);
        // After a reconnect, changes made while it was down are caught up.
        let opened = false;
        source.addEventListener("open", () => opened ? refreshSoon() : opened = true);
    } else if (!signedIn && source) {
        source.close();
        source = null;
    }
}

function refreshSoon() {
    clearTimeout(timer);
    timer = setTimeout(refresh, REFRESH_DELAY_MS);
}

async function refresh() {
    if (!document.querySelector("[data-live]")) return;
    const url = location.href;
    const res = await fetch(url);
    if (!res.ok || location.href !== url) return;
    const next = new DOMParser().parseFromString(await res.text(), "text/html");
    for (const region of document.querySelectorAll("[data-live]")) {
        const fresh = next.getElementById(region.id);
        if (!fresh || region.querySelector("[data-dirty]") || region.contains(document.activeElement?.closest("input, select, textarea"))) continue;
        for (const card of fresh.querySelectorAll(".card.draft")) {
            const previous = document.getElementById(card.id);
            if (!previous?.matches(".draft")) continue;
            const version = el => el.querySelector(".actions")?.getAttribute("hx-vals");
            if (version(card) !== version(previous) || previous.querySelector(".review-changed:not([hidden])")) {
                card.querySelector(".review-changed").hidden = false;
            }
        }
        const atEnd = region.scrollHeight - region.scrollTop - region.clientHeight < 2;
        const scrollTop = region.scrollTop;
        region.replaceWith(fresh);
        fresh.scrollTop = fresh.hasAttribute("data-scroll-end") && atEnd ? fresh.scrollHeight : scrollTop;
        htmx.process(fresh);
    }
}

// Files dropped on a [data-drop] zone go to its file input, which uploads them through htmx.
const zoneOf = event => event.target instanceof Element ? event.target.closest("[data-drop]") : null;
const hasFiles = event => [...(event.dataTransfer?.types ?? [])].includes("Files");

document.addEventListener("dragover", event => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    const zone = zoneOf(event);
    event.dataTransfer.dropEffect = zone ? "copy" : "none";
    zone?.classList.add("dragging");
});

document.addEventListener("dragleave", event => {
    const zone = zoneOf(event);
    if (zone && !zone.contains(event.relatedTarget)) zone.classList.remove("dragging");
});

document.addEventListener("drop", event => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    const zone = zoneOf(event);
    if (!zone) return;
    zone.classList.remove("dragging");
    const input = zone.querySelector("input[type=file]");
    input.files = event.dataTransfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
});
