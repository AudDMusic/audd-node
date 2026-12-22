import { describe, expect, it } from "vitest";
import {
  addReturnToUrl,
  deriveLongpollCategory,
  DuplicateReturnParameterError,
  parseCallback,
} from "../src/helpers.js";
import { AudDSerializationError } from "../src/errors.js";

describe("deriveLongpollCategory", () => {
  it("matches the byte-for-byte vector verified against audd-python", () => {
    // Same vector as audd-python's test_callbacks.py.
    const cat = deriveLongpollCategory("0123456789abcdef0123456789abcdef", 1);
    expect(cat).toBe("e31a31e76");
  });

  it("returns 9 hex chars", () => {
    const cat = deriveLongpollCategory("any-token", 42);
    expect(cat).toMatch(/^[0-9a-f]{9}$/);
  });

  it("differs by radio_id", () => {
    const a = deriveLongpollCategory("token", 1);
    const b = deriveLongpollCategory("token", 2);
    expect(a).not.toBe(b);
  });
});

describe("addReturnToUrl", () => {
  it("returns URL unchanged when metadata is undefined", () => {
    expect(addReturnToUrl("https://x/cb", undefined)).toBe("https://x/cb");
  });

  it("appends ?return=<value> for a new URL", () => {
    expect(addReturnToUrl("https://x/cb", "apple_music")).toBe(
      "https://x/cb?return=apple_music",
    );
  });

  it("joins array values with commas", () => {
    expect(addReturnToUrl("https://x/cb", ["apple_music", "spotify"])).toBe(
      "https://x/cb?return=apple_music%2Cspotify",
    );
  });

  it("merges with existing query string using &", () => {
    expect(addReturnToUrl("https://x/cb?utm=1", "spotify")).toBe(
      "https://x/cb?utm=1&return=spotify",
    );
  });

  it("raises DuplicateReturnParameterError when URL already has ?return=", () => {
    expect(() => addReturnToUrl("https://x/cb?return=spotify", "apple_music")).toThrow(
      DuplicateReturnParameterError,
    );
  });
});

describe("parseCallback re-export", () => {
  it("parses a result-shaped payload into { match, notification: null }", () => {
    const p = parseCallback({
      status: "success",
      result: {
        radio_id: 7,
        timestamp: "2020-04-13 10:31:43",
        play_length: 100,
        results: [{ artist: "x", title: "y", score: 50 }],
      },
    });
    expect(p.match).not.toBeNull();
    expect(p.notification).toBeNull();
    expect(p.match?.radioId).toBe(7);
    expect(p.match?.song.artist).toBe("x");
    expect(p.match?.alternatives).toEqual([]);
  });

  it("parses a notification-shaped payload into { match: null, notification }", () => {
    const p = parseCallback({
      status: "-",
      notification: {
        radio_id: 3,
        stream_running: false,
        notification_code: 650,
        notification_message: "can't connect",
      },
      time: 1587939136,
    });
    expect(p.match).toBeNull();
    expect(p.notification).not.toBeNull();
    expect(p.notification?.notificationCode).toBe(650);
    expect(p.notification?.time).toBe(1587939136);
  });

  it("accepts a string body", () => {
    const p = parseCallback(
      JSON.stringify({
        result: {
          radio_id: 7,
          timestamp: "x",
          results: [{ artist: "a", title: "t", score: 90 }],
        },
      }),
    );
    expect(p.match?.song.title).toBe("t");
  });

  it("throws on invalid JSON string", () => {
    expect(() => parseCallback("not json")).toThrowError(/not valid JSON/);
  });

  it("fields of the wrong kind are not an error", () => {
    const odd = parseCallback(
      '{"result":{"radio_id":[7],"timestamp":{"a":1},"play_length":[1],"results":[1,null,"x",{"title":7,"score":"85"}]}}',
    );
    expect(odd.match?.song?.title).toBe("7");
    expect(odd.match?.song?.score).toBe(85);
    expect(odd.match?.alternatives).toEqual([]);
    for (const results of ['"x"', "null", "{}", "[]"]) {
      expect(parseCallback(`{"result":{"results":${results}}}`).match?.song ?? null).toBeNull();
    }
    const note = parseCallback(
      '{"notification":{"radio_id":[3],"notification_code":{"a":1},"notification_message":"can\'t connect"},"time":{"a":1}}',
    ).notification;
    expect(note?.notificationMessage).toBe("can't connect");
    expect(note?.time).toBeUndefined();
  });

  it("the time of a notification is converted like its other numbers", () => {
    const time = (value: string) =>
      parseCallback(`{"notification":{"radio_id":3},"time":${value}}`).notification?.time;
    expect(time("1766358000")).toBe(1766358000);
    expect(time('"1766358000"')).toBe(1766358000);
    expect(time("7.9")).toBe(7);
    for (const value of ["1e999", "-1e999", '"soon"', "null"]) {
      expect(time(value), value).toBeUndefined();
    }
  });

  it("a match next to an empty notification field is a match", () => {
    const p = parseCallback('{"notification":null,"result":{"results":[{"title":"T"}]}}');
    expect(p.match?.song?.title).toBe("T");
    expect(p.notification).toBeNull();
  });

  it("bodies that are not callbacks throw AudDSerializationError", () => {
    const bodies = ["", "hello", "null", "7", "[]", "{}", '{"notification":null}', '{"notification":[]}', '{"notification":"x"}'];
    for (const body of bodies) {
      expect(() => parseCallback(body), body).toThrow(AudDSerializationError);
    }
  });

  it("throws when neither result nor notification present", () => {
    expect(() => parseCallback({ foo: "bar" })).toThrowError(/neither result nor notification/);
  });

  it("alternatives carry trailing results entries (variant catalog releases)", () => {
    const p = parseCallback({
      result: {
        radio_id: 5,
        timestamp: "x",
        results: [
          { artist: "Top", title: "T", score: 100 },
          { artist: "Variant feat. Other", title: "T (live)", score: 80 },
        ],
      },
    });
    expect(p.match?.song.artist).toBe("Top");
    expect(p.match?.alternatives).toHaveLength(1);
    expect(p.match?.alternatives[0]?.artist).toBe("Variant feat. Other");
    expect(p.match?.alternatives[0]?.title).toBe("T (live)");
  });
});
