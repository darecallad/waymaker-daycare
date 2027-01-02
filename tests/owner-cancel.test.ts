import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createOwnerCancelToken,
  isBookingId,
  isOwnerCancelTokenValid,
  ownerCancelUrl,
} from "@/lib/owner-cancel";
import { buildDaycareCancelledEmail, emailLanguages } from "@/lib/parent-emails";
import { partners } from "@/data/partners";
import type { Booking } from "@/lib/types";

const partner = partners.find((p) => p.slug === "sweet-butterfly-daycare")!;

const booking = (overrides: Partial<Booking> = {}): Booking => ({
  id: "0b7e3f0e-5a7c-4c58-9d3e-2f1c7a9a1b11",
  name: "Mei Lin",
  email: "mei@example.com",
  daycareName: partner.name,
  daycareSlug: partner.slug,
  date: "2027-01-02",
  time: "10:00 AM - 11:00 AM",
  status: "cancelled",
  createdAt: "2026-12-30T00:00:00.000Z",
  ...overrides,
});

const CJK = /[\u4e00-\u9fff]/;

test("owner cancel token: only the matching token passes, and only its hash is kept", () => {
  const { token, hash } = createOwnerCancelToken();

  assert.notEqual(token, hash);
  assert.ok(isOwnerCancelTokenValid({ ownerCancelTokenHash: hash }, token));
  assert.ok(!isOwnerCancelTokenValid({ ownerCancelTokenHash: hash }, createOwnerCancelToken().token));
  assert.ok(!isOwnerCancelTokenValid({ ownerCancelTokenHash: hash }, hash));
});

test("owner cancel token: bookings without a hash, and junk tokens, never pass", () => {
  const { token, hash } = createOwnerCancelToken();

  assert.ok(!isOwnerCancelTokenValid({}, token));
  assert.ok(!isOwnerCancelTokenValid({ ownerCancelTokenHash: "nope" }, token));
  for (const junk of [undefined, null, "", 42, ["a"], "x".repeat(500)]) {
    assert.ok(!isOwnerCancelTokenValid({ ownerCancelTokenHash: hash }, junk));
  }
});

test("only UUIDs are accepted as booking ids, so the id can never address another Redis key", () => {
  assert.ok(isBookingId("0b7e3f0e-5a7c-4c58-9d3e-2f1c7a9a1b11"));
  for (const bad of ["email:abc:date:2027-01-02", "../x", "", undefined, ["0b7e3f0e-5a7c-4c58-9d3e-2f1c7a9a1b11"]]) {
    assert.ok(!isBookingId(bad));
  }
});

test("owner cancel link carries the booking id and token", () => {
  const url = new URL(ownerCancelUrl("0b7e3f0e-5a7c-4c58-9d3e-2f1c7a9a1b11", "abc-_123", "https://example.com"));

  assert.equal(url.origin + url.pathname, "https://example.com/booking/owner-cancel");
  assert.equal(url.searchParams.get("id"), "0b7e3f0e-5a7c-4c58-9d3e-2f1c7a9a1b11");
  assert.equal(url.searchParams.get("token"), "abc-_123");
});

test("parent language: en and zh are honoured, everything else gets both", () => {
  assert.deepEqual(emailLanguages("en"), ["en"]);
  assert.deepEqual(emailLanguages("zh"), ["zh"]);
  for (const other of ["both", undefined, null, "fr", ""]) {
    assert.deepEqual(emailLanguages(other), ["zh", "en"]);
  }
});

test("cancel email: English-only parent gets no Chinese", () => {
  const { subject, html } = buildDaycareCancelledEmail(booking({ language: "en" }), { baseUrl: "https://example.com" });

  assert.equal(subject, `Tour Cancelled: ${partner.name} on 2027-01-02`);
  assert.match(html, /Your Tour Has Been Cancelled/);
  assert.match(html, /Saturday, January 2, 2027/);
  assert.match(html, /special event or scheduling arrangement/);
  assert.match(html, /href="https:\/\/example\.com\/book-tour\?partner=sweet-butterfly-daycare"/);
  assert.doesNotMatch(subject + html, CJK);
});

test("cancel email: Chinese-only parent gets no English copy and the Chinese booking page", () => {
  const { subject, html } = buildDaycareCancelledEmail(booking({ language: "zh" }), { baseUrl: "https://example.com" });

  assert.equal(subject, `參觀已取消：${partner.name_zh}（2027-01-02）`);
  assert.match(html, /您的參觀預約已取消/);
  assert.match(html, /上午10:00–11:00/);
  assert.match(html, /href="https:\/\/example\.com\/zh\/book-tour\?partner=sweet-butterfly-daycare"/);
  assert.doesNotMatch(html, /Your Tour Has Been Cancelled|Dear |Choose a New Date/);
});

test("cancel email: no language or 'both' puts Chinese first, then English", () => {
  for (const language of [undefined, "both" as const]) {
    const { subject, html } = buildDaycareCancelledEmail(booking({ language }), { baseUrl: "https://example.com" });

    assert.ok(subject.includes("參觀已取消") && subject.includes("Tour Cancelled"));
    assert.ok(html.indexOf("您的參觀預約已取消") < html.indexOf("Your Tour Has Been Cancelled"));
    assert.match(html, /zh\/book-tour/);
    assert.match(html, /"https:\/\/example\.com\/book-tour\?partner=/);
  }
});

test("cancel email: the parent name is escaped", () => {
  const { html } = buildDaycareCancelledEmail(booking({ name: `<img src=x onerror=alert(1)>` }));

  assert.ok(!html.includes("<img"));
  assert.match(html, /&lt;img/);
});
