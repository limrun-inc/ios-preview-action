import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPreviewUrl } from "../src/preview-url.ts";

test("keeps existing preview links unchanged when inputs are omitted", () => {
  assert.equal(
    buildPreviewUrl("https://console.limrun.com", "preview/org/app/pr-42-ios", "iphone"),
    "https://console.limrun.com/preview?asset=preview%2Forg%2Fapp%2Fpr-42-ios&platform=ios&model=iphone"
  );
});

test("encodes multiple env entries and a deep link without losing values", () => {
  const entries = [
    "API_URL=https://api.example.com?foo=1&bar=2",
    "FEATURE_FLAG=1",
    "EMPTY=",
    "TEXT= space + percent% # Unicode café = ",
    "FEATURE_FLAG=2",
  ];
  const openUrl = "myapp://checkout?item=123&source=preview+test#details";
  const url = new URL(buildPreviewUrl("https://console.limrun.com/", "app", "ipad", {
    env: `\r\n${entries.join("\r\n")}\r\n   \r\n`,
    openUrl,
  }));
  assert.deepEqual(url.searchParams.getAll("env"), entries);
  assert.equal(url.searchParams.get("openUrl"), openUrl);
  assert.equal(url.searchParams.get("model"), "ipad");
  assert.equal(url.hash, "");
  assert.deepEqual([...url.searchParams.keys()], [
    "asset", "platform", "model", "env", "env", "env", "env", "env", "openUrl",
  ]);
});

test("supports open-url without env", () => {
  const url = new URL(buildPreviewUrl("https://console.limrun.com", "app", "iphone", {
    env: "\n \n",
    openUrl: "https://example.com/?next=a%2Fb",
  }));
  assert.deepEqual(url.searchParams.getAll("env"), []);
  assert.equal(url.searchParams.get("openUrl"), "https://example.com/?next=a%2Fb");
});

test("supports env without open-url", () => {
  const url = new URL(buildPreviewUrl("https://console.limrun.com", "app", "iphone", {
    env: "FEATURE_FLAG=1\nEMPTY=\n",
  }));
  assert.deepEqual(url.searchParams.getAll("env"), ["FEATURE_FLAG=1", "EMPTY="]);
  assert.equal(url.searchParams.has("openUrl"), false);
});

test("names a private tunnel after the other launch options", () => {
  const url = new URL(buildPreviewUrl("https://console.limrun.com", "app", "iphone", {
    openUrl: "myapp://home",
    tunnel: "staging",
  }));
  assert.equal(url.searchParams.get("tunnel"), "staging");
  assert.deepEqual([...url.searchParams.keys()], ["asset", "platform", "model", "openUrl", "tunnel"]);
});

test("links an iPhone Duo preview", () => {
  assert.equal(
    buildPreviewUrl("https://console.limrun.com", "app", "iphone-duo"),
    "https://console.limrun.com/preview?asset=app&platform=ios&model=iphone-duo"
  );
});

test("names the simulator snapshot key last, after the tunnel", () => {
  const url = new URL(buildPreviewUrl("https://console.limrun.com", "app", "iphone", {
    tunnel: "staging",
    simulatorSnapshot: "myapp",
  }));
  assert.equal(url.searchParams.get("snapshot-key"), "myapp");
  assert.deepEqual([...url.searchParams.keys()], ["asset", "platform", "model", "tunnel", "snapshot-key"]);
});

test("omits the simulator snapshot key when it is empty", () => {
  const url = new URL(buildPreviewUrl("https://console.limrun.com", "app", "iphone", { simulatorSnapshot: "" }));
  assert.equal(url.searchParams.has("snapshot-key"), false);
});

test("a {user} placeholder survives the link so the console can expand it", () => {
  const link = buildPreviewUrl("https://console.limrun.com", "app", "iphone", { simulatorSnapshot: "myapp-{user}" });
  assert.ok(link.includes("snapshot-key=myapp-%7Buser%7D"), link);
  assert.equal(new URL(link).searchParams.get("snapshot-key"), "myapp-{user}");
});

test("a Mac preview names the platform and no model", () => {
  const url = new URL(buildPreviewUrl("https://console.limrun.com", "preview/org/app/pr-42-macos", "macos", { env: "A=1" }));
  assert.deepEqual([...url.searchParams.entries()], [
    ["asset", "preview/org/app/pr-42-macos"], ["platform", "macos"], ["env", "A=1"],
  ]);
});
