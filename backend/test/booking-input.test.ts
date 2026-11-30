import assert from "node:assert/strict";
import test from "node:test";
import { MAX_QUANTITY, validateBookingInput } from "../src/modules/bookings/service.ts";

// Lecture 27 (unit boundary): the validator the real route POST /events/:id/bookings uses. Pure, no I/O.
// (test/validation.test.ts covers a different, older function with the same name in src/validation.ts.)

test("booking input: no body or no quantity means one seat", () => {
  assert.deepEqual(validateBookingInput(undefined), { ok: true, value: { quantity: 1 } });
  assert.deepEqual(validateBookingInput({}), { ok: true, value: { quantity: 1 } });
  assert.deepEqual(validateBookingInput({ userId: 7 }), { ok: true, value: { quantity: 1 } }); // unknown keys ignored
});

test("booking input: the inclusive bounds 1 and MAX_QUANTITY are accepted", () => {
  for (const q of [1, 2, MAX_QUANTITY - 1, MAX_QUANTITY]) {
    assert.deepEqual(validateBookingInput({ quantity: q }), { ok: true, value: { quantity: q } }, String(q));
  }
});

test("booking input: zero, negative, over the maximum, fractional, non-finite and non-number are RANGE errors", () => {
  for (const q of [0, -1, MAX_QUANTITY + 1, 1.5, 0.5, NaN, Infinity, -Infinity, "2", null, true, [], {}, 1e9]) {
    const r = validateBookingInput({ quantity: q });
    assert.equal(r.ok, false, String(q));
    if (!r.ok) assert.deepEqual(r.errors.map((e) => `${e.path}:${e.code}`), ["quantity:RANGE"], String(q));
  }
});

test("booking input: a non-object body is rejected", () => {
  for (const b of [null, [1], "x", 3, true]) {
    const r = validateBookingInput(b);
    assert.equal(r.ok, false, JSON.stringify(b));
    if (!r.ok) assert.deepEqual(r.errors.map((e) => e.code), ["BODY_NOT_OBJECT"]);
  }
});
