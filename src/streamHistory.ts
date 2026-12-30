/** Stored plays and airplay reports: options, request fields, time ranges, the report file. */
import { AudDInvalidRequestError, AudDSerializationError } from "./errors.js";
import type { Bytes, FileResponse, FormFieldValue } from "./http.js";

/** The API gives up after 1 minute for plays, and after 2 minutes for a report. */
export const PLAYS_TIMEOUT_MS = 90_000;
export const REPORT_TIMEOUT_MS = 150_000;

/**
 * One request can ask for at most 93 days, so a longer range is split into
 * parts of 90 days. The last part is always longer than a day: if the clock
 * here is a bit fast, a short one could begin in the API's future.
 */
const PART_SEC = 90 * 86_400;
const LAST_PART_MAX_SEC = 91 * 86_400;

/** As seconds, a larger number is a time after the year 5000, so it's in milliseconds. */
const MAX_SEC = 100_000_000_000;

/** A longer range is a mistake, such as a date that means "no end". It would be thousands of requests. */
const YEARS_100_SEC = 36_525 * 86_400;

export interface StreamPlaysOptions {
  /**
   * One stream or several: `7`, `[7, 8]` or `"7,8"`. All of your streams by
   * default, also the ones you've deleted.
   */
  radioId?: number | string | readonly number[];
  /**
   * Plays that started at this time or later: a `Date`, or seconds since
   * 1970. 24 hours before `toTime` by default.
   */
  fromTime?: Date | number;
  /** Plays that started before this time. Now by default. */
  toTime?: Date | number;
  /** `"asc"` for the oldest plays first (the default), `"desc"` for the newest. */
  order?: "asc" | "desc";
  /**
   * How many plays each request asks for, up to 1000 (100 by default). A
   * larger number is faster, but if your callbacks have data from Apple Music
   * or Spotify, 1000 plays can be 12 MB.
   */
  pageSize?: number;
  /** Additional form fields the typed options don't cover. Typed options win on collision. */
  extraParameters?: Record<string, string>;
}

export interface StreamPlaysPageOptions extends Omit<StreamPlaysOptions, "pageSize"> {
  /** How many plays you want on the page, up to 1000 (100 by default). */
  limit?: number;
  /** For the next page: `nextCursor` of the page before it. */
  cursor?: string | undefined;
}

export interface StreamReportOptions {
  /** Plays that started at this time or later: a `Date`, or seconds since 1970. */
  fromTime: Date | number;
  /** Plays that started before this time. The range can be up to 93 days long. */
  toTime: Date | number;
  /** One stream or several: `7`, `[7, 8]` or `"7,8"`. All of your streams by default. */
  radioId?: number | string | readonly number[];
  /**
   * `"stream,song,day"` (default), `"stream,song"`, `"song,day"` or `"song"`.
   * An array of these words works, too.
   */
  groupBy?: string | readonly string[];
  /** The time zone for the days, for example `"Europe/Berlin"`. `"UTC"` by default. */
  timezone?: string;
  /** Additional form fields the typed options don't cover. Typed options win on collision. */
  extraParameters?: Record<string, string>;
}

export interface StreamReportFileOptions extends StreamReportOptions {
  format: "csv" | "xlsx";
}

/** An airplay report as a CSV or Excel file. */
export interface StreamReportFile {
  content: Bytes;
  /** A name for the file, for example `audd-airplay-20261201-20261231.csv`. */
  filename: string;
}

export type Fields = Record<string, FormFieldValue>;

function invalid(message: string): AudDInvalidRequestError {
  return new AudDInvalidRequestError({ errorCode: 0, message, httpStatus: 0 });
}

/** Whole seconds since 1970 for a time the caller passed as `name`. */
function unixSeconds(name: string, time: Date | number | undefined): number | undefined {
  if (time === undefined) return undefined;
  const seconds = time instanceof Date ? time.getTime() / 1000 : time;
  if (!Number.isFinite(seconds)) {
    throw invalid(
      `${name} must be a Date or seconds since 1970, not ${String(time)} (${typeof time})`,
    );
  }
  if (typeof time === "number" && time > MAX_SEC) {
    throw invalid(`${name} is in milliseconds. Pass new Date(${String(time)}), or seconds since 1970`);
  }
  return Math.floor(seconds);
}

/** One stream ID, or several separated by commas. */
function radioIds(radioId: number | string | readonly number[] | undefined): string | undefined {
  if (radioId === undefined) return undefined;
  const ids = String(radioId);
  if (ids === "") throw invalid("radioId is empty. Leave it out to ask for all of your streams");
  return ids;
}

/** The fields of a request: the typed ones that were given win over the extra ones. */
function withExtra(extra: Record<string, string> | undefined, typed: Fields): Fields {
  const fields: Fields = { ...extra };
  for (const [name, value] of Object.entries(typed)) {
    if (value !== undefined) fields[name] = value;
  }
  return fields;
}

export function playsPageFields(opts: StreamPlaysPageOptions): Fields {
  return withExtra(opts.extraParameters, {
    radio_id: radioIds(opts.radioId),
    from_time: unixSeconds("fromTime", opts.fromTime),
    to_time: unixSeconds("toTime", opts.toTime),
    order: opts.order,
    limit: opts.limit,
    cursor: opts.cursor,
  });
}

/** The first request of each part of the time range, in the order of the plays. */
export function playsRequests(opts: StreamPlaysOptions): Fields[] {
  const { order = "asc", pageSize: limit = 100 } = opts;
  const radio_id = radioIds(opts.radioId);
  let from_time = unixSeconds("fromTime", opts.fromTime);
  const to_time = unixSeconds("toTime", opts.toTime);
  const requests: Fields[] = [];
  const add = (from_time: number | undefined, to_time: number | undefined): void => {
    requests.push(withExtra(opts.extraParameters, { radio_id, from_time, to_time, order, limit }));
  };
  if (from_time !== undefined) {
    const end = to_time ?? Date.now() / 1000;
    if (end - from_time > YEARS_100_SEC) {
      throw invalid(
        "fromTime and toTime are more than 100 years apart. Leave toTime out to get the plays until now",
      );
    }
    for (; end - from_time > LAST_PART_MAX_SEC; from_time += PART_SEC) {
      add(from_time, from_time + PART_SEC);
    }
  }
  add(from_time, to_time);
  return order === "desc" ? requests.reverse() : requests;
}

/** The request for the next page. The cursor stands for the streams, the times and the order. */
export function nextPageFields(fields: Fields, cursor: string): Fields {
  return {
    ...fields,
    radio_id: undefined,
    from_time: undefined,
    to_time: undefined,
    order: undefined,
    cursor,
  };
}

export function reportFields(opts: StreamReportOptions): Fields {
  return withExtra(opts.extraParameters, {
    from_time: unixSeconds("fromTime", opts.fromTime),
    to_time: unixSeconds("toTime", opts.toTime),
    radio_id: radioIds(opts.radioId),
    group_by: opts.groupBy?.toString(), // an array gives the words with commas in between
    timezone: opts.timezone,
  });
}

/** The report file of a response that isn't an error of the API. */
export function parseReportFile(resp: FileResponse, format: string): StreamReportFile {
  if (resp.content === undefined) {
    throw new AudDSerializationError(
      `Expected a ${format} file, got ${resp.contentType || "no content type"} (HTTP ${String(resp.httpStatus)})`,
      resp.rawText,
    );
  }
  const name = /filename="?([^";]+)/.exec(resp.contentDisposition)?.[1] ?? "";
  const file: StreamReportFile = {
    content: resp.content,
    // Only the name: a folder in it would be a surprise for somebody who saves the file.
    filename:
      name.replace(/^.*[/\\]/, "").replace(/^[. ]+|[. ]+$/g, "") || `audd-airplay.${format}`,
  };
  // console.log shows how long the file is, and not its bytes.
  return Object.defineProperty(file, Symbol.for("nodejs.util.inspect.custom"), {
    value: () =>
      `{ content: Uint8Array(${String(file.content.length)}), filename: "${file.filename}" }`,
  });
}
