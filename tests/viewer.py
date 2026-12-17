"""Run after npm run offline. Requires Playwright and Chromium."""
import json
import os
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from xml.etree import ElementTree

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "dist"


class Static(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass


def verify_assets():
    models = json.loads((DIST / "models/catalog.json").read_text())["models"]
    assert len(models) == len(set(m["id"] for m in models))
    for m in models:
        for item in [m, *m["views"].values()]:
            if "glb" in item:
                assert (DIST / item["glb"]).read_bytes()[:4] == b"glTF"
                assert json.loads((DIST / item["edges"]).read_text())
            if "url" in item:
                svg = ElementTree.parse(DIST / item["url"])
                if "glb" in item:
                    assert svg.find(".//*[@class='hatch']") is not None
    print(f"Verified GLB, edges and SVG resources for {len(models)} models")


def check_features():
    # The fork slot and two rounded corners meet the adjoining walls tangentially.
    folder = DIST / "models/section-1"
    joins = {(-46.75, 9), (-46.75, -9), (32.5, 32.5), (32.5, -32.5),
             (43.25, 21.75), (43.25, -21.75)}
    for name in ("model", "B-B", "C-C"):
        edges = json.loads((folder / f"{name}.json").read_text())
        vertical = {tuple(e[0][:2]) for e in edges if e[0][:2] == e[-1][:2] and e[0][2] != e[-1][2]}
        assert not joins.intersection(vertical)
        assert (19, 32.5) in vertical  # sharp corner of the relief in the foot
    iso = (folder / "iso.svg").read_text()
    # Check that the isometric drawing also excludes these vertical segments.
    for x, y in joins:
        u = .8064049958557056*x - .5913636636275174*y
        assert not any(segment.count(f"{u:.5f},") > 1 for segment in iso.split("M"))
    print("Tangent joins removed, sharp relief edges present")


def check_marks(page, count, webgl):
    marks = page.locator("#lines .cut-mark")
    assert marks.count() == 1 and marks.get_attribute("d").count("M") == count
    widths = page.evaluate("""() => ['.cut-mark', '.visible'].map(selector =>
        parseFloat(getComputedStyle(document.querySelector('#lines ' + selector)).strokeWidth))""")
    assert widths[0] > widths[1]
    if webgl:
        assert widths == [2, 1.5]
        assert marks.evaluate("e => getComputedStyle(e).vectorEffect") == "non-scaling-stroke"


# Record the actual mesh and model-view transform submitted to WebGL. This
# checks rotation order independently of the highlighted button or SVG.
TRACE_MESH = """
 const gl = WebGL2RenderingContext.prototype;
 const draw = gl.drawElements, loc = gl.getUniformLocation, mat = gl.uniformMatrix4fv;
 const mv = new WeakSet();
 const projection = new WeakSet();
 window.scales = new Set();
 window.draws = null;
 let orientation;
 gl.getUniformLocation = function(program, name) {
   const result = loc.call(this,program,name);
   if (name==='modelViewMatrix' && result) mv.add(result);
   if (name==='projectionMatrix' && result) projection.add(result);
   return result;
 };
 gl.uniformMatrix4fv = function(location, transpose, value) {
   if (mv.has(location)) orientation = Array.from(value.slice(0,12), v=>Math.round(v*100)/100);
   if (projection.has(location)) window.scales.add(value[5]);
   return mat.apply(this, arguments);
 };
 gl.drawElements = function(mode,count) {
   if (mode===this.TRIANGLES && window.draws && window.draws.length<500) window.draws.push([count,orientation]);
   return draw.apply(this, arguments);
 };
 """


def check_rotation_order(page):
    page.wait_for_selector("#lines .visible", state="attached")
    page.evaluate("window.draws = []")
    page.click('[data-view="B-B"]')
    page.wait_for_selector("#lines .hatch", state="attached")
    frames = page.evaluate("() => { const draws = window.draws; window.draws = null; return draws; }")
    first_cut = next(i for i, (count, _) in enumerate(frames) if count != frames[0][0])
    assert first_cut > 0
    assert frames[0][1] != frames[first_cut][1]
    assert frames[first_cut-1][1] == frames[first_cut][1]
    page.click('[data-view="iso"]')
    page.wait_for_selector("#lines .visible", state="attached")


def check_examples(page, url, webgl=True):
    errors = []
    page.set_default_timeout(8000)
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("response", lambda r: errors.append(r.url) if r.status >= 400 else None)
    if webgl:
        page.add_init_script(TRACE_MESH)
    page.goto(url)
    page.wait_for_selector("button:enabled")
    assert page.locator("canvas").count() == int(webgl)
    for model, keys in [("section-1", ["B-B", "C-C"]), ("section-2", ["front-half", "A-A"])]:
        if model == "section-2":
            page.goto(url.split("?")[0] + "#section-2")
            page.wait_for_selector('[data-view="A-A"]:enabled')
        page.wait_for_selector('button[data-view="iso"][aria-pressed="true"]')
        assert page.locator("select, nav small").count() == 0
        assert page.locator("nav").evaluate("e => getComputedStyle(e).flexDirection") == "column"
        assert page.locator("button").first.evaluate("e => getComputedStyle(e).borderRadius") == "2px"
        assert page.evaluate("""async () => {
            const faces = await document.fonts.load('italic 14px "GB Project SHX"', 'ABC-');
            return faces.length === 1 && faces[0].status === "loaded";
        }""")
        assert page.locator("nav .view-letter").evaluate_all(
            "els => els.length > 0 && els.every(e => getComputedStyle(e).fontFamily.includes('GB Project SHX'))")
        ordinary = ["iso", "top", "A"] if model == "section-1" else ["iso"]
        assert page.locator("nav button").evaluate_all("els => els.map(e => e.dataset.view)") == ordinary + keys
        if model == "section-1":
            assert page.locator("nav button").all_text_contents() == [
                "轴测图", "俯视图", "向视图A", "全剖视图B", "半剖视图C"]
            if webgl:
                check_rotation_order(page)
            for key in ["top", "A"]:
                page.click(f'button[data-view="{key}"]')
                page.wait_for_selector("#lines .hidden", state="attached")
                assert page.locator("#lines .axis, #lines .center").count() == 0
                assert page.locator("#lines .hatch").count() == 0
                assert page.locator("#view-heading").text_content() == ("A" if key == "A" else "")
                if key == "top":
                    check_marks(page, 4, webgl)
                    assert page.locator("#lines text").all_text_contents() == ["A", "B", "B", "C", "C"]
        for key in keys:
            view = page.locator(f'button[data-view="{key}"]')
            view.click()
            page.wait_for_selector("#lines .hatch", state="attached")
            assert view.get_attribute("aria-pressed") == "true"
            assert page.locator("#lines .axis, #lines .center").count() == 0
            if key == "front-half":
                check_marks(page, 2, webgl)
            texts = page.locator("#lines text")
            assert texts.all_text_contents() == (["A", "A"] if key == "front-half" else [])
            heading = page.locator("#view-heading")
            assert heading.text_content() == ("" if key == "front-half" else key)
            fixed = heading.bounding_box()
            assert texts.evaluate_all("els => els.every(e => getComputedStyle(e).fontFamily.includes('GB Project SHX'))")
            if not webgl:
                continue
            # An off-axis drag hides the drawing but leaves the cut model selected.
            page.mouse.move(205, 245)
            page.mouse.down()
            page.mouse.move(260, 297, steps=4)
            page.mouse.up()
            page.wait_for_selector("#lines svg", state="detached")
            assert heading.bounding_box() == fixed
            assert view.get_attribute("aria-pressed") == "true"
            view.click()
            page.wait_for_selector("#lines .hatch", state="attached")
            outline = page.locator("#lines .visible")
            width = outline.bounding_box()["width"]
            page.mouse.move(210, 280)
            page.mouse.wheel(0, -160)
            page.wait_for_function("""w => document.querySelector('#lines .visible')
                ?.getBoundingClientRect().width > w + 1""", arg=width)
            if key == "front-half":
                check_marks(page, 2, webgl)
            if key == "B-B":
                start = outline.bounding_box()["x"]
                page.mouse.down(button="right")
                page.mouse.move(245, 280, steps=3)
                page.mouse.up(button="right")
                page.wait_for_function("""x => document.querySelector('#lines .visible')
                    ?.getBoundingClientRect().x > x + 5""", arg=start)
            assert heading.bounding_box() == fixed
            page.mouse.wheel(0, 160)
            page.wait_for_selector("#lines .visible", state="attached")
        if model == "section-1":
            page.click('[data-view="A"]')
            page.wait_for_selector("#lines .hidden", state="attached")
            assert page.locator("#lines .hatch").count() == 0
        page.locator("nav button").evaluate_all("els => [els.length-1,1,els.length-2,0].forEach(i => els[i].click())")
        page.wait_for_selector("#lines .visible", state="attached")
        assert page.locator("#lines .hatch").count() == 0
    page.go_back()
    page.wait_for_selector('[data-view="B-B"]:enabled')
    assert not errors, errors


def check_heading(page, url):
    page.goto(url + "?id=m24a5&view=slice-1")
    page.wait_for_selector("#lines .hatch", state="attached")
    page.evaluate("document.fonts.ready")
    heading = page.locator("#view-heading")
    assert heading.text_content() == "D-D"
    assert page.locator("#lines text").count() == 0
    rect = heading.bounding_box()
    main = page.locator("main").bounding_box()
    assert abs(rect["x"] + rect["width"]/2 - main["x"] - main["width"]/2) < 1
    assert rect["height"] >= 32 and 0 < rect["y"] - main["y"] <= 24
    if os.getenv("SAVE_PREVIEW"):
        page.screenshot(path=ROOT / "预览/m24a5slice-1.png")
    width = page.locator("#lines .visible").bounding_box()["width"]
    page.mouse.move(350, 300)
    page.mouse.wheel(0, -360)
    page.wait_for_function("""w => document.querySelector('#lines .visible')
        ?.getBoundingClientRect().width > w * 1.1""", arg=width)
    assert heading.bounding_box() == rect
    page.click('[data-view="front"]')
    page.wait_for_selector("#lines text", state="attached")
    assert heading.is_hidden()
    assert page.locator("#lines text").all_text_contents() == ["D", "D"]


def check_legacy(page, url):
    page.goto(url + "?id=26A5")
    page.wait_for_selector("button:enabled")
    assert page.locator("button").all_text_contents() == ["主视图", "左视图", "俯视图", "轴测图"]
    for view in ["front", "left", "top", "iso"]:
        page.click(f'button[data-view="{view}"]')
        page.wait_for_selector("#lines .visible", state="attached")
        assert page.locator('[aria-pressed="true"]').get_attribute("data-view") == view
        assert page.locator("#lines .hatch").count() == 0
    page.goto(url + "#section-1")
    page.wait_for_selector('[data-view="B-B"]:enabled')
    page.goto(url + "#20_1")
    page.wait_for_selector('[data-view="front"]:enabled')
    page.wait_for_selector("#lines .visible", state="attached")
    assert page.locator("select, .view-letter").count() == 0


if __name__ == "__main__":
    verify_assets()
    check_features()
    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(Static, directory=str(DIST)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_port}/"
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv("CHROMIUM"),
            args=["--enable-unsafe-swiftshader", "--use-gl=angle", "--use-angle=swiftshader"])
        desktop = browser.new_page(viewport={"width": 950, "height": 670})
        check_examples(desktop, base + "?id=section-1")
        print("Desktop sections, swap order, font, rotation, zoom, switching and history passed")
        check_legacy(desktop, base)
        print("Legacy question links and four orientations passed")
        check_heading(desktop, base)
        print("Fixed D-D heading and moving cutting-plane letters passed")
        desktop.close()
        mobile = browser.new_page(viewport={"width": 390, "height": 844}, has_touch=True)
        check_examples(mobile, (ROOT / "preview.html").as_uri() + "?id=section-1")
        assert mobile.locator("nav").bounding_box()["width"] <= 390
        print("Mobile viewport and offline preview passed")
        mobile.close()
        fallback = browser.new_page()
        fallback.add_init_script("HTMLCanvasElement.prototype.getContext = () => null")
        check_examples(fallback, base + "?id=section-1", False)
        print("SVG fallback passed")
        browser.close()
    server.shutdown()
