import test from "node:test";
import assert from "node:assert/strict";
import { CARD_IMAGE, bouncePage, notFoundPage, homePage } from "../src/lib.mjs";

test("home and missing links keep their marks and instructions without fetching assets", () => {
  const home = homePage();
  assert.match(home, /Share workflow.*<strong>Share<\/strong> in an app/);
  assert.match(home, /choose <strong>nanolink<\/strong>/);
  assert.match(home, /href="https:\/\/branding\.nanoodle\.com\/"/);
  assert.match(notFoundPage(), /ask the sender for a new copy/);
  for (const html of [home, notFoundPage()]) {
    assert.match(html, /alt="nanoodle"/);
    assert.doesNotMatch(html, /<script|<iframe|<img[^>]*src="(?!data:image\/)/i);
    const images = [...html.matchAll(/<img [^>]*src="data:image\/(png|svg\+xml);base64,([^"]+)"/g)];
    assert.equal(images.length, html === home ? 3 : 2);
    for (const [,kind,data] of images) {
      const bytes = Buffer.from(data, "base64");
      if (kind === "png") {
        assert.equal(bytes.readUInt32BE(16), 32);
        assert.equal(bytes.readUInt32BE(20), 32);
      } else {
        assert.match(bytes.toString(), /^<svg /);
        assert.doesNotMatch(bytes.toString(), /<script|href="https?:|<foreignObject/i);
      }
    }
  }
});

test("social preview and alternative text agree across Open Graph and Twitter", () => {
  const url = "https://nanoodle.com/play#a=abc";
  const custom = "https://link.nanoodle.com/12345678/og.png";
  for (const [card, image, alt] of [
    [{}, CARD_IMAGE, "Nanoodle editor."],
    [{ image: custom, title: 'A "quote" & <sky>' }, custom, "Shared preview for A &quot;quote&quot; &amp; &lt;sky&gt;"],
  ]) {
    const html = bouncePage(url, card);
    assert.ok(html.includes(`property="og:image" content="${image}"`));
    assert.ok(html.includes(`name="twitter:image" content="${image}"`));
    const description = html.match(/property="og:image:alt" content="([^"]+)"/)?.[1];
    assert.ok(description?.startsWith(alt));
    assert.ok(html.includes(`name="twitter:image:alt" content="${description}"`));
    assert.doesNotMatch(html, /font-face|image\/svg\+xml/);
  }
});
