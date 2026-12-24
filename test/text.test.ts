import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { decodeEntities, htmlToText, normalizeSubject } from "../src/core/text.ts";
import type { MessageView } from "../src/core/mail.ts";
import { messageBubble } from "../src/ui/views.ts";

const SIZE = 100_000;
/** Far above what linear parsing takes at this size and far below what quadratic parsing does. */
const LIMIT_MS = 1000;

const message: MessageView = {
    id: "m", thread_id: "t", mailbox: "support", direction: "in", status: "received", from: "ana@customer.test", to: [], cc: [],
    subject: "", date: "2026-11-01T10:00:00.000Z", text: "", labels: [], read: true, attachments: [], note: null, version: 1, edited_by_human: false,
};
const bubble = (text: string, html: string | null = null) => String(messageBubble({ ...message, text }, false, html, { timeZone: "UTC", hourCycle: "h23" }));

describe("text of received messages", () => {
    test("a hostile body is parsed in linear time", () => {
        const slow: string[] = [];
        const time = (name: string, parse: () => unknown) => {
            const start = performance.now();
            parse();
            const ms = performance.now() - start;
            if (ms > LIMIT_MS) slow.push(`${name}: ${ms.toFixed(0)} ms`);
        };
        const fill = (unit: string) => unit.repeat(SIZE / unit.length);
        for (const unit of ["<", "<style", "<li ", " "]) time(`html ${unit}`, () => htmlToText(fill(unit) + "x"));
        for (const unit of ["a", " ", "mailto:", "(http://a.test) "]) time(`text ${unit}`, () => bubble(`${fill(unit)} http://a.test`));
        time("text )", () => bubble(`http://a.test/${fill(")")}`));
        time("links <a>", () => bubble("Site: http://a.test", fill("<a>")));
        time("subject", () => normalizeSubject(`re${fill(" ")}x`));
        assert.deepEqual(slow, []);
    });

    test("a body with hundreds of thousands of lines is shown", () => {
        assert.match(bubble("hola\n".repeat(300_000)), /hola/);
    });

    test("an unknown entity stays as written", () => {
        assert.equal(decodeEntities("&AMP; &constructor; &nope;"), "& &constructor; &nope;");
    });

    test("scripts, styles and tags are left out; markup that never closes stays as text", () => {
        assert.equal(htmlToText("<HEAD><title>x</title></head><style>a{}</STYLE><p>One  \n</p><ul><li class=a>Two</li></ul><script>if (a<b) c()</script>"), "One\n\n- Two");
        assert.equal(htmlToText("<p>a <style>b</p> 1 < 2"), "a b\n 1 < 2");
    });
});
