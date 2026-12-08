/** Increment 16: pure customer ID builder (synthetic names only). */
import { describe, expect, it } from "vitest";
import { GENERATED_CUSTOMER_REF_PATTERN, buildCustomerRef, customerRefNamePart, foldCustomerRefPart } from "./customerRef.js";

describe("customer ID builder", () => {
  it("builds the owner's example and the synthetic fixture", () => {
    expect(buildCustomerRef({ firstName: "John", lastName: "Smithsonville" }, "F8DU0JR2")).toBe("RPCUS-JOHSMIT-F8DU0JR2");
    expect(buildCustomerRef({ firstName: "Zeus", lastName: "Greene" }, "A1B2C3D4")).toBe("RPCUS-ZEUGREE-A1B2C3D4");
    expect("RPCUS-JOHSMIT-F8DU0JR2").toMatch(GENERATED_CUSTOMER_REF_PATTERN);
    expect("RPCUS-JOHSMIT-F8DU0JR2").toHaveLength(22);
  });
  it("folds accents, punctuation, width and non-Latin letters; pads with X", () => {
    expect(customerRefNamePart({ firstName: "José", lastName: "Núñez" })).toBe("JOSNUNE");
    expect(customerRefNamePart({ firstName: "Li", lastName: "Wu" })).toBe("LIXWUXX");
    expect(customerRefNamePart({ firstName: "Ann", lastName: "O'Neil-Smith" })).toBe("ANNONEI");
    expect(customerRefNamePart({ firstName: "Zeus", lastName: "" })).toBe("ZEUXXXX");
    expect(customerRefNamePart({ firstName: "李", lastName: "王" })).toBe("XXXXXXX");
    expect(customerRefNamePart({})).toBe("XXXXXXX");
    expect(foldCustomerRefPart("ｚｅｕｓ 2")).toBe("ZEUS2");
  });
  it("refuses a malformed random part", () => {
    for (const bad of ["", "ABC", "abcdefgh", "ABCDEFG-", "ABCDEFGHI"]) expect(() => buildCustomerRef({ firstName: "Zeus", lastName: "Greene" }, bad)).toThrow();
    expect(GENERATED_CUSTOMER_REF_PATTERN.test("RPCUS-A1B2CJJG5")).toBe(false); // legacy IDs are not the generated shape
  });
});
