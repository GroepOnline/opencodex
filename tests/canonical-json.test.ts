import { describe, expect, test } from "bun:test";
import { canonicalJson, canonicalJsonString } from "../src/lib/canonical-json";

describe("canonical-json", () => {
  test("sorts object keys recursively across nested objects", () => {
    const a = {
      z: 1,
      a: { d: 4, b: 2, c: { y: true, x: false } },
      m: "hello",
    };
    const b = {
      m: "hello",
      a: { c: { x: false, y: true }, b: 2, d: 4 },
      z: 1,
    };

    const expected =
      '{"a":{"b":2,"c":{"x":false,"y":true},"d":4},"m":"hello","z":1}';
    expect(canonicalJson(a)).toBe(expected);
    expect(canonicalJson(b)).toBe(expected);
    expect(canonicalJsonString(a)).toBe(expected);
  });

  test("sorts mixed-case keys by UTF-16 code unit ('B' before 'a')", () => {
    expect(canonicalJson({ a: 1, B: 2 })).toBe('{"B":2,"a":1}');
    expect(canonicalJsonString({ a: 1, B: 2 })).toBe('{"B":2,"a":1}');
  });

  test("preserves array element order while sorting nested object keys", () => {
    const input = [{ b: 2, a: 1 }, { d: 4, c: 3 }, "third", 1];
    expect(canonicalJson(input)).toBe(
      '[{"a":1,"b":2},{"c":3,"d":4},"third",1]',
    );
    expect(canonicalJson([2, 1])).toBe("[2,1]");
    expect(canonicalJson([2, 1])).not.toBe(canonicalJson([1, 2]));
  });

  test("omits object properties whose serialized value is undefined", () => {
    const input = {
      b: 1,
      a: undefined,
      fn: () => "ignored",
      sym: Symbol("ignored"),
      nested: { keep: "yes", drop: undefined },
    };
    expect(canonicalJson(input)).toBe('{"b":1,"nested":{"keep":"yes"}}');
    expect(canonicalJsonString(input)).toBe('{"b":1,"nested":{"keep":"yes"}}');
  });

  test("maps unsupported array items and non-finite numbers to null", () => {
    expect(canonicalJson([1, undefined, Number.NaN])).toBe("[1,null,null]");
    expect(canonicalJsonString([1, undefined, Number.NaN])).toBe(
      "[1,null,null]",
    );
    expect(
      canonicalJson([
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        () => undefined,
        Symbol("x"),
      ]),
    ).toBe("[null,null,null,null]");
    expect(
      canonicalJson({
        nan: Number.NaN,
        inf: Number.POSITIVE_INFINITY,
        negInf: Number.NEGATIVE_INFINITY,
      }),
    ).toBe('{"inf":null,"nan":null,"negInf":null}');
  });

  test("returns undefined from canonicalJson and 'null' from canonicalJsonString for top-level unsupported values", () => {
    expect(canonicalJson(undefined)).toBeUndefined();
    expect(canonicalJson(() => undefined)).toBeUndefined();
    expect(canonicalJson(Symbol("top"))).toBeUndefined();

    expect(canonicalJsonString(undefined)).toBe("null");
    expect(canonicalJsonString(() => undefined)).toBe("null");
    expect(canonicalJsonString(Symbol("top"))).toBe("null");
  });

  test("handles primitives and null identically to JSON.stringify", () => {
    expect(canonicalJson(null)).toBe("null");
    expect(canonicalJson(true)).toBe("true");
    expect(canonicalJson(false)).toBe("false");
    expect(canonicalJson(0)).toBe("0");
    expect(canonicalJson(-0)).toBe("0");
    expect(canonicalJson(42.5)).toBe("42.5");
    expect(canonicalJson('a"b\\c\n')).toBe('"a\\"b\\\\c\\n"');
  });

  test("preserves __proto__ as ordinary own property without mutating prototypes", () => {
    const first: unknown = JSON.parse('{"z":1,"__proto__":{"const":"a"}}');
    const second: unknown = JSON.parse('{"__proto__":{"const":"b"},"z":1}');

    expect(canonicalJson(first)).toBe('{"__proto__":{"const":"a"},"z":1}');
    expect(canonicalJson(second)).toBe('{"__proto__":{"const":"b"},"z":1}');
    expect(canonicalJson(first)).not.toBe(canonicalJson(second));
    expect(({} as Record<string, unknown>).const).toBeUndefined();
  });

  test("allows shared non-circular references in DAG structures", () => {
    const shared = { b: 2, a: 1 };
    expect(canonicalJson({ first: shared, second: shared })).toBe(
      '{"first":{"a":1,"b":2},"second":{"a":1,"b":2}}',
    );
    expect(canonicalJson([shared, shared])).toBe(
      '[{"a":1,"b":2},{"a":1,"b":2}]',
    );
  });

  test("propagates circular reference errors without swallowing them", () => {
    const circularObj: Record<string, unknown> = { a: 1 };
    circularObj.self = circularObj;
    expect(() => canonicalJson(circularObj)).toThrow(TypeError);
    expect(() => canonicalJsonString(circularObj)).toThrow(TypeError);

    const circularArr: unknown[] = [1];
    circularArr.push(circularArr);
    expect(() => canonicalJson(circularArr)).toThrow(TypeError);
    expect(() => canonicalJsonString(circularArr)).toThrow(TypeError);
  });

  test("honors object toJSON methods like JSON.stringify", () => {
    const at = new Date("2026-01-02T03:04:05.006Z");
    expect(canonicalJson({ at, z: 1 })).toBe(
      '{"at":"2026-01-02T03:04:05.006Z","z":1}',
    );

    const custom = {
      toJSON() {
        return { z: 2, a: 1 };
      },
    };
    expect(canonicalJson({ custom })).toBe('{"custom":{"a":1,"z":2}}');

    const keyed = {
      toJSON(key: string) {
        return { key };
      },
    };
    expect(canonicalJson({ keyed })).toBe('{"keyed":{"key":"keyed"}}');
    expect(canonicalJson([keyed])).toBe('[{"key":"0"}]');
    expect(canonicalJson(keyed)).toBe('{"key":""}');
  });

  test("serializes boxed primitives like JSON.stringify", () => {
    const input = {
      bool: new Boolean(false),
      num: new Number(5),
      str: new String("boxed"),
    };
    expect(canonicalJson(input)).toBe(JSON.stringify(input));
    expect(canonicalJson([new Number(5), new String("boxed")])).toBe(
      JSON.stringify([new Number(5), new String("boxed")]),
    );
  });

  test("keeps circular toJSON graphs fail-closed", () => {
    const circular: Record<string, unknown> = {};
    circular.toJSON = () => circular;
    expect(() => canonicalJson(circular)).toThrow(TypeError);
  });
});
