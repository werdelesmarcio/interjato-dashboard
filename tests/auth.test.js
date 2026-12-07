import test from "node:test";
import assert from "node:assert/strict";
import { validatePasswordStrength } from "../server/auth.js";

test("validatePasswordStrength rejeita senhas fracas e aceita senhas fortes", () => {
  assert.ok(validatePasswordStrength("123"));
  assert.ok(validatePasswordStrength("abcdefgh"));
  assert.ok(validatePasswordStrength("Abcdefgh"));
  assert.ok(validatePasswordStrength("Abcdefg1"));
  assert.equal(validatePasswordStrength("Abcdefg1!"), null);
});
