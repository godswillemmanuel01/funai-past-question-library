"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createServer } = require("./server");

test("admin API protects writes and supports persistent PDF library management", async t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "funai-library-"));
  const dataDir = path.join(temporary, "data");
  const uploadDir = path.join(temporary, "uploads");
  const server = createServer({ adminPassword: "test-admin-password-123", dataDir, uploadDir });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await fs.promises.rm(temporary, { recursive: true, force: true });
  });
  const baseUrl = "http://127.0.0.1:" + server.address().port;

  const unauthorized = await fetch(baseUrl + "/api/admin/questions", { method: "POST" });
  assert.equal(unauthorized.status, 401);

  const badLogin = await fetch(baseUrl + "/api/admin/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "wrong-password" })
  });
  assert.equal(badLogin.status, 401);

  const login = await fetch(baseUrl + "/api/admin/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "test-admin-password-123" })
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  assert.match(login.headers.get("set-cookie"), /HttpOnly/);

  const form = new FormData();
  form.set("department", "CSC");
  form.set("examType", "main");
  form.set("year", String(new Date().getFullYear()));
  form.set("courseCode", "CSC301");
  form.set("courseTitle", "Data Structures");
  form.set("file", new Blob(["%PDF-1.4\nsample"], { type: "application/pdf" }), "question.pdf");
  const createdResponse = await fetch(baseUrl + "/api/admin/questions", {
    method: "POST",
    headers: { Cookie: cookie },
    body: form
  });
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json();
  assert.equal(created.courseCode, "CSC301");
  assert.equal(created.fileSize, Buffer.byteLength("%PDF-1.4\nsample"));
  assert.equal((await fetch(baseUrl + created.fileUrl)).status, 200);

  const patch = new FormData();
  patch.set("department", "CSC");
  patch.set("examType", "mid");
  patch.set("year", String(new Date().getFullYear()));
  patch.set("courseCode", "CSC301");
  patch.set("courseTitle", "Updated title");
  const updateResponse = await fetch(baseUrl + "/api/admin/questions/" + created.id, {
    method: "PATCH",
    headers: { Cookie: cookie },
    body: patch
  });
  assert.equal(updateResponse.status, 200);
  assert.equal((await updateResponse.json()).fileUrl, created.fileUrl);

  const publicLibrary = await fetch(baseUrl + "/api/library").then(response => response.json());
  assert.equal(publicLibrary.questions.length, 1);
  assert.equal(publicLibrary.questions[0].courseTitle, "Updated title");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, "library.json"), "utf8")).questions.length, 1);

  const deleteResponse = await fetch(baseUrl + "/api/admin/questions/" + created.id, {
    method: "DELETE",
    headers: { Cookie: cookie }
  });
  assert.equal(deleteResponse.status, 200);
  assert.equal((await fetch(baseUrl + created.fileUrl)).status, 404);
  assert.equal((await fetch(baseUrl + "/api/library").then(response => response.json())).questions.length, 0);
});

test("backend refuses a weak or missing admin password", () => {
  assert.throws(() => createServer({ adminPassword: "short" }), /at least 12 characters/);
});
