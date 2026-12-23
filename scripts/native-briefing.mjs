import { Temporal } from "@js-temporal/polyfill";
import { setTimeout as sleep } from "node:timers/promises";

export function dailyWindow(date, zone = Temporal.Now.timeZoneId(), time) {
  const day = date
    ? Temporal.PlainDate.from(date, { overflow: "reject" })
    : Temporal.Now.plainDateISO(zone);
  const instant = (value) =>
    value.toInstant().toString({ smallestUnit: "millisecond" });
  const window = {
    from: instant(day.toZonedDateTime(zone)),
    until: instant(day.add({ days: 1 }).toZonedDateTime(zone)),
  };
  if (time !== undefined) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time))
      throw new Error("Expected a daily time in HH:MM format");
    // Temporal chooses the first repeated time and moves a skipped time forward by the gap.
    window.at = instant(
      day.toZonedDateTime({ timeZone: zone, plainTime: time }),
    );
  }
  return window;
}

export async function watchBriefing(api, time, zone) {
  for (;;) {
    const window = dailyWindow(undefined, zone, time);
    try {
      const { ready, briefing } = await api("/briefing/due", window);
      if (ready) console.log(JSON.stringify({ ...window, ...briefing }));
    } catch (error) {
      if (error.status && error.status < 500) throw error;
      console.error("Briefing check failed. Retrying in one minute.");
    }
    await sleep(60_000);
  }
}
