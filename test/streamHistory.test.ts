/** Stored plays and airplay reports: `streams.plays`, `playsPage`, `report`, `reportFile`. */
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AudD, type AudDEvent, type AudDOptions } from "../src/client.js";
import {
  AudDConnectionError,
  AudDInvalidRequestError,
  AudDSerializationError,
  AudDServerError,
  AudDSubscriptionError,
} from "../src/errors.js";
import type { StreamPlay } from "../src/models.js";
import type { Streams } from "../src/streams.js";

const DAY = 86_400;
const START = 1797724800; // 2026-12-20 00:00 UTC
const RANGE = { fromTime: START, toTime: START + DAY };
const ASKED_RANGE = { from_time: "1797724800", to_time: "1797811200" };

const LIVE_FAST = {
  artist: "Alan Walker, A$AP Rocky",
  title: "Live Fast (PUBGM)",
  album: "Live Fast (PUBGM)",
  release_date: "2019-07-25",
  label: "MER Recordings",
};
const PLAYS = [
  {
    play_id: "pl_47960ecf3bd0259a",
    start_time: 1797762703,
    radio_id: 7,
    timestamp: "2026-12-20 10:31:43",
    play_length: 111,
    results: [
      { score: 100, ...LIVE_FAST, timecode: "00:42", song_link: "https://lis.tn/LiveFastPUBGM" },
      { score: 80, artist: "Somebody Else", title: "Live Fast (Cover)", timecode: "00:42" },
    ],
  },
  {
    play_id: "pl_1c05a7e2f4b8d913",
    start_time: 1797762962,
    radio_id: 8,
    timestamp: "2026-12-20 10:36:02",
    play_length: null,
    results: [
      { score: 87, ...LIVE_FAST, timecode: "00:09", isrc: "NOG841903010", upc: "886447859193" },
    ],
  },
  {
    play_id: "pl_5e21bb07c96f3a48",
    start_time: 1797763215,
    radio_id: 7,
    timestamp: "2026-12-20 10:40:15",
    play_length: 187,
    results: [{ score: 100, timecode: "00:31", audio_id: 146 }],
  },
];
const IDS = PLAYS.map((p) => p.play_id);
const ROWS = [
  {
    radio_id: 7,
    date: "2026-12-20",
    artist: "Alan Walker, A$AP Rocky",
    title: "Live Fast (PUBGM)",
    album: "Live Fast (PUBGM)",
    label: "MER Recordings",
    isrc: "NOG841903010",
    upc: "886447859193",
    plays: 14,
    play_length: 1554,
  },
  {
    radio_id: 7,
    date: "2026-12-20",
    artist: "",
    title: "",
    album: "",
    label: "",
    isrc: "",
    upc: "",
    audio_id: 146,
    plays: 2,
    play_length: 374,
  },
];

const success = (result: unknown): Response => Response.json({ status: "success", result });
const pageOf = (plays: unknown[], next_cursor: string | null = null): Response =>
  success({ plays, next_cursor });
const errorOf = (code: number, message: string): Response =>
  Response.json({ status: "error", error: { error_code: code, error_message: message } });
const TOO_LONG = "from `from_time` to `to_time` can be at most 92 days.";
const busy = (status: number): Response => new Response("busy", { status });

/** The answer to a request for a file. The default headers are those of a CSV report. */
function fileOf(
  content: BodyInit,
  disposition = 'attachment; filename="audd-airplay-20261220-20261220.csv"',
  type = "text/csv; charset=utf-8",
): Response {
  return new Response(content, {
    headers: { "content-type": type, "content-disposition": disposition },
  });
}

/** A client whose requests get these answers one after another, and what the requests had. */
function clientWith(answers: (Response | Error)[], opts: AudDOptions = {}) {
  const asked: Record<string, FormDataEntryValue>[] = [];
  const urls: string[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    expect(req.method).toBe("POST");
    urls.push(req.url);
    asked.push(Object.fromEntries(await req.formData()));
    const answer = answers.shift();
    if (answer === undefined) throw new Error("one request too many");
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const audd = new AudD({ apiToken: "t", fetch: fetchImpl, backoffFactorMs: 0, ...opts });
  return {
    audd,
    streams: audd.streams,
    urls,
    /** The form fields of each request, without the token. */
    asked: () => asked.map(({ api_token: _, ...fields }) => fields),
    tokens: () => asked.map((fields) => fields["api_token"]),
  };
}

async function all(plays: AsyncIterable<StreamPlay>): Promise<StreamPlay[]> {
  const found: StreamPlay[] = [];
  for await (const play of plays) found.push(play);
  return found;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("streams.playsPage", () => {
  it("returns typed plays and the next cursor", async () => {
    const { streams, asked, urls, tokens } = clientWith([pageOf(PLAYS, "abc")]);
    const page = await streams.playsPage({ radioId: [7, 8], ...RANGE, order: "desc", limit: 3 });
    expect(urls).toEqual(["https://api.audd.io/getStreamPlays/"]);
    expect(tokens()).toEqual(["t"]);
    expect(asked()).toEqual([{ radio_id: "7,8", ...ASKED_RANGE, order: "desc", limit: "3" }]);
    expect(page.nextCursor).toBe("abc");

    const [first, second, third] = page.plays;
    expect(first).toMatchObject({
      playId: "pl_47960ecf3bd0259a",
      startTime: 1797762703,
      radioId: 7,
      timestamp: "2026-12-20 10:31:43",
      playLength: 111,
      song: {
        artist: "Alan Walker, A$AP Rocky",
        title: "Live Fast (PUBGM)",
        releaseDate: "2019-07-25",
        songLink: "https://lis.tn/LiveFastPUBGM",
      },
      alternatives: [{ artist: "Somebody Else", title: "Live Fast (Cover)" }],
      extras: {},
      rawResponse: PLAYS[0],
    });
    expect(first?.alternatives).toHaveLength(1);
    expect(second?.playLength).toBeUndefined(); // null in the answer
    expect(second?.song).toMatchObject({ isrc: "NOG841903010", upc: "886447859193" });
    expect(third?.song).toMatchObject({ audioId: 146, artist: undefined, title: undefined });
  });

  it("sends only what was given", async () => {
    const { streams, asked } = clientWith([pageOf([]), pageOf([], "def")]);
    const page = await streams.playsPage();
    expect(page.plays).toEqual([]);
    expect(page.nextCursor).toBeUndefined();
    await streams.playsPage({ cursor: "abc" });
    expect(asked()).toEqual([{}, { cursor: "abc" }]);
  });

  it("throws the errors of the API", async () => {
    const { streams } = clientWith([
      errorOf(612, `Getting stream plays failed: ${TOO_LONG}`),
      errorOf(904, "Getting stream plays failed: getStreamPlays is not available with your api_token."),
    ]);
    const tooLong = await streams.playsPage({ fromTime: 1, toTime: START }).catch((e: unknown) => e);
    expect(tooLong).toBeInstanceOf(AudDInvalidRequestError);
    expect(tooLong).toMatchObject({
      errorCode: 612,
      serverMessage: `Getting stream plays failed: ${TOO_LONG}`,
    });
    await expect(streams.playsPage()).rejects.toThrow(AudDSubscriptionError);
  });
});

describe("times and stream IDs", () => {
  it("takes a Date or seconds since 1970, and sends whole seconds", async () => {
    const { streams, asked } = clientWith([pageOf([]), pageOf([]), pageOf([])]);
    await streams.playsPage({
      radioId: 7,
      fromTime: new Date("2026-12-20T01:00:00+01:00"),
      toTime: new Date("2026-12-21T00:00:00.999Z"),
    });
    await streams.playsPage({ radioId: "7,8", fromTime: START + 0.9, toTime: START + DAY });
    await streams.playsPage({ radioId: 0, fromTime: new Date(-1), toTime: 0 });
    expect(asked()).toEqual([
      { radio_id: "7", ...ASKED_RANGE },
      { radio_id: "7,8", ...ASKED_RANGE },
      { radio_id: "0", from_time: "-1", to_time: "0" },
    ]);
  });

  const wrong: [string, object, RegExp][] = [
    ["a text as fromTime", { fromTime: "2026-12-20" }, /fromTime must be a Date.*2026-12-20/],
    ["a number in a text", { toTime: "1797811200" }, /toTime must be a Date.*1797811200 \(string\)/],
    ["an invalid Date", { fromTime: new Date("20.12.2026 25:00") }, /fromTime.*Invalid Date/],
    ["NaN", { toTime: NaN }, /toTime.*NaN/],
    ["null", { fromTime: null }, /fromTime.*null/],
    ["milliseconds", { fromTime: 1797724800000 }, /fromTime is in milliseconds.*new Date\(1797724800000\)/],
    ["the first number that counts as milliseconds", { toTime: 100_000_000_001 }, /toTime is in milliseconds/],
    ["an empty list of streams", { radioId: [] }, /radioId is empty.*all of your streams/],
    ["an empty text as the streams", { radioId: "" }, /radioId is empty/],
  ];
  it.each(wrong)("refuses %s, before anything is sent", async (_name, given, message) => {
    const { streams, asked } = clientWith([]);
    const opts = { ...RANGE, ...given };
    // At once, and not when the first play is read.
    expect(() => streams.plays(opts)).toThrow(message);
    expect(() => streams.plays(opts)).toThrow(AudDInvalidRequestError);
    await expect(streams.playsPage(opts)).rejects.toThrow(message);
    await expect(streams.report(opts)).rejects.toThrow(message);
    await expect(streams.reportFile({ ...opts, format: "csv" })).rejects.toThrow(message);
    expect(asked()).toEqual([]);
  });

  it("reads the options when it's called, and leaves them as they are", async () => {
    // Each request is sent twice: the first attempt fails.
    const answers = [pageOf([]), pageOf([]), success({ rows: [] }), fileOf("x")];
    const { streams, asked } = clientWith(answers.flatMap((answer) => [busy(502), answer]));
    const given = () => ({
      radioId: [7],
      fromTime: new Date("2026-12-20"),
      toTime: new Date("2026-12-21"),
      extraParameters: { new: "1" },
    });
    const calls: ((opts: ReturnType<typeof given>) => AsyncIterable<StreamPlay> | Promise<unknown>)[] = [
      (opts) => streams.plays(opts),
      (opts) => streams.playsPage(opts),
      (opts) => streams.report(opts),
      (opts) => streams.reportFile({ ...opts, format: "csv" }),
    ];
    for (const call of calls) {
      const opts = given();
      const result = call(opts);
      expect(opts).toEqual(given());
      opts.radioId.push(8);
      opts.toTime.setTime(0);
      opts.extraParameters.new = "2";
      await (result instanceof Promise ? result : all(result));
    }
    expect(asked()).toMatchObject(Array(8).fill({ radio_id: "7", ...ASKED_RANGE, new: "1" }));
  });

  it("leaves times that are far away to the API", async () => {
    const { streams, asked } = clientWith([pageOf([]), pageOf([])]);
    await streams.playsPage({ toTime: 100_000_000_000 }); // the largest number that counts as seconds
    await streams.playsPage({ toTime: new Date("9999-12-31") });
    expect(asked()).toEqual([{ to_time: "100000000000" }, { to_time: "253402214400" }]);
  });
});

describe("extra parameters", () => {
  const extraParameters = { new: "1", radio_id: "9", order: "up", limit: "5", timezone: "Asia/Tokyo" };

  it("go with every request, and typed options win", async () => {
    const { streams, asked } = clientWith([
      pageOf(PLAYS, "one"),
      pageOf([], "two"),
      pageOf([]),
      pageOf([]),
      success({ rows: [] }),
      fileOf("x"),
    ]);
    const zone = { timezone: "Europe/Berlin" };
    await all(streams.plays({ radioId: 7, extraParameters }));
    await streams.playsPage({ cursor: "abc", extraParameters });
    await streams.report({ ...RANGE, ...zone, extraParameters });
    await streams.reportFile({ ...RANGE, ...zone, format: "csv", extraParameters });
    expect(asked()).toEqual([
      { new: "1", timezone: "Asia/Tokyo", radio_id: "7", order: "asc", limit: "100" },
      // The cursor stands for the streams, the times and the order: the API refuses other values.
      { new: "1", timezone: "Asia/Tokyo", limit: "100", cursor: "one" },
      { new: "1", timezone: "Asia/Tokyo", limit: "100", cursor: "two" },
      { ...extraParameters, cursor: "abc" },
      { ...extraParameters, ...ASKED_RANGE, ...zone },
      { ...extraParameters, ...ASKED_RANGE, ...zone, format: "csv" },
    ]);
  });

  it("stand in for typed options that weren't given", async () => {
    const { streams, asked } = clientWith([pageOf([], "one"), pageOf([])]);
    await all(streams.plays({ extraParameters: { radio_id: "9" } }));
    expect(asked()).toEqual([
      { radio_id: "9", order: "asc", limit: "100" },
      { cursor: "one", limit: "100" },
    ]);
  });

  it("go with each part of a long range", async () => {
    const { streams, asked } = clientWith([pageOf([], "one"), pageOf([]), pageOf([])]);
    const extra = { new: "1", from_time: "5", to_time: "6" };
    await all(streams.plays({ fromTime: START, toTime: START + 100 * DAY, extraParameters: extra }));
    const border = String(START + 90 * DAY);
    expect(asked()).toEqual([
      { new: "1", from_time: String(START), to_time: border, order: "asc", limit: "100" },
      { new: "1", cursor: "one", limit: "100" },
      { new: "1", from_time: border, to_time: String(START + 100 * DAY), order: "asc", limit: "100" },
    ]);
  });
});

describe("streams.plays", () => {
  it("goes through all the pages, and asks for a page only when it's needed", async () => {
    const { streams, asked } = clientWith([
      pageOf(PLAYS.slice(0, 2), "one"),
      pageOf([], "two"),
      pageOf(PLAYS.slice(2)),
    ]);
    const plays = streams.plays({ radioId: 7, ...RANGE, pageSize: 2 });
    const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));
    await pause();
    expect(asked()).toEqual([]);
    expect((await plays.next()).value?.playId).toBe(IDS[0]);
    expect((await plays.next()).value?.playId).toBe(IDS[1]);
    await pause();
    expect(asked()).toHaveLength(1);
    expect((await all(plays)).map((p) => p.playId)).toEqual([IDS[2]]);
    expect(asked()).toEqual([
      { radio_id: "7", ...ASKED_RANGE, order: "asc", limit: "2" },
      { cursor: "one", limit: "2" },
      { cursor: "two", limit: "2" },
    ]);
  });

  it("without options, leaves the times to the API", async () => {
    const { streams, asked } = clientWith([pageOf(PLAYS)]);
    expect((await all(streams.plays())).map((p) => p.playId)).toEqual(IDS);
    expect(asked()).toEqual([{ order: "asc", limit: "100" }]);
  });

  it("stops when a page has an empty cursor or none", async () => {
    const { streams } = clientWith([pageOf(PLAYS, ""), success({ plays: PLAYS })]);
    expect(await all(streams.plays())).toHaveLength(3);
    expect(await all(streams.plays())).toHaveLength(3);
  });

  it.each(["asc", "desc"] as const)("splits a long range into parts of 90 days (%s)", async (order) => {
    const end = START + 200 * DAY + 5;
    const { streams, asked } = clientWith([
      pageOf(PLAYS.slice(0, 1)),
      pageOf(PLAYS.slice(1, 2), "one"),
      pageOf([]),
      pageOf(PLAYS.slice(2)),
    ]);
    const plays = await all(streams.plays({ radioId: [7, 8], fromTime: START, toTime: end, order }));
    expect(plays.map((p) => p.playId)).toEqual(IDS); // in the order of the answers
    const parts = [
      [START, START + 90 * DAY],
      [START + 90 * DAY, START + 180 * DAY],
      [START + 180 * DAY, end],
    ].map(([from, to]) => ({
      radio_id: "7,8",
      from_time: String(from),
      to_time: String(to),
      order,
      limit: "100",
    }));
    if (order === "desc") parts.reverse();
    expect(asked()).toEqual([parts[0], parts[1], { cursor: "one", limit: "100" }, parts[2]]);
  });

  // The last number: how many days after the start each request begins.
  it.each<[string, number, number[]]>([
    ["90 days and 5 seconds", 90 * DAY + 5, [0]],
    ["91 days", 91 * DAY, [0]],
    ["91 days and a second", 91 * DAY + 1, [0, 90]],
    ["180 days and 5 seconds", 180 * DAY + 5, [0, 90]],
    ["181 days", 181 * DAY, [0, 90]],
    ["181 days and a second", 181 * DAY + 1, [0, 90, 180]],
  ])("has no last part of a few seconds: %s", async (_name, length, days) => {
    vi.useFakeTimers({ now: (START + length) * 1000, toFake: ["Date"] });
    const { streams, asked } = clientWith([...days, ...days].map(() => pageOf([])));
    await all(streams.plays({ fromTime: START }));
    await all(streams.plays({ fromTime: START, toTime: START + length }));
    const partsUntil = (end: object): object[] =>
      days.map((day, i) => ({
        from_time: String(START + day * DAY),
        ...(i < days.length - 1 ? { to_time: String(START + (day + 90) * DAY) } : end),
        order: "asc",
        limit: "100",
      }));
    expect(asked()).toEqual([...partsUntil({}), ...partsUntil({ to_time: String(START + length) })]);
  });

  it("refuses a range of more than 100 years", () => {
    const { streams } = clientWith([]);
    const years100 = 36_525 * DAY;
    const message = /more than 100 years apart.*Leave toTime out/;
    for (const toTime of [START + years100 + 1, 9_999_999_999, new Date("9999-12-31")]) {
      expect(() => streams.plays({ fromTime: START, toTime })).toThrow(message);
      expect(() => streams.plays({ fromTime: START, toTime })).toThrow(AudDInvalidRequestError);
    }
    expect(() => streams.plays({ fromTime: START, toTime: START + years100 })).not.toThrow();
    expect(() => streams.plays({ fromTime: 0 })).not.toThrow(); // everything until now
  });

  it("leaves a range that ends before it starts to the API", async () => {
    const { streams, asked } = clientWith([errorOf(906, "`from_time` must be before `to_time`.")]);
    const plays = streams.plays({ fromTime: START, toTime: START - 100 * DAY });
    await expect(plays.next()).rejects.toThrow(/must be before/);
    expect(asked()).toMatchObject([{ from_time: String(START), to_time: String(START - 100 * DAY) }]);
  });

  it.each(["asc", "desc"] as const)("from long ago until now: the newest part has no end (%s)", async (order) => {
    vi.useFakeTimers({ now: (START + 100 * DAY) * 1000 + 999, toFake: ["Date"] });
    const { streams, asked } = clientWith([pageOf([]), pageOf([])]);
    await all(streams.plays({ fromTime: START, order }));
    const parts = [
      { from_time: String(START), to_time: String(START + 90 * DAY), order, limit: "100" },
      { from_time: String(START + 90 * DAY), order, limit: "100" },
    ];
    expect(asked()).toEqual(order === "desc" ? parts.reverse() : parts);
  });

  it("throws an error of a later page after the plays before it", async () => {
    const { streams } = clientWith([pageOf(PLAYS, "one"), errorOf(903, "this api_token is disabled.")]);
    const found: StreamPlay[] = [];
    const reading = (async () => {
      for await (const play of streams.plays()) found.push(play);
    })();
    await expect(reading).rejects.toThrow(/disabled/);
    expect(found).toHaveLength(3);
  });

  it("uses the current token for each page", async () => {
    const { audd, streams, tokens } = clientWith([pageOf(PLAYS.slice(0, 1), "one"), pageOf([])]);
    const plays = streams.plays();
    await plays.next();
    audd.setApiToken("t-new");
    await plays.next();
    expect(tokens()).toEqual(["t", "t-new"]);
  });
});

describe("streams.report", () => {
  it("returns typed rows", async () => {
    const { streams, asked, urls } = clientWith([success({ rows: ROWS })]);
    const rows = await streams.report({
      ...RANGE,
      radioId: 7,
      groupBy: ["stream", "song", "day"],
      timezone: "Europe/Berlin",
    });
    expect(urls).toEqual(["https://api.audd.io/getStreamReport/"]);
    expect(asked()).toEqual([
      { ...ASKED_RANGE, radio_id: "7", group_by: "stream,song,day", timezone: "Europe/Berlin" },
    ]);
    expect(rows).toEqual([
      {
        radioId: 7,
        date: "2026-12-20",
        artist: "Alan Walker, A$AP Rocky",
        title: "Live Fast (PUBGM)",
        album: "Live Fast (PUBGM)",
        label: "MER Recordings",
        isrc: "NOG841903010",
        upc: "886447859193",
        audioId: undefined,
        plays: 14,
        playLength: 1554,
        extras: {},
        rawResponse: ROWS[0],
      },
      expect.objectContaining({ audioId: 146, artist: "", isrc: "", plays: 2, playLength: 374 }),
    ]);
  });

  it("sends only what was given, and leaves the length of the range to the API", async () => {
    const { streams, asked } = clientWith([
      success({ rows: [] }),
      errorOf(612, `Getting the airplay report failed: ${TOO_LONG}`),
    ]);
    expect(await streams.report({ ...RANGE, groupBy: "song" })).toEqual([]);
    const long = { fromTime: START, toTime: START + 100 * DAY };
    await expect(streams.report(long)).rejects.toThrow(AudDInvalidRequestError);
    expect(asked()).toEqual([
      { ...ASKED_RANGE, group_by: "song" },
      { from_time: String(START), to_time: String(START + 100 * DAY) },
    ]);
  });
});

describe("streams.reportFile", () => {
  const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

  it("returns the bytes and the name of the file", async () => {
    const csv = new TextEncoder().encode('\uFEFFradio_id,artist\r\n7,"Björk"\r\n');
    const xlsx = Uint8Array.of(0x50, 0x4b, 0x03, 0x04, 0xff, 0x00);
    const { streams, asked, urls } = clientWith([
      fileOf(csv),
      fileOf(xlsx, 'attachment; filename="audd-airplay-20261220-20261220.xlsx"', XLSX),
    ]);
    const file = await streams.reportFile({ ...RANGE, timezone: "UTC", format: "csv" });
    expect(file).toEqual({ content: csv, filename: "audd-airplay-20261220-20261220.csv" });
    const excel = await streams.reportFile({ ...RANGE, radioId: [7], groupBy: "song", format: "xlsx" });
    expect(excel).toEqual({ content: xlsx, filename: "audd-airplay-20261220-20261220.xlsx" });
    expect(urls).toEqual(Array(2).fill("https://api.audd.io/getStreamReport/"));
    expect(asked()).toEqual([
      { ...ASKED_RANGE, timezone: "UTC", format: "csv" },
      { ...ASKED_RANGE, radio_id: "7", group_by: "song", format: "xlsx" },
    ]);
  });

  it.each([
    ["attachment; filename=report.csv", "report.csv"],
    ['attachment; filename="../../etc/name.csv"', "name.csv"],
    ['attachment; filename="C:\\reports/old\\name.csv"', "name.csv"],
    ['attachment; filename="reports/.."', "audd-airplay.csv"],
    ['attachment; filename=" . .. "', "audd-airplay.csv"],
    ['attachment; filename="reports/"', "audd-airplay.csv"],
    ['attachment; filename=""', "audd-airplay.csv"],
    ["attachment", "audd-airplay.csv"],
  ])("takes only a file name from %s", async (disposition, filename) => {
    const { streams } = clientWith([fileOf("x", disposition)]);
    expect((await streams.reportFile({ ...RANGE, format: "csv" })).filename).toBe(filename);
  });

  it("names an Excel file itself when the answer has no name", async () => {
    const answer = new Response("x", { headers: { "content-type": XLSX } });
    const file = await clientWith([answer]).streams.reportFile({ ...RANGE, format: "xlsx" });
    expect(file.filename).toBe("audd-airplay.xlsx");
  });

  it("is printed without its bytes", async () => {
    const { streams } = clientWith([fileOf(new Uint8Array(5000).fill(77))]);
    const file = await streams.reportFile({ ...RANGE, format: "csv" });
    expect(inspect(file)).toBe(
      '{ content: Uint8Array(5000), filename: "audd-airplay-20261220-20261220.csv" }',
    );
    expect({ ...file }.content).toHaveLength(5000); // a copy still has them
  });

  it("throws the errors of the API", async () => {
    const answer = errorOf(612, `Getting the airplay report failed: ${TOO_LONG}`);
    const { streams } = clientWith([answer]);
    const err = await streams
      .reportFile({ fromTime: 1, toTime: START, format: "xlsx" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AudDInvalidRequestError);
    expect((err as AudDInvalidRequestError).errorCode).toBe(612);
  });

  const web = "<html>Sign in to this network</html>";
  const unreadable: [string, () => Response, RegExp][] = [
    ["a web page", () => fileOf(web, "", "Text/HTML; charset=utf-8"), /csv file.*text\/html/i],
    ["JSON without an error", () => success({ rows: ROWS }), /csv file.*application\/json/],
    ["no content type", () => new Response(Uint8Array.of(120)), /csv file.*no content type/],
  ];
  it.each(unreadable)("%s isn't a report file", async (_name, answer, message) => {
    const { streams } = clientWith([answer()]);
    const err = await streams.reportFile({ ...RANGE, format: "csv" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AudDSerializationError);
    expect((err as Error).message).toMatch(message);
    expect((err as AudDSerializationError).rawText).toBe(await answer().text());
  });

  it("an HTTP status from 400 is an error, whatever the content type says", async () => {
    const failed = (status: number, body: string): Response =>
      new Response(body, { status, headers: { "content-type": "text/csv" } });
    const { streams } = clientWith([
      failed(404, "x"),
      failed(400, JSON.stringify({ status: "error", error: { error_code: 906, error_message: "wrong" } })),
      failed(403, "{}"),
    ]);
    const file = (): Promise<unknown> => streams.reportFile({ ...RANGE, format: "csv" });
    await expect(file()).rejects.toThrow(AudDSerializationError);
    const wrong = await file().catch((e: unknown) => e);
    expect(wrong).toBeInstanceOf(AudDInvalidRequestError);
    expect(wrong).toMatchObject({ errorCode: 906, httpStatus: 400 });
    await expect(file()).rejects.toThrow(AudDServerError);
  });
});

describe("how the requests are made", () => {
  const calls: [string, number, () => Response, (streams: Streams) => Promise<unknown>][] = [
    ["plays", 90_000, () => pageOf(PLAYS), (s) => all(s.plays())],
    ["playsPage", 90_000, () => pageOf(PLAYS), (s) => s.playsPage()],
    ["report", 150_000, () => success({ rows: ROWS }), (s) => s.report(RANGE)],
    ["reportFile", 150_000, () => fileOf("x"), (s) => s.reportFile({ ...RANGE, format: "csv" })],
  ];

  it.each(calls)("%s is repeated like every other read", async (_name, _limit, answer, call) => {
    const broken = new Response(
      new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) }),
      { headers: { "content-type": "text/csv" } },
    );
    const { streams, asked } = clientWith(
      [busy(502), busy(429), new TypeError("fetch failed"), broken, answer()],
      { maxRetries: 5 },
    );
    await call(streams);
    expect(asked()).toHaveLength(5);
    expect(new Set(asked().map((fields) => JSON.stringify(fields))).size).toBe(1);
  });

  it.each(calls)("%s waits for its answer for %d ms, in each attempt", async (_name, limit, _answer, call) => {
    vi.useFakeTimers();
    const waited: number[] = [];
    // Headers at once, and then nothing: the limit is for the whole answer.
    const fetchImpl = async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const begin = Date.now();
      return new Response(
        new ReadableStream({
          start: (c) =>
            init?.signal?.addEventListener("abort", () => {
              waited.push(Date.now() - begin);
              c.error(Object.assign(new Error("aborted"), { name: "AbortError" }));
            }),
        }),
        { headers: { "content-type": "text/csv" } },
      );
    };
    const audd = new AudD({ apiToken: "t", maxRetries: 2, backoffFactorMs: 0, fetch: fetchImpl });
    const outcome = call(audd.streams).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(2 * limit + 10);
    expect(waited).toEqual([limit, limit]);
    expect(await outcome).toBeInstanceOf(AudDConnectionError);
  });

  it("onEvent sees them like the other stream calls", async () => {
    const events: AudDEvent[] = [];
    const answers = calls.map(([, , answer]) => answer());
    for (const answer of answers) answer.headers.set("x-request-id", "rid-7");
    const { streams } = clientWith(answers, { onEvent: (e) => events.push(e) });
    for (const [, , , call] of calls) await call(streams);
    const pair = (method: string): unknown[] => [
      ["request", method, null, null],
      ["response", method, 200, "rid-7"],
    ];
    expect(events.map((e) => [e.kind, e.method, e.httpStatus, e.requestId])).toEqual(
      ["getStreamPlays", "getStreamPlays", "getStreamReport", "getStreamReport"].flatMap(pair),
    );
  });
});
