/**
 * Email sent to a parent when the daycare cancels their tour (for example because the owner
 * has a special event that day).
 *
 * The parent picks a language on the booking form: `en` and `zh` get that language only, while
 * `both` or a missing value (bookings made before the field existed) get Chinese and English
 * in one message.
 *
 * @module parent-emails
 */

import { escapeHtml } from "@/lib/email";
import { localizePath } from "@/lib/i18n";
import { partners } from "@/data/partners";
import { SITE_URL } from "@/lib/site";
import { compactTime } from "@/lib/tour-slots";
import { getTimeZoneName } from "@/lib/utils-date";
import type { Booking } from "@/lib/types";

type EmailLocale = "en" | "zh";

/** Order matters: Chinese first when both are sent. */
const BOTH: EmailLocale[] = ["zh", "en"];

/**
 * Which languages an email should be written in.
 *
 * @param language - Stored preference; anything unrecognised counts as "no preference"
 */
export function emailLanguages(language: unknown): EmailLocale[] {
  if (language === "en") return ["en"];
  if (language === "zh") return ["zh"];
  return BOTH;
}

/** Long weekday + date, e.g. "Saturday, January 2, 2027" / "2027年1月2日 星期六". */
function longDate(date: string, locale: EmailLocale): string {
  const day = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(day.getTime())) return date;

  return day.toLocaleDateString(locale === "zh" ? "zh-TW" : "en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
}

function daycareName(booking: Booking, locale: EmailLocale): string {
  const partner = partners.find((p) => p.slug === booking.daycareSlug);
  if (locale === "zh" && partner?.name_zh) return partner.name_zh;
  return partner?.name ?? booking.daycareName ?? booking.daycareSlug;
}

const BUTTON =
  "display: inline-block; background: #0F3B4C; color: white; padding: 12px 24px; text-decoration: none; border-radius: 5px;";

const COPY = {
  en: {
    subject: (name: string, date: string) => `Tour Cancelled: ${name} on ${date}`,
    title: "Your Tour Has Been Cancelled",
    greeting: (name: string) => `Dear ${name},`,
    intro: (daycare: string) =>
      `We are sorry — <strong>${daycare}</strong> has a special event or scheduling arrangement on the day of your tour and is unable to host it, so your booking has been cancelled.`,
    date: "Date",
    time: "Time",
    invite: "We would still love to meet you. Please choose another date that works for you.",
    button: "Choose a New Date",
  },
  zh: {
    subject: (name: string, date: string) => `參觀已取消：${name}（${date}）`,
    title: "您的參觀預約已取消",
    greeting: (name: string) => `${name} 您好，`,
    intro: (daycare: string) =>
      `很抱歉，<strong>${daycare}</strong> 在您預約參觀的當天有特別活動或行程安排，無法接待參觀，因此您的預約已被取消。`,
    date: "日期",
    time: "時間",
    invite: "我們仍誠摯歡迎您前來參觀，請選擇其他合適的日期重新預約。",
    button: "重新預約參觀",
  },
} as const;

function section(booking: Booking, locale: EmailLocale, baseUrl: string): string {
  const copy = COPY[locale];
  const timeZone = getTimeZoneName(booking.date);
  const time = locale === "zh" ? compactTime(booking.time, "zh") : booking.time;
  const bookUrl = `${baseUrl}${localizePath(`/book-tour?partner=${encodeURIComponent(booking.daycareSlug)}`, locale)}`;

  return `
    <div lang="${locale === "zh" ? "zh-Hant" : "en"}">
      <h2 style="color: #d9534f;">${copy.title}</h2>
      <p>${copy.greeting(escapeHtml(booking.name))}</p>
      <p>${copy.intro(escapeHtml(daycareName(booking, locale)))}</p>
      <div style="background: #f5f5f5; padding: 15px; border-radius: 8px; margin: 20px 0;">
        <p style="margin: 0 0 8px;"><strong>${copy.date}:</strong> ${escapeHtml(longDate(booking.date, locale))}</p>
        <p style="margin: 0;"><strong>${copy.time}:</strong> ${escapeHtml(time)} ${escapeHtml(timeZone)}</p>
      </div>
      <p>${copy.invite}</p>
      <div style="margin: 30px 0;">
        <a href="${bookUrl}" style="${BUTTON}">${copy.button}</a>
      </div>
    </div>`;
}

/**
 * Build the "the daycare cancelled your tour" email.
 *
 * @param booking - The cancelled booking
 * @param options.baseUrl - Site origin for the re-booking link, overridable for tests
 * @returns Subject and HTML body
 */
export function buildDaycareCancelledEmail(
  booking: Booking,
  options: { baseUrl?: string } = {}
): { subject: string; html: string } {
  const baseUrl = options.baseUrl ?? SITE_URL;
  const languages = emailLanguages(booking.language);

  const subject = languages
    .map((locale) => COPY[locale].subject(daycareName(booking, locale), booking.date))
    .join(" / ");

  const divider = `<hr style="border: none; border-top: 1px solid #e5e5e5; margin: 32px 0;">`;
  const body = languages.map((locale) => section(booking, locale, baseUrl)).join(divider);

  return {
    subject,
    html: `<div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">${body}</div>`,
  };
}
