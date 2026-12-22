import test from "node:test";
import assert from "node:assert/strict";
import {
    COOKIE_NAME,
    clearAuthCookieHeader,
    createRateLimiter,
    isAdminRoute,
    passMatches,
    resolvePasscodeRole,
    resolveRequestRole,
    signRoleToken,
    verifyCsrfOrigin,
    verifyRoleToken,
} from "../dist/auth.js";

const SECRET = "test-hmac-secret-12345";
const PASS_CFG = { memberPass: "member-pw", adminPass: "admin-pw" };

test("passMatches and resolvePasscodeRole enforce dual roles cleanly", () => {
    assert.equal(passMatches("x", ""), false);
    assert.equal(passMatches("member-pw", "member-pw"), true);
    assert.equal(resolvePasscodeRole("admin-pw", PASS_CFG), "admin");
    assert.equal(resolvePasscodeRole("member-pw", PASS_CFG), "member");
    assert.equal(resolvePasscodeRole("wrong", PASS_CFG), null);
    assert.equal(resolvePasscodeRole("member-pw", { memberPass: "member-pw", adminPass: "" }), "admin");
});

test("signRoleToken & verifyRoleToken reject tampered roles and signatures", () => {
    const memberTok = signRoleToken(SECRET, "member", PASS_CFG);
    assert.equal(verifyRoleToken(memberTok, SECRET, PASS_CFG), "member");

    const forgedAdmin = memberTok.replace("v1.member.", "v1.admin.");
    assert.equal(verifyRoleToken(forgedAdmin, SECRET, PASS_CFG), null);
    assert.equal(verifyRoleToken("v1.admin.deadbeef", SECRET, PASS_CFG), null);
});

test("resolveRequestRole respects requireAuth and x-public-proxy", () => {
    const adminTok = signRoleToken(SECRET, "admin", PASS_CFG);
    const memberTok = signRoleToken(SECRET, "member", PASS_CFG);

    assert.equal(resolveRequestRole({ headers: { "x-public-proxy": "1" } }, SECRET, PASS_CFG), null);
    assert.equal(resolveRequestRole({ headers: {} }, SECRET, { ...PASS_CFG, requireAuth: true }), null);
    assert.equal(resolveRequestRole({ headers: {} }, SECRET, { ...PASS_CFG, requireAuth: false }), "member");
    assert.equal(resolveRequestRole({ headers: {} }, SECRET, { memberPass: "m", adminPass: "", requireAuth: false }), "admin");
    assert.equal(
        resolveRequestRole({ headers: { "x-public-proxy": "1", cookie: `${COOKIE_NAME}=${encodeURIComponent(adminTok)}` } }, SECRET, PASS_CFG),
        "admin",
    );
    assert.equal(
        resolveRequestRole({ headers: { "x-public-proxy": "1", cookie: `${COOKIE_NAME}=${encodeURIComponent(memberTok)}` } }, SECRET, PASS_CFG),
        "member",
    );
    assert.equal(isAdminRoute("POST", "/api/channel/move"), true);
    assert.equal(isAdminRoute("POST", "/api/dsp"), true);
    assert.equal(isAdminRoute("GET", "/api/webquery/health"), true);
    assert.equal(isAdminRoute("GET", "/api/admin/overview"), true);
    assert.equal(isAdminRoute("POST", "/api/admin/settings"), true);
    assert.equal(isAdminRoute("POST", "/api/admin/maintenance"), true);
    assert.equal(isAdminRoute("GET", "/api/admin/logs"), true);
    assert.equal(isAdminRoute("GET", "/api/play"), false);
    assert.equal(isAdminRoute("POST", "/api/play"), false);
});

test("createRateLimiter enforces sliding window and clears cleanly", () => {
    const rl = createRateLimiter();
    assert.equal(rl.check("login", "1.2.3.4", 2, 1000, 100).ok, true);
    assert.equal(rl.check("login", "1.2.3.4", 2, 1000, 200).ok, true);
    assert.equal(rl.check("login", "1.2.3.4", 2, 1000, 300).ok, false);
    assert.equal(rl.check("login", "1.2.3.4", 2, 1000, 1200).ok, true);
    rl.clear("login", "1.2.3.4");
    assert.equal(rl.peekLimited("login", "1.2.3.4", 1, 1000, 1200).limited, false);
});

test("verifyCsrfOrigin and clearAuthCookieHeader harden state-changing routes", () => {
    assert.equal(verifyCsrfOrigin({ headers: { host: "music.local:3311" } }), true);
    assert.equal(verifyCsrfOrigin({ headers: { host: "music.local:3311", origin: "http://music.local:3311" } }), true);
    assert.equal(verifyCsrfOrigin({ headers: { host: "127.0.0.1:3311", "x-forwarded-host": "music.example.com", origin: "https://music.example.com" } }), true);
    assert.equal(verifyCsrfOrigin({ headers: { host: "music.local:3311", origin: "https://evil.example.com" } }), false);
    assert.match(clearAuthCookieHeader({ headers: { "x-forwarded-proto": "https" } }), /Max-Age=0.*Secure/);
});
